# Farm Bench, round 2

> Note (2026-12-01): history. File and class names here are from that time. Since then the control classes
> (`WdaRemoteControl`, `CoreDeviceRemoteControl`, `BleRemoteControl`, `PhoneControl`, the `phoneControlFor`
> factory) were replaced by `Phone`, hands and eyes, and files moved. See "Hands, eyes, brain" in
> `docs/architecture.md`.

Branch: `farm-bench`. Phone: iPhone XR only. Same way of working as [farm-bench-plan.md](farm-bench-plan.md):
the coordinator runs one subagent per step; each subagent stays in scope, runs `npm run check`
(and the iOS compile check when it touched Swift) before each commit, makes its own commits, and
**never drives a phone** or starts the long-running services.

What we know before starting (from `bench-app/recordings/` and the runs in `.bench-runs/`):

- The only finger reference is one swipe-trainer session: 126 swipes, 114 taps. Every finger sample
  has the same contact radius (40.11 pt on the XR), so the **"Contact radius varies"** check
  (more than one distinct value) would fail a real finger too. It passed once for WDA only because a
  stray touch added a second value.
- Swipes: finger median speed 0.96 pt/ms (quartiles 0.80–1.19), curvature 0.053 (0.036–0.074).
  Farm runs: 0.65–0.82 pt/ms and 0.019–0.032. Both pass today only because the range check is the
  finger's 5–95 % with a margin.
- Trainer swipes are drawn on a blank pad, not a feed. A real reference should come from scrolling
  the bench screens like the real app.
- The TikTok adapter (`src/tiktok/agent-adapter.ts`) can like, save and follow (+ and profile) but
  **cannot comment**; Instagram and Facebook can. There is no TikTok comment sheet in
  `test/bench-screens/`, and the TikTok creator profile screens are all "computer test only".

## Step 1: Finger reference recorded in replay mode

**App** (`bench-app/FarmBench`): launch argument `-replayFingerSeconds N` (and a "Record my finger"
button on the Replay screen, 60 s). While it runs: a small countdown at the top (inside the secure
layer, so it is never in a capture), drawings off, and the run ends by itself when time is up
(`endReason: "finger-time-up"`). The results get `"recordedBy": "finger"` (absent = the farm).
Three-finger exit still works.

**Mac**: `npm run bench:finger -- --udid <xr> [--app tiktok] [--seconds 60]`: builds a feed-order
scenario with every phone-size confirmed screen of the app, pushes it, launches replay with the
finger flag, prints click-by-click what to do ("scroll, like, tap the buttons like you normally
would"), waits for the results to say `finished`, pulls them and saves
`bench-app/recordings/finger-<app>-<udid>-<time>.json` (the replay results file as is).

**Reference** (`src/bench/finger-reference.ts`): also reads `finger-*.json` (replay results: gestures
with samples, finger 0 only, `kind`, `durationMs`, `match`). When at least one replay finger file
exists, the scorecard uses only those (the trainer stays the fallback); the report says which files
the reference came from. Add the values the new checks need (per-tap radius sets, per-swipe
duration and distance).

**Checks** (`src/bench/scorecard.ts`): replace `radius-varies` with a check measured against the
finger: the share of touches whose radius differs from the run's most common radius, compared with
the finger's share (n/a without a finger reference). Keep it in WDA's `expectedFail` list only if
the finger data shows the finger does vary.

Docs: `docs/bench-replay.md` (new section "Recording your finger"), `bench-app/README.md`.
Tests for the reference loader, the new check, and the command builder.

User on the phone afterwards: rebuild/install Farm Bench, run `bench:finger` and scroll for a minute.

## Step 2: Swipe speed and curvature

- **Report**: a "Swipes" table in the HTML report: per swipe of the farm, duration, distance, speed,
  peak speed, curvature, start and end point, next to the finger's quartiles; and a small chart of
  speed vs curvature (farm dots and finger dots).
- **Checks**: swipe speed and curvature pass when the farm's median is inside the finger's
  quartiles widened by `rangeMargin` (not 5–95 %). Same for tap down time. Thresholds stay in
  `BENCH_THRESHOLDS`.
- **Generator**: find why the farm's swipes are slower and straighter (`src/devices/humanize.ts`,
  `swipe-profiles.ts`, `swipe-profile-data.ts`, the WDA `path` mode in `wda-remote.ts`, and how the
  agent session picks swipe duration and distance). Fix so the measured values land near the finger's
  median. Unit test: a few hundred generated swipes, measured with the same `speed` / `curvature`
  functions, have medians inside the finger quartiles.
- `tools/build_swipe_profiles.py` learns to read replay finger files, so the profiles can be rebuilt
  from step 1's recording. Rebuilding happens after the user has recorded (step 5).

## Step 3: More actions per scripted run

- `--videos` default 10.
- The scripted decider plans, over the run, **each action once** where the screens allow it: like,
  save, follow with the +, follow from the profile, comment (typing), plus watches and skips. The
  plan is printed at the start of the run and shown in the report ("planned / done" per action).
- **TikTok comments**: add `comment` to the TikTok adapter with the shared comment flow
  (`src/agent/comment-flow.ts`: comment button from the engagement controls, TikTok's placeholder
  text, send button). Same opt-in as Instagram and Facebook; real sessions only comment when
  comments are turned on.
- **Screens**: TikTok comment sheet (empty, keyboard open, text typed) and full-size creator profile
  screens (not following / following) are needed. List exactly which screenshots are missing and
  how to add them (`bench:seed --files`, then confirm on the Screens page); link them with `next`
  (`comment` → sheet, `profile` → profile, `follow` → following) once they exist. Code and tests use
  fixtures until then.

## Step 4: Instagram and Facebook on the bench

- Make `bench:e2e --app instagram` and `--app facebook` work end to end in code: feed order, the
  scripted decider, the session's bench option for those adapters (attach as is, skip the Reels tab),
  comment sheets linked from the feed screens, scorecard and report.
- Check with a full dry run without a phone (fake devicectl/session as in the existing tests) and
  with `--rescore` style unit tests.
- Docs: the click-by-click run steps for each app, and how to save the first baseline
  (`--update-baseline`, one per app and backend).

## Step 5: On the phone (the user), then the coordinator

1. Coordinator installs the new Farm Bench build from the terminal (`xcodebuild` + `devicectl device install app`,
   see "Rebuild for another phone (terminal)" in `bench-app/README.md`), not the user through Xcode.
2. `npm run bench:finger -- --udid <xr>`: scroll by hand for a minute.
3. Take the missing TikTok screenshots from step 3 and confirm them on the Screens page.
4. `npm run bench:e2e -- --udid <xr>` (TikTok, 10 videos), then `--app instagram` and
   `--app facebook`, each with `--update-baseline` once they pass.
5. Coordinator: rebuild the swipe profiles from the finger recording, re-check swipe speed and
   curvature with `--rescore`, and update the TikTok baseline.

## Todo (open after round 2)

Numbers from the last TikTok bench run (`.bench-runs/2026-11-30T13-50-06-812`) against the finger
reference (41 feed swipes, two `bench:finger` recordings):

- [ ] **Swipe speed below the finger's median.** Farm median 0.80 pt/ms, finger 0.89 (middle half
      0.72–0.96). It passes, but runs vary (540 ms measured 0.88 in one run, 0.80 in the next; 610 ms
      gave 0.72). Look at the spread over several runs before changing TikTok's 540 ms feed swipe
      (`src/tiktok/coordinates.ts`), and why the swipe model in `test/swipe-speed.test.ts` reads
      ~1.0 pt/ms for what the phone measures at 0.80–0.88.
- [ ] **Peak swipe speed: keep watching.** It was the known gap (farm ~1.6 vs finger ~2.2 pt/ms) and
      matched after the swipe fixes (farm median 2.04, finger 2.11), but on 12 swipes only, and the
      farm's spread is wider (1.08–2.75 vs 1.31–2.83). Add a peak-speed check to the scorecard
      (`BENCH_THRESHOLDS`) so a regression shows up.
- [ ] **Other swipe styles** (left thumb, left index, right index) still come from the swipe
      trainer (blank pad), not the feed: record them with `bench:finger` (one hand each, the
      `"hands"` field / `--replay-profile`) and rebuild with `build_swipe_profiles.py`.
- [ ] **Instagram and Facebook baselines** were saved before the default curve change
      (0.05–0.11): rerun `bench:e2e --app instagram|facebook --update-baseline`.
