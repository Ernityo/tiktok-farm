// The end-to-end bench's HTML report: .bench-runs/<time>/report.html, one
// self-contained page (images inline, no scripts, opens offline). Same look as
// the doomscroll run reports (src/agent/report/page.css): light and dark
// tokens, system font, tabular numbers.

import type { BaselineComparison } from './baseline.js';
import type { LeakReport } from './capture-leak.js';
import type { OfflineReport } from './compare.js';
import type { FingerSource } from './finger-reference.js';
import { failureLines } from './compare.js';
import type { ReplayGesture, ReplayResults } from './replay-results.js';
import type { Scenario } from './scenario.js';
import { ACTION_LABELS } from './action-plan.js';
import { fingerPath, type Check, type CheckStatus, type Distribution, type Scorecard } from './scorecard.js';

export interface RunTags {
    startedAt: string;
    run: string;
    sha: string;
    wdaPatchHash: string;
    phoneModel?: string;
    iosVersion?: string;
    udid: string;
    backend: string;
    app: string;
    decisions: 'scripted' | 'model';
    videos: number;
    /** The bench device the scenario's screens were made on, and the coordinate profile the farm used. */
    screens?: string;
    coordinateProfile?: string;
}

export interface AgentBenchSummary { file: string; text: string; lines: string[] }

export interface ReportInput {
    tags: RunTags;
    results: ReplayResults;
    scenario: Scenario;
    /** Screen id → image as a data: URI (small JPEG). */
    images: ReadonlyMap<string, string>;
    scorecard: Scorecard;
    leak?: LeakReport;
    offline?: OfflineReport;
    agentBench?: AgentBenchSummary;
    comparison: BaselineComparison;
    /** Why the run failed, one line each; empty = passed. */
    failures: string[];
    /** The farm session: its summary, and the error that stopped it. */
    agent?: { directory: string; summary?: Record<string, unknown>; error?: string };
}

/** Which finger recordings the reference came from, in words. */
export function fingerSourceText(source: FingerSource | undefined, files: readonly string[]): string {
    if (!files.length) return 'no finger recording found in bench-app/recordings/';
    const list = files.join(', ');
    if (source === 'replay-finger') return `your finger on the bench screens (npm run bench:finger): ${list}`;
    if (source === 'trainer') return `the swipe trainer / contact size checks (no bench:finger recording yet): ${list}`;
    return list;
}

export function escapeHtml(value: unknown): string {
    return String(value).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

const STATUS_LABEL: Record<CheckStatus, string> = { pass: 'pass', fail: 'FAIL', known: 'known', info: 'info', 'n/a': 'n/a' };

function pill(status: CheckStatus): string {
    return `<span class="pill ${status === 'n/a' ? 'na' : status}">${STATUS_LABEL[status]}</span>`;
}

const SECTION_TITLES: Record<Check['section'], string> = {
    actions: 'Actions', decisions: 'Decisions', realism: 'Touch realism (vs finger recordings)', environment: 'Environment',
    latency: 'Latency', capture: 'Screenshot hiding', offline: 'Offline suite',
};

function checksTable(checks: readonly Check[]): string {
    const sections = [...new Set(checks.map((check) => check.section))];
    return sections.map((section) => `
<h3>${escapeHtml(SECTION_TITLES[section])}</h3>
<table><thead><tr><th>Check</th><th>Measured</th><th>Passes when</th><th>Result</th></tr></thead><tbody>
${checks.filter((check) => check.section === section).map((check) => `<tr class="${check.status === 'fail' ? 'bad' : ''}"><td>${escapeHtml(check.label)}${check.note ? `<div class="note">${escapeHtml(check.note)}</div>` : ''}</td><td>${escapeHtml(check.value)}</td><td>${escapeHtml(check.expected)}</td><td>${pill(check.status)}</td></tr>`).join('\n')}
</tbody></table>`).join('\n');
}

const num = (value: number | undefined, digits = 2) => (value === undefined ? '–' : Number(value.toFixed(digits)).toString());

function distributionRow(name: string, farm: Distribution | undefined, finger: Distribution | undefined): string {
    const cell = (d: Distribution | undefined) => (d && d.n ? `${num(d.median)} <span class="dim">(${num(d.p5)}–${num(d.p95)}, ${d.distinct} distinct, n=${d.n})</span>` : '<span class="dim">–</span>');
    return `<tr><td>${escapeHtml(name)}</td><td>${cell(farm)}</td><td>${cell(finger)}</td></tr>`;
}

/** The gestures made while `visit` was on screen (the one that left it included). */
export function visitGestures(results: ReplayResults, index: number): ReplayGesture[] {
    const visit = results.visits[index]!;
    const next = results.visits[index + 1];
    return results.gestures.filter((gesture) => gesture.screenId === visit.screenId
        && gesture.startedAtMs >= visit.atMs && (next === undefined || gesture.startedAtMs < next.atMs));
}

const imageId = (screenId: string) => `img-${screenId.replace(/[^A-Za-z0-9_-]/g, '_')}`;

function screenPanel(input: ReportInput, index: number): string {
    const { results, scenario } = input;
    const visit = results.visits[index]!;
    const screen = scenario.screens.find((entry) => entry.id === visit.screenId);
    const { width, height } = scenario.device;
    const gestures = visitGestures(results, index);
    const parts: string[] = [];
    if (input.images.has(visit.screenId)) parts.push(`<use href="#${imageId(visit.screenId)}"/>`);
    else parts.push(`<rect width="${width}" height="${height}" class="noimage"/><text x="20" y="40" class="label">no image</text>`);
    for (const [name, control] of Object.entries(screen?.controls ?? {})) {
        const [x, y, w, h] = control.box;
        parts.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" class="box"/><text x="${x}" y="${Math.max(10, y - 3)}" class="boxlabel">${escapeHtml(name)}</text>`);
    }
    const notes: string[] = [];
    const foreign = new Set(input.scorecard.touchMatch?.notFromFarm.map((entry) => entry.gesture) ?? []);
    for (const gesture of gestures) {
        if (foreign.has(gesture.index)) {
            if (gesture.kind === 'double_tap') continue;
            const { x, y } = gesture.start;
            parts.push(`<circle cx="${x}" cy="${y}" r="7" class="foreign"/>`);
            notes.push(`#${gesture.index} ${gesture.kind}: not from the farm (not scored)`);
            continue;
        }
        if (gesture.kind === 'tap' || gesture.kind === 'double_tap' || gesture.kind === 'long_press') {
            if (gesture.kind === 'double_tap') continue; // drawn through its two taps
            const hit = gesture.match ? gesture.match.hit : gesture.action !== undefined;
            const { x, y } = gesture.end;
            parts.push(`<circle cx="${x}" cy="${y}" r="7" class="${hit ? 'hit' : 'miss'}"/>`);
            if (gesture.match && !gesture.match.hit) {
                parts.push(`<text x="${x + 10}" y="${y + 4}" class="misslabel">${num(gesture.match.missDistancePt, 1)} pt</text>`);
            }
            notes.push(`#${gesture.index} ${gesture.kind}${gesture.match ? ` → ${gesture.match.control} ${gesture.match.hit ? 'hit' : `miss ${num(gesture.match.missDistancePt, 1)} pt`}` : ''}${gesture.action ? ` · ${gesture.action.name}` : ''}`);
        } else {
            const path = fingerPath(gesture);
            if (path.length > 1) {
                parts.push(`<polyline points="${path.map((point) => `${num(point.x, 1)},${num(point.y, 1)}`).join(' ')}" class="trail ${gesture.action ? '' : 'stuck'}"/>`);
                const end = path.at(-1)!;
                parts.push(`<circle cx="${end.x}" cy="${end.y}" r="4" class="trailend"/>`);
            }
            notes.push(`#${gesture.index} ${gesture.kind} ${Math.round(gesture.durationMs)} ms${gesture.action ? ` → ${gesture.action.name}` : ' (did not page)'}`);
        }
    }
    return `<figure class="screen">
<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(visit.screenId)}">${parts.join('')}</svg>
<figcaption><strong>${index + 1}. ${escapeHtml(visit.screenId)}</strong><span class="dim"> · ${escapeHtml(screen?.screen ?? '?')} · at ${(visit.atMs / 1000).toFixed(1)} s · ${escapeHtml(visit.reason)}${screen?.decision ? ` · label ${escapeHtml(screen.decision)}` : ''}</span>
${notes.length ? `<ul>${notes.map((note) => `<li>${escapeHtml(note)}</li>`).join('')}</ul>` : '<div class="dim">no touches</div>'}</figcaption>
</figure>`;
}

/** Quartiles of a finger distribution as "q25–q75", or a dash. */
function quartiles(d: Distribution | undefined, digits: number): string {
    return d && d.n && d.q25 !== undefined && d.q75 !== undefined ? `${num(d.q25, digits)}–${num(d.q75, digits)}` : '–';
}

/**
 * Speed vs curvature: the farm's swipes (orange) over the finger's (grey), with
 * the finger's middle half of each as a dashed box. Inline SVG, no script.
 */
export function swipeScatter(farm: ReadonlyArray<{ speed?: number; curvature: number }>, finger: ReadonlyArray<{ speed: number; curvature: number }>, box?: { speed: [number, number]; curvature: [number, number] }): string {
    const farmPoints = farm.filter((point): point is { speed: number; curvature: number } => point.speed !== undefined);
    if (!farmPoints.length && !finger.length) return '';
    const W = 360, H = 220, left = 44, bottom = 30, top = 10, right = 10;
    const all = [...farmPoints, ...finger];
    const maxSpeed = Math.max(1.5, ...all.map((point) => point.speed)) * 1.05;
    const maxCurve = Math.max(0.1, ...all.map((point) => point.curvature)) * 1.05;
    const x = (v: number) => left + (Math.min(v, maxSpeed) / maxSpeed) * (W - left - right);
    const y = (c: number) => H - bottom - (Math.min(c, maxCurve) / maxCurve) * (H - bottom - top);
    const ticks = (max: number, step: number) => Array.from({ length: Math.floor(max / step) + 1 }, (_, i) => i * step);
    const parts: string[] = [];
    for (const v of ticks(maxSpeed, 0.5)) parts.push(`<line x1="${x(v)}" y1="${top}" x2="${x(v)}" y2="${H - bottom}" class="grid"/><text x="${x(v)}" y="${H - bottom + 14}" class="tick" text-anchor="middle">${num(v, 1)}</text>`);
    for (const c of ticks(maxCurve, 0.05)) parts.push(`<line x1="${left}" y1="${y(c)}" x2="${W - right}" y2="${y(c)}" class="grid"/><text x="${left - 4}" y="${y(c) + 4}" class="tick" text-anchor="end">${num(c, 2)}</text>`);
    if (box) {
        parts.push(`<rect x="${x(box.speed[0])}" y="${y(box.curvature[1])}" width="${x(box.speed[1]) - x(box.speed[0])}" height="${y(box.curvature[0]) - y(box.curvature[1])}" class="fingerbox"/>`);
    }
    for (const point of finger) parts.push(`<circle cx="${num(x(point.speed), 1)}" cy="${num(y(point.curvature), 1)}" r="2.5" class="fingerdot"/>`);
    for (const point of farmPoints) parts.push(`<circle cx="${num(x(point.speed), 1)}" cy="${num(y(point.curvature), 1)}" r="4.5" class="farmdot"/>`);
    parts.push(`<text x="${(left + W - right) / 2}" y="${H - 2}" class="axis" text-anchor="middle">speed (pt/ms)</text>`);
    parts.push(`<text x="10" y="${(top + H - bottom) / 2}" class="axis" text-anchor="middle" transform="rotate(-90 10 ${(top + H - bottom) / 2})">curvature</text>`);
    return `<figure class="chart"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Swipe speed against curvature, farm and finger">${parts.join('')}</svg>
<figcaption class="dim"><span class="key farm"></span> farm (${farmPoints.length}) · <span class="key finger"></span> finger (${finger.length})${box ? ' · dashed box: the finger\'s middle half (25–75 %) of each' : ''}</figcaption></figure>`;
}

/** Every swipe of the farm with its measured values, the finger's quartiles under it, and the chart. */
function swipesSection(scorecard: Scorecard): string {
    const finger = scorecard.touch.finger;
    const farm = scorecard.touch.farm;
    const rows = scorecard.swipes.map((swipe) => `<tr class="${swipe.paged ? '' : 'bad'}"><td>${swipe.gesture}</td><td>${escapeHtml(swipe.screenId)}</td><td>${escapeHtml(swipe.kind)}</td><td>${Math.round(swipe.durationMs)}</td><td>${swipe.distancePt === undefined ? '–' : Math.round(swipe.distancePt)}</td><td>${num(swipe.speed)}</td><td>${num(swipe.peakSpeed)}</td><td>${swipe.curvature === undefined ? '–' : num(swipe.curvature, 3)}</td><td>${num(swipe.from.x, 0)},${num(swipe.from.y, 0)} → ${num(swipe.to.x, 0)},${num(swipe.to.y, 0)}</td><td>${swipe.paged ? 'yes' : 'no'}</td><td>${escapeHtml(swipe.target ?? swipe.action ?? '–')}</td></tr>`);
    const median = (d: Distribution | undefined, digits: number) => (d && d.n ? num(d.median, digits) : '–');
    const summary = (label: string, source: Record<string, Distribution>, cell: (d: Distribution | undefined, digits: number) => string) =>
        `<tr class="summary"><td colspan="3">${label}</td><td>${cell(source.swipeDurationMs, 0)}</td><td>${cell(source.swipeDistance, 0)}</td><td>${cell(source.swipeSpeed, 2)}</td><td>${cell(source.swipePeakSpeed, 2)}</td><td>${cell(source.swipeCurvature, 3)}</td><td colspan="3"></td></tr>`;
    const box = finger.swipeSpeed?.q25 !== undefined && finger.swipeCurvature?.q25 !== undefined
        ? { speed: [finger.swipeSpeed.q25, finger.swipeSpeed.q75!] as [number, number], curvature: [finger.swipeCurvature.q25, finger.swipeCurvature.q75!] as [number, number] }
        : undefined;
    return `<h3>Swipes</h3>
<p class="dim">Measured on the phone (first finger, coalesced points): speed = straight distance / duration; peak = fastest stretch of 16 ms or more; curvature = furthest point from the straight line / its length. The swipe speed and curvature checks hold the farm's median to the finger's 25–75 %.</p>
<div class="scroll"><table><thead><tr><th>#</th><th>Screen</th><th>Kind</th><th>ms</th><th>Distance (pt)</th><th>Speed (pt/ms)</th><th>Peak (pt/ms)</th><th>Curvature</th><th>From → to (pt)</th><th>Paged</th><th>Next screen</th></tr></thead><tbody>
${rows.join('\n') || '<tr><td colspan="11" class="dim">no swipes</td></tr>'}
${scorecard.swipes.length ? summary('Farm median', farm, median) : ''}
${summary('Finger median', finger, median)}
${summary('Finger 25–75 %', finger, quartiles)}
</tbody></table></div>
${swipeScatter(scorecard.swipes, scorecard.touch.fingerSwipes ?? [], box)}`;
}

/** Planned / done per action (scripted runs); not possible ones as info. */
export function actionsSection(scorecard: Pick<Scorecard, 'actions'>): string {
    const actions = scorecard.actions;
    if (!actions) return '<h3>Actions planned / done</h3><p class="dim">No plan: the model decided (--model-decisions).</p>';
    const rows = actions.map((entry) => {
        const status: CheckStatus = !entry.planned ? 'info' : entry.done ? 'pass' : 'fail';
        const planned = entry.planned ? `yes · ${escapeHtml(entry.screenId)}` : `not possible: ${escapeHtml(entry.notPossible)}`;
        const done = entry.planned ? (entry.done ? 'done' : 'not done') : '–';
        return `<tr class="${status === 'fail' ? 'bad' : ''}"><td>${escapeHtml(ACTION_LABELS[entry.action])}</td><td>${planned}</td><td>${done}${entry.detail ? `<div class="note">${escapeHtml(entry.detail)}</div>` : ''}</td><td>${pill(status)}</td></tr>`;
    });
    return `<h3>Actions planned / done</h3>
<p class="dim">The scripted plan: each kind of action once where the screens allow it. "Not possible" is shown only; it never fails the run.</p>
<table><thead><tr><th>Action</th><th>Planned</th><th>Done</th><th></th></tr></thead><tbody>
${rows.join('\n')}
</tbody></table>`;
}

/** The gestures no farm touch explains (a person's finger): listed, never scored. */
function notFromFarmSection(scorecard: Scorecard): string {
    const match = scorecard.touchMatch;
    if (!match) return '';
    if (match.method === 'none') return '<h3>Touches not from the farm</h3><p class="dim">Not checked: no touch timings, so every gesture was counted as the farm\'s.</p>';
    const offset = match.offsetMs !== undefined ? ` Clock offset found: ${match.offsetMs} ms.` : '';
    if (!match.notFromFarm.length) return `<h3>Touches not from the farm</h3><p class="dim">None: every gesture matched a farm touch.${offset}</p>`;
    return `<h3>Touches not from the farm</h3>
<p class="dim">Gestures no farm touch explains (same moment, place and kind), e.g. a finger on the phone. Not scored; they don't fail the run.${offset}</p>
<table><thead><tr><th>#</th><th>At (s)</th><th>Kind</th><th>Screen</th><th>Where (pt)</th><th>Contact size</th></tr></thead><tbody>
${match.notFromFarm.map((entry) => `<tr><td>${entry.gesture}</td><td>${(entry.atMs / 1000).toFixed(1)}</td><td>${escapeHtml(entry.kind)}${entry.fingers > 1 ? ` (${entry.fingers} fingers)` : ''}</td><td>${escapeHtml(entry.screenId)}</td><td>${num(entry.start.x, 1)}, ${num(entry.start.y, 1)}${Math.hypot(entry.end.x - entry.start.x, entry.end.y - entry.start.y) >= 1 ? ` → ${num(entry.end.x, 1)}, ${num(entry.end.y, 1)}` : ''}</td><td>${entry.radius === undefined ? '–' : `${num(entry.radius)} pt ± ${num(entry.radiusTolerance)}`}</td></tr>`).join('\n')}
</tbody></table>`;
}

function offlineSection(offline: OfflineReport | undefined): string {
    if (!offline) return '<p class="dim">Not run.</p>';
    const verified = offline.results.filter((result) => result.verified);
    const failed = verified.filter((result) => !result.pass);
    return `<p>${verified.length} verified screens checked in ${(offline.ms / 1000).toFixed(1)} s · ${failed.length ? `<strong class="badtext">${failed.length} fail</strong>` : 'all pass'}</p>
<table><thead><tr><th>App</th><th>Field</th><th>Pass</th><th>Fail</th></tr></thead><tbody>
${offline.summary.flatMap((app) => app.fields.map((tally) => `<tr class="${tally.fail ? 'bad' : ''}"><td>${escapeHtml(app.app)}</td><td>${escapeHtml(tally.field)}</td><td>${tally.pass}</td><td>${tally.fail}</td></tr>`)).join('\n')}
</tbody></table>
${failed.length ? `<pre>${escapeHtml(failed.flatMap(failureLines).join('\n'))}</pre>` : ''}`;
}

function comparisonSection(comparison: BaselineComparison): string {
    const head = comparison.missing
        ? '<p class="dim">No baseline for this app and backend yet. Run with <code>--update-baseline</code> after a passing run to save one.</p>'
        : `<p>Baseline: run <code>${escapeHtml(comparison.baseline!.run)}</code> (${escapeHtml(comparison.baseline!.sha.slice(0, 10))}, ${escapeHtml(comparison.baseline!.savedAt)}) · ${comparison.regressions.length ? `<strong class="badtext">${comparison.regressions.length} regression${comparison.regressions.length === 1 ? '' : 's'}</strong>` : 'no regressions'}</p>`;
    const rows = comparison.rows.map((row) => `<tr class="${row.regression ? 'bad' : ''}"><td>${escapeHtml(row.label)}</td><td>${num(row.before)}</td><td>${num(row.now)}</td><td>${row.regression ? pill('fail') : ''}</td></tr>`).join('\n');
    const checks = comparison.regressions.filter((regression) => regression.kind === 'check')
        .map((regression) => `<li class="badtext">${escapeHtml(regression.detail)}</li>`).join('');
    return `${head}<table><thead><tr><th>Number</th><th>Baseline</th><th>This run</th><th></th></tr></thead><tbody>${rows}</tbody></table>${checks ? `<ul>${checks}</ul>` : ''}`;
}

const CSS = `
:root { color-scheme: light; --surface-0:#f6f6f4; --surface-1:#fff; --border:#e4e4e0; --text:#191919; --dim:#666; --accent:#257de0;
  --pass:#1a7f37; --fail:#cf222e; --known:#9a6700; --info:#57606a; --bad-row:#fff0f0; --box:#00a3c4; --trail:#f47230; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { color-scheme: dark; --surface-0:#121212; --surface-1:#191919; --border:#2e2e2e;
  --text:#efefef; --dim:#9c9c9c; --accent:#338ced; --pass:#3fb950; --fail:#f85149; --known:#d29922; --info:#8b949e; --bad-row:#3a1d1d; } }
:root[data-theme="dark"] { color-scheme: dark; --surface-0:#121212; --surface-1:#191919; --border:#2e2e2e; --text:#efefef; --dim:#9c9c9c;
  --accent:#338ced; --pass:#3fb950; --fail:#f85149; --known:#d29922; --info:#8b949e; --bad-row:#3a1d1d; }
* { box-sizing: border-box; }
body { margin:0; background:var(--surface-0); color:var(--text); font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; font-variant-numeric:tabular-nums; }
main { max-width:1100px; margin:0 auto; padding:24px 16px 64px; }
h1 { font-size:22px; margin:0 0 4px; } h2 { font-size:17px; margin:32px 0 8px; } h3 { font-size:14px; margin:20px 0 6px; }
.dim, .note { color:var(--dim); } .note { font-size:12px; }
.verdict { display:inline-block; padding:6px 12px; border-radius:8px; font-weight:600; margin:8px 0; }
.verdict.pass { background:color-mix(in srgb, var(--pass) 15%, transparent); color:var(--pass); }
.verdict.fail { background:color-mix(in srgb, var(--fail) 15%, transparent); color:var(--fail); }
.tags { display:flex; flex-wrap:wrap; gap:6px 16px; color:var(--dim); font-size:13px; }
.tags b { color:var(--text); font-weight:500; }
table { width:100%; border-collapse:collapse; background:var(--surface-1); border:1px solid var(--border); border-radius:8px; overflow:hidden; margin:4px 0 8px; }
th, td { text-align:left; padding:6px 10px; border-bottom:1px solid var(--border); vertical-align:top; }
th { font-size:12px; color:var(--dim); font-weight:500; }
tr.bad td { background:var(--bad-row); }
.badtext { color:var(--fail); }
.pill { display:inline-block; min-width:44px; text-align:center; padding:1px 8px; border-radius:999px; font-size:12px; font-weight:600; }
.pill.pass { color:var(--pass); border:1px solid var(--pass); } .pill.fail { color:#fff; background:var(--fail); }
.pill.known { color:var(--known); border:1px solid var(--known); } .pill.info, .pill.na { color:var(--info); border:1px solid var(--border); }
.screens { display:grid; grid-template-columns:repeat(auto-fill, minmax(230px, 1fr)); gap:16px; }
figure.screen { margin:0; background:var(--surface-1); border:1px solid var(--border); border-radius:8px; padding:8px; }
figure.screen svg { width:100%; height:auto; display:block; border-radius:4px; background:#000; }
figcaption { font-size:12px; margin-top:6px; overflow-wrap:anywhere; } figcaption ul { margin:4px 0 0; padding-left:16px; }
svg .box { fill:none; stroke:var(--box); stroke-width:1.5; } svg .boxlabel { fill:var(--box); font-size:11px; paint-order:stroke; stroke:#000; stroke-width:2px; }
svg .hit { fill:#2da44e; fill-opacity:.85; stroke:#fff; stroke-width:1.5; } svg .miss { fill:#e5534b; fill-opacity:.9; stroke:#fff; stroke-width:1.5; }
svg .misslabel { fill:#fff; font-size:13px; font-weight:600; paint-order:stroke; stroke:#e5534b; stroke-width:3px; }
svg .trail { fill:none; stroke:var(--trail); stroke-width:4; stroke-linecap:round; stroke-linejoin:round; stroke-opacity:.9; }
svg .trail.stuck { stroke:#e5534b; stroke-dasharray:6 4; } svg .trailend { fill:var(--trail); stroke:#fff; stroke-width:1; }
svg .foreign { fill:#8c959f; fill-opacity:.8; stroke:#fff; stroke-width:1.5; stroke-dasharray:3 2; }
figure.chart { margin:4px 0 8px; max-width:420px; } figure.chart svg { width:100%; height:auto; display:block; background:var(--surface-1); border:1px solid var(--border); border-radius:8px; }
svg .grid { stroke:var(--border); stroke-width:1; } svg .tick { fill:var(--dim); font-size:10px; } svg .axis { fill:var(--dim); font-size:11px; }
svg .fingerdot { fill:var(--info); fill-opacity:.45; } svg .farmdot { fill:var(--trail); stroke:var(--surface-1); stroke-width:1.5; }
svg .fingerbox { fill:var(--info); fill-opacity:.08; stroke:var(--info); stroke-dasharray:4 3; }
.key { display:inline-block; width:9px; height:9px; border-radius:50%; vertical-align:middle; } .key.farm { background:var(--trail); } .key.finger { background:var(--info); opacity:.6; }
tr.summary td { color:var(--dim); font-size:12px; background:var(--surface-0); }
svg .noimage { fill:#333; } svg .label { fill:#ccc; font-size:16px; }
pre { background:var(--surface-1); border:1px solid var(--border); border-radius:8px; padding:10px; overflow-x:auto; font-size:12px; white-space:pre-wrap; }
code { font-size:12px; }
.scroll { overflow-x:auto; }
`;

export function renderE2eReport(input: ReportInput): string {
    const { tags, scorecard, results } = input;
    const pass = input.failures.length === 0;
    const leak = input.leak;
    const hiddenLine = leak
        ? leak.drawings === 'off'
            ? 'not checked (drawings were off)'
            : leak.verdict === 'unchecked' ? 'not checked (no capture matched a screen)' : leak.verdict === 'hidden' ? 'yes' : 'no'
        : 'not checked';
    const defs = [...input.images].map(([id, uri]) => `<image id="${imageId(id)}" href="${escapeHtml(uri)}" width="${input.scenario.device.width}" height="${input.scenario.device.height}" preserveAspectRatio="none"/>`).join('');
    const farm = scorecard.touch.farm;
    const finger = scorecard.touch.finger;
    const title = `Farm Bench · ${tags.app} · ${tags.backend} · ${tags.startedAt}`;
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${CSS}</style>
</head>
<body>
<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>${defs}</defs></svg>
<main>
<h1>Farm Bench end-to-end run</h1>
<div class="verdict ${pass ? 'pass' : 'fail'}">${pass ? 'PASS' : `FAIL · ${input.failures.length} problem${input.failures.length === 1 ? '' : 's'}`}</div>
${pass ? '' : `<ul>${input.failures.map((line) => `<li class="badtext">${escapeHtml(line)}</li>`).join('')}</ul>`}
<div class="tags">
<span>run <b>${escapeHtml(tags.run)}</b></span><span>app <b>${escapeHtml(tags.app)}</b></span><span>backend <b>${escapeHtml(tags.backend)}</b></span>
<span>decisions <b>${escapeHtml(tags.decisions)}</b></span><span>videos <b>${tags.videos}</b></span>
<span>git <b>${escapeHtml(tags.sha.slice(0, 12))}</b></span><span>WDA patches <b>${escapeHtml(tags.wdaPatchHash.slice(0, 12))}</b></span>
<span>phone <b>${escapeHtml(tags.phoneModel ?? 'unknown')}</b></span>${tags.screens ? `<span>screens <b>${escapeHtml(tags.screens)}</b></span>` : ''}${tags.coordinateProfile ? `<span>profile <b>${escapeHtml(tags.coordinateProfile)}</b></span>` : ''}<span>iOS <b>${escapeHtml(tags.iosVersion ?? 'unknown')}</b></span>
<span>scenario <b>${escapeHtml(input.scenario.name)}</b>${input.scenario.verifiedOnly ? '' : ' <b class="badtext">(includes unconfirmed screens: dry run)</b>'}</span>
<span>drawings hidden from captures: <b>${escapeHtml(hiddenLine)}</b></span>
</div>
${input.agent?.error ? `<p class="badtext">The farm session stopped with an error: ${escapeHtml(input.agent.error)}</p>` : ''}

<h2>Screens visited</h2>
<p class="dim">Green dot: tap inside the button · red dot: miss (distance to the button's edge) · orange line: swipe path (red dashed: it didn't page) · grey dot: a touch not from the farm · blue boxes: the buttons.</p>
<div class="screens">
${results.visits.map((_, index) => screenPanel(input, index)).join('\n')}
</div>

<h2>Scorecard</h2>
${checksTable(scorecard.checks)}

${actionsSection(scorecard)}

<h3>Taps</h3>
<div class="scroll"><table><thead><tr><th>#</th><th>Screen</th><th>Button</th><th>Where (pt)</th><th>Result</th><th>Miss (pt)</th><th>From centre (pt)</th><th>Replay did</th></tr></thead><tbody>
${scorecard.taps.map((tap) => `<tr class="${tap.hit ? '' : 'bad'}"><td>${tap.gesture}</td><td>${escapeHtml(tap.screenId)}</td><td>${escapeHtml(tap.control ?? '–')}</td><td>${num(tap.at.x, 1)}, ${num(tap.at.y, 1)}</td><td>${tap.hit ? 'hit' : 'miss'}</td><td>${num(tap.missDistancePt, 1)}</td><td>${num(tap.centreDistancePt, 1)}</td><td>${escapeHtml(tap.action ?? '–')}</td></tr>`).join('\n') || '<tr><td colspan="8" class="dim">no taps</td></tr>'}
</tbody></table></div>

${swipesSection(scorecard)}

${notFromFarmSection(scorecard)}

<h3>Typing</h3>
<table><thead><tr><th>Video</th><th>Meant to type</th><th>In the text box</th><th>Exact</th></tr></thead><tbody>
${scorecard.typing.map((entry) => `<tr class="${entry.exact ? '' : 'bad'}"><td>${entry.video}</td><td>${escapeHtml(entry.intended)}</td><td>${escapeHtml(entry.typed ?? '(nothing)')}</td><td>${entry.exact ? 'yes' : 'no'}</td></tr>`).join('\n') || '<tr><td colspan="4" class="dim">no comment this run</td></tr>'}
</tbody></table>

<h3>Decisions</h3>
<table><thead><tr><th>Video</th><th>Screen</th><th>Label</th><th>Farm</th></tr></thead><tbody>
${scorecard.decisions.map((entry) => `<tr class="${entry.pass ? '' : 'bad'}"><td>${entry.video}</td><td>${escapeHtml(entry.screenId ?? '(not matched)')}</td><td>${escapeHtml(entry.expected ?? '–')}</td><td>${escapeHtml(entry.got)}</td></tr>`).join('\n') || '<tr><td colspan="4" class="dim">no videos</td></tr>'}
</tbody></table>

<h3>Touch values: farm vs finger</h3>
<p class="dim">Median (5th–95th percentile, distinct values, count). Finger reference: ${escapeHtml(fingerSourceText(scorecard.touch.fingerSource, scorecard.touch.fingerFiles))}.</p>
<table><thead><tr><th>Value</th><th>Farm</th><th>Finger</th></tr></thead><tbody>
${distributionRow('Contact radius (pt)', farm.radius, finger.radius)}
${distributionRow('Radius tolerance', farm.tolerance, finger.tolerance)}
${distributionRow('Tap down time (ms)', farm.tapDownMs, finger.tapDownMs)}
${distributionRow('Swipe speed (pt/ms)', farm.swipeSpeed, finger.swipeSpeed)}
${distributionRow('Swipe curvature', farm.swipeCurvature, finger.swipeCurvature)}
${distributionRow('Sample spacing (ms)', farm.sampleDtMs, finger.sampleDtMs)}
${distributionRow('Gap between actions (ms)', farm.gapsMs, undefined)}
</tbody></table>

<h3>Screenshot hiding</h3>
${leak ? `<p>Drawings ${escapeHtml(leak.drawings)} · ${leak.matchedCaptures} of ${leak.captures} captures matched a screen · ${leak.regionsChecked} regions compared, ${leak.regionsLeaked} showed drawings → hidden from captures: <b>${escapeHtml(hiddenLine)}</b></p>
${leak.regions.length ? `<table><thead><tr><th>Capture</th><th>Screen</th><th>Where</th><th>Changed pixels</th><th>Drawing seen</th></tr></thead><tbody>${leak.regions.slice(0, 60).map((region) => `<tr class="${region.leaked ? 'bad' : ''}"><td>${region.capture}</td><td>${escapeHtml(region.screenId)}</td><td>${region.kind}${region.gesture !== undefined ? ` (tap #${region.gesture})` : ''}</td><td>${Math.round(region.changedShare * 100)}%</td><td>${region.leaked ? 'yes' : 'no'}</td></tr>`).join('')}</tbody></table>` : ''}` : '<p class="dim">Not checked.</p>'}

<h3>Environment over the run</h3>
<table><thead><tr><th>At (s)</th><th>Check</th><th>Value</th></tr></thead><tbody>
${results.environment.map((event) => `<tr><td>${(event.atMs / 1000).toFixed(1)}</td><td>${escapeHtml(event.name)}</td><td>${escapeHtml(event.value)}</td></tr>`).join('\n')}
</tbody></table>

<h2>Compared with the baseline</h2>
${comparisonSection(input.comparison)}

<h2>Offline suite</h2>
${offlineSection(input.offline)}

<h2>agent:bench</h2>
${input.agentBench ? `<p>From <code>${escapeHtml(input.agentBench.file)}</code></p>${input.agentBench.lines.length ? `<ul>${input.agentBench.lines.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>` : ''}<pre>${escapeHtml(input.agentBench.text)}</pre>` : '<p class="dim">No agent:bench output given (<code>--agent-bench &lt;file&gt;</code>).</p>'}

<h2>Farm session</h2>
${input.agent ? `<p>Run folder: <code>${escapeHtml(input.agent.directory)}</code></p>${input.agent.summary ? `<pre>${escapeHtml(JSON.stringify(input.agent.summary, null, 2))}</pre>` : ''}` : '<p class="dim">No session.</p>'}
<p class="dim">Replay results: ${results.gestures.length} gestures, ${results.visits.length} screens shown, finished: ${results.finished ? 'yes' : 'no (the app was still in replay mode when the results were pulled)'}.</p>
</main>
</body>
</html>
`;
}
