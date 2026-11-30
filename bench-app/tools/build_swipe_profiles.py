"""Turn finger recordings into thumb-side swipe profiles for the bot.

Reads bench-app/recordings/:
- trainer-*.json (the swipe trainer): each step says which finger swipes;
- finger-*.json (npm run bench:finger, a replay results file with
  "recordedBy": "finger", docs/bench-replay.md "Recording your finger"): the
  first finger's samples (coalesced points included) of each swipe_up. These
  don't say which finger swiped: a top-level "hands" field ("right thumb", ...)
  is used when present, else --replay-profile (default right-thumb).

Keeps the swipe-up gestures, groups them by which finger swipes and writes
src/devices/swipe-profile-data.ts, one row per swipe. A profile that has replay
finger swipes is built from those only (a finger on the feed, not the
trainer's blank pad); the other profiles keep their trainer swipes.

    python3 bench-app/tools/build_swipe_profiles.py [--replay-profile left-thumb] [--dry-run]
"""
import argparse, glob, json, math, os, statistics as st

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(os.path.dirname(ROOT), 'src', 'devices', 'swipe-profile-data.ts')

def profile_for(hands: str) -> str | None:
    h = hands.lower()
    if 'left index' in h: return 'left-index'
    if 'right index' in h: return 'right-index'
    if 'right thumb' in h: return 'right-thumb'
    if 'left thumb' in h: return 'left-thumb'
    return None

def shape(samples, dur):
    a, b = samples[0], samples[-1]
    dx, dy = b['x'] - a['x'], b['y'] - a['y']
    L = math.hypot(dx, dy) or 1
    # signed x-offset of the point furthest from the straight path, as a fraction of its length
    best = 0.0
    for p in samples:
        t = (p['y'] - a['y']) / ((b['y'] - a['y']) or 1)
        off = p['x'] - (a['x'] + t * dx)
        if abs(off) > abs(best): best = off
    touch = next((p['tMs'] for p in samples if math.hypot(p['x'] - a['x'], p['y'] - a['y']) > 2), 0)
    return {
        'travel': round(a['y'] - b['y'], 1),
        'duration': round(dur, 1),
        'touchDown': round(touch, 1),
        'bow': round(best / L, 4),
        'drift': round(dx, 1),
        'startX': round(a['x'], 1), 'startY': round(a['y'], 1),
        'endX': round(b['x'], 1), 'endY': round(b['y'], 1),
    }

PROFILES = ['right-thumb', 'left-thumb', 'left-index', 'right-index']

def replay_points(gesture):
    """The first finger's points of a replay gesture, coalesced touches included (as the scorecard measures them)."""
    points = []
    for sample in gesture.get('samples', []):
        if sample.get('finger', 0) != 0: continue
        for sub in (sample.get('coalesced') or [sample]):
            points.append({'tMs': sub['tMs'], 'x': sub.get('preciseX', sub['x']), 'y': sub.get('preciseY', sub['y'])})
    return points

def replay_rows(data, default_profile):
    """(profile, rows) of one replay finger recording; None for anything else (the farm's own runs)."""
    if not isinstance(data, dict) or data.get('recordedBy') != 'finger': return None
    name = profile_for(data['hands']) if isinstance(data.get('hands'), str) else default_profile
    if name is None: return None
    found = []
    for g in data.get('gestures', []):
        if g.get('kind') != 'swipe_up': continue
        points = replay_points(g)
        if len(points) < 3: continue
        found.append(shape(points, g['durationMs']))
    return name, found

def trainer_rows(data):
    hands = {s['id']: s['hands'] for s in data['steps']}
    for g in data['gestures']:
        if g['kind'] != 'swipe_up' or len(g['samples']) < 3: continue
        name = profile_for(hands[g['stepId']])
        if name is None: continue
        yield name, shape(g['samples'], g['durationMs'])

parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
parser.add_argument('--replay-profile', default='right-thumb', choices=PROFILES,
                    help='profile for finger-*.json recordings without a "hands" field (default right-thumb)')
parser.add_argument('--recordings', default=os.path.join(ROOT, 'recordings'), help='folder of recordings (default bench-app/recordings)')
parser.add_argument('--out', default=OUT, help='file to write (default src/devices/swipe-profile-data.ts)')
parser.add_argument('--dry-run', action='store_true', help='print the summary, write nothing')
args = parser.parse_args()

rows = {}
for path in sorted(glob.glob(os.path.join(args.recordings, 'trainer-*.json'))):
    for name, row in trainer_rows(json.load(open(path))):
        rows.setdefault(name, []).append(row)

replay = {}
for path in sorted(glob.glob(os.path.join(args.recordings, 'finger-*.json'))):
    try:
        found = replay_rows(json.load(open(path)), args.replay_profile)
    except (OSError, ValueError, KeyError, TypeError):
        found = None
    if not found or not found[1]:
        print('skipped', os.path.basename(path), '(no finger swipe_up)')
        continue
    name, found_rows = found
    replay.setdefault(name, []).extend(found_rows)
    print(f"{os.path.basename(path)}: {len(found_rows)} swipe_up -> {name}")
for name, found_rows in replay.items():
    rows[name] = found_rows

order = PROFILES
FIELDS = ['startX', 'startY', 'endX', 'endY', 'travel', 'duration', 'touchDown']
rules_lines = ['export interface SwipeRules {',
               '    ranges: Record<"startX" | "startY" | "endX" | "endY" | "travel" | "duration" | "touchDown", readonly [number, number]>;',
               '    bowMagnitude: readonly [number, number];',
               '    bowSign: 1 | -1;',
               '}',
               'export const SWIPE_PROFILE_RULES: Record<string, SwipeRules> = {']
for name in order:
    xs = rows.get(name, [])
    if not xs: continue
    ranges = ', '.join(f"{f}: [{min(r[f] for r in xs)}, {max(r[f] for r in xs)}]" for f in FIELDS)
    mags = [abs(r['bow']) for r in xs]
    sign = 1 if st.median(r['bow'] for r in xs) > 0 else -1
    rules_lines.append(f"    '{name}': {{ ranges: {{ {ranges} }}, bowMagnitude: [{min(mags)}, {max(mags)}], bowSign: {sign} }},")
rules_lines.append('};')
lines = ['// Generated by bench-app/tools/build_swipe_profiles.py. Do not edit by hand.',
         'export interface SwipeRow { travel: number; duration: number; touchDown: number; bow: number; drift: number; startX: number; startY: number; endX: number; endY: number }',
         'export const SWIPE_PROFILE_DATA: Record<string, readonly SwipeRow[]> = {']
for name in order:
    xs = rows.get(name, [])
    lines.append(f"    '{name}': [")
    for r in xs:
        lines.append(f"        {{ travel: {r['travel']}, duration: {r['duration']}, touchDown: {r['touchDown']}, bow: {r['bow']}, drift: {r['drift']}, startX: {r['startX']}, startY: {r['startY']}, endX: {r['endX']}, endY: {r['endY']} }},")
    lines.append('    ],')
lines.append('};')
lines += rules_lines
if not args.dry_run: open(args.out, 'w').write('\n'.join(lines) + '\n')
for name in order:
    xs = rows.get(name, [])
    if not xs: print(name, 'no data'); continue
    print(f"{name:12} n={len(xs):3}  travel {st.median(r['travel'] for r in xs):.0f}  dur {st.median(r['duration'] for r in xs):.0f}  "
          f"bow {st.median(r['bow'] for r in xs):+.3f}  bow<0 share {sum(r['bow'] < 0 for r in xs)/len(xs):.0%}  drift {st.median(r['drift'] for r in xs):+.0f}")
print('dry run: nothing written' if args.dry_run else f'wrote {args.out}')
