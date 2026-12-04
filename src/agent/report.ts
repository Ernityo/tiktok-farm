// Reports for doomscroll runs, as local HTML files that open offline: each run
// folder in .agent-runs gets a report.html (the run's stats, then a waterfall of
// every video, step-time distributions, video table), .agent-runs/index.html
// lists all runs and puts up to three side by side, and .agent-runs/timeline.html
// puts every run on a day-by-day timeline with its stats (device, duration,
// videos, ads, skips, likes...). Written when a session stops; this command
// rewrites them all (e.g. for runs recorded before the reports):
//
//   npm run agent:report [-- .agent-runs/<run>]

import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { CAPTURE_INDEX } from '../devices/eyes/capture-log.js';
import { loadRegisteredDevices } from '../devices/registry.js';
import { modeForPhase, SCROLL_MODES, type ScrollMode } from './scroll-modes.js';
import { UPCOMING_DAYS, type PlannedRun } from './planned-runs.js';
import type { VideoSpans } from './trace.js';

export const RUNS_DIRECTORY = path.resolve('.agent-runs');
const PAGE_DIRECTORY = new URL('./report/', import.meta.url);

/** One video, trimmed to what the report draws. */
export interface ReportVideo {
    video: number;
    watch?: string;
    onNiche?: number;
    auto?: string;
    caption: string;
    place?: string;
    screenMs?: number;
    modelMs?: number;
    provider?: string;
    /** The planned time on screen. */
    watchMs?: number;
    liked?: boolean;
    saved?: boolean;
    /** A comment was posted. */
    commented?: boolean;
    /** The comment the session tried to leave: its text, and whether it went through. */
    comment?: { text: string; verified?: boolean; error?: string };
    followed?: boolean;
    retries?: number;
    spans?: VideoSpans;
    /** Dataset rows: the full frame (in the run folder) and the caption crop the model got, in its pixels. */
    frame?: { file: string; width: number; height: number };
    captionRect?: { x: number; y: number; width: number; height: number };
    /** Dataset rows: how it was decided ('model', 'rule', 'mcp', 'model-error'). */
    decidedBy?: string;
}

/** What happened in a run, counted. From summary.json, or from the decisions when the run never wrote one. */
export interface RunStats {
    videos: number;
    ads: number;
    skips: number;
    likes: number;
    saves: number;
    comments: number;
    follows: number;
    onNiche: number;
    /** Share of judged videos on-niche (0-1). */
    onNicheShare: number;
    search?: { query: string; videos: number; error?: string };
}

export interface ReportRun {
    /** The run folder's name. */
    id: string;
    app: string;
    /** The phone's name (devices.json), and its UDID. */
    device?: string;
    udid?: string;
    /** warmup1 / warmup2 / normal, when known. */
    mode?: string;
    stats?: RunStats;
    /** True when the stats were counted from decisions.jsonl (no summary.json: the run crashed or is still going). */
    statsFromDecisions?: boolean;
    account?: string;
    source?: string;
    personality?: string;
    startedAt?: string;
    settings?: { settleMs?: number; earlyDecide?: boolean };
    model?: string;
    warmup?: unknown;
    reason?: string;
    elapsedMs?: number;
    videos: ReportVideo[];
    /** Every screenshot the run took (captures.jsonl, src/devices/eyes/capture-log.ts), in order. */
    captures?: ReportCapture[];
}

/** One screenshot of the run: its file in the run folder, when, and what asked for it. */
export interface ReportCapture {
    n: number;
    file: string;
    sameAs?: number;
    at: string;
    kind: string;
    afterVideo?: number;
    beforeStart?: boolean;
    where: string[];
}

async function readJson(file: string): Promise<Record<string, unknown> | undefined> {
    try {
        return JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    } catch {
        return undefined;
    }
}

const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
const number = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

const object = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? value as Record<string, unknown> : {});

/** The frame and caption crop of a dataset row (schemaVersion 2+), when they are well formed. */
function frameParts(line: Record<string, unknown>): Pick<ReportVideo, 'frame' | 'captionRect'> {
    const frame = object(line.frame);
    const file = text(frame.file);
    const width = number(frame.width);
    const height = number(frame.height);
    // A file name only: the page loads it next to report.html.
    if (!file || !/^[\w.-]+$/.test(file) || width === undefined || height === undefined) return {};
    const crop = object(object(object(line.modelInput).caption).crop);
    const rect = { x: number(crop.x), y: number(crop.y), width: number(crop.width), height: number(crop.height) };
    const complete = Object.values(rect).every((value) => value !== undefined);
    return {
        frame: { file, width, height },
        ...(complete ? { captionRect: rect as NonNullable<ReportVideo['captionRect']> } : {}),
    };
}

/** A decision's `commented`: { text, verified?, error? } (older runs: true). A failed attempt is not a comment. */
function commentParts(value: unknown): Pick<ReportVideo, 'commented' | 'comment'> {
    if (!value) return {};
    const attempt = object(value);
    const commentText = text(attempt.text);
    const error = text(attempt.error);
    return {
        ...(error ? {} : { commented: true }),
        ...(commentText !== undefined ? {
            comment: {
                text: commentText,
                ...(typeof attempt.verified === 'boolean' ? { verified: attempt.verified } : {}),
                ...(error ? { error } : {}),
            },
        } : {}),
    };
}

const posted = (line: Record<string, unknown>) => Boolean(line.commented) && !text(object(line.commented).error);

function reportVideo(line: Record<string, unknown>): ReportVideo {
    const plan = (line.plan ?? {}) as Record<string, unknown>;
    const timed = (line.timed ?? {}) as Record<string, unknown>;
    const pick = <T>(key: string, value: T | undefined) => (value === undefined ? {} : { [key]: value });
    return {
        video: number(line.video) ?? 0,
        caption: (text(line.caption) ?? '').slice(0, 120),
        ...pick('watch', text(plan.watch)),
        ...pick('onNiche', number(plan.onNiche)),
        ...pick('auto', text(line.auto)),
        ...pick('place', text(line.place)),
        ...pick('screenMs', number(line.screenMs)),
        ...pick('modelMs', number(line.modelMs)),
        ...pick('provider', text(line.provider)),
        ...pick('watchMs', number(timed.watchMs)),
        ...(line.liked === true ? { liked: true } : {}),
        ...(line.saved === true ? { saved: true } : {}),
        ...commentParts(line.commented),
        ...(line.followed ? { followed: true } : {}),
        ...(Array.isArray(line.retrySwipes) && line.retrySwipes.length ? { retries: line.retrySwipes.length } : {}),
        ...(line.spans && typeof line.spans === 'object' ? { spans: line.spans as VideoSpans } : {}),
        ...frameParts(line),
        ...pick('decidedBy', text(object(line.decision).by)),
    };
}

const count = (lines: Array<Record<string, unknown>>, test: (line: Record<string, unknown>) => boolean) => lines.filter(test).length;
const isAdLine = (line: Record<string, unknown>) => line.isAd === true || line.auto === 'ad';

/** Stats counted from the decisions, for runs without a summary.json. */
function statsFromDecisions(lines: Array<Record<string, unknown>>): RunStats {
    const judged = lines.filter((line) => !line.auto && !line.isAd);
    const onNiche = count(judged, (line) => (number(object(line.plan).onNiche) ?? 0) >= 0.5);
    return {
        videos: judged.length,
        ads: count(lines, isAdLine),
        skips: count(judged, (line) => object(line.plan).watch === 'skip'),
        likes: count(lines, (line) => line.liked === true),
        saves: count(lines, (line) => line.saved === true),
        comments: count(lines, posted),
        follows: count(lines, (line) => Boolean(line.followed)),
        onNiche,
        onNicheShare: judged.length ? Math.round((onNiche / judged.length) * 100) / 100 : 0,
    };
}

function statsFromSummary(summary: Record<string, unknown>): RunStats | undefined {
    const videos = number(summary.videos);
    if (videos === undefined) return undefined;
    const search = object(summary.search);
    const query = text(search.query);
    return {
        videos,
        ads: number(summary.ads) ?? 0,
        skips: number(summary.skips) ?? 0,
        likes: number(summary.likes) ?? 0,
        saves: number(summary.saves) ?? 0,
        comments: number(summary.comments) ?? 0,
        follows: number(summary.follows) ?? 0,
        onNiche: number(summary.onNiche) ?? 0,
        onNicheShare: number(summary.onNicheShare) ?? 0,
        ...(query ? { search: { query, videos: number(search.videos) ?? 0, ...(text(search.error) ? { error: text(search.error) } : {}) } } : {}),
    };
}

/** The scroll mode: recorded by the runner, or implied by the warm-up phase. */
function modeOf(meta: Record<string, unknown>): string | undefined {
    const mode = text(meta.mode);
    if (mode) return mode;
    const phase = text(object(meta.warmup).phase);
    return phase === 'persona' || phase === 'niche' || phase === 'done' ? modeForPhase(phase) : undefined;
}

/** A one-line run report for the console. */
export function runStatsLine(summary: {
    app: string; device?: string; udid?: string; account?: string; elapsedMs: number; reason: string;
    videos: number; ads: number; skips: number; likes: number; saves: number; comments: number; follows: number; onNicheShare: number;
}): string {
    const seconds = Math.round(summary.elapsedMs / 1000);
    return [
        summary.device ?? summary.udid ?? 'unknown device',
        `${summary.app}${summary.account ? ` ${summary.account}` : ''}`,
        `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`,
        `${summary.videos} videos`, `${summary.ads} ads`, `${summary.skips} skips`, `${summary.likes} likes`,
        `${summary.saves} saves`, `${summary.comments} comments`, `${summary.follows} follows`,
        `${Math.round(summary.onNicheShare * 100)}% on-niche`, summary.reason,
    ].join(' · ');
}

/** UDID → phone name from devices.json, for runs recorded before session.json had the name. */
export async function deviceNames(): Promise<Map<string, string>> {
    const devices = await loadRegisteredDevices().catch(() => []);
    return new Map(devices.filter((device) => device.name.trim()).map((device) => [device.udid, device.name.trim()]));
}

/** Reads a run folder; undefined when it holds neither a session nor decisions. */
/** `captures`: also every screenshot of the run (only its own report shows them). */
export async function loadRun(directory: string, names?: Map<string, string>, { captures: withCaptures = false } = {}): Promise<ReportRun | undefined> {
    const session = await readJson(path.join(directory, 'session.json'));
    const raw = await readFile(path.join(directory, 'decisions.jsonl'), 'utf8').catch(() => '');
    const lines = raw.split('\n').filter(Boolean).flatMap((line): Array<Record<string, unknown>> => {
        try {
            return [JSON.parse(line) as Record<string, unknown>];
        } catch {
            return [];
        }
    });
    if (!session && !lines.length) return undefined;
    const summary = await readJson(path.join(directory, 'summary.json'));
    const id = path.basename(directory);
    const meta = (session?.meta ?? {}) as Record<string, unknown>;
    const run: ReportRun = {
        id,
        app: text(session?.app) ?? /-(tiktok|facebook|instagram)-/.exec(id)?.[1] ?? 'unknown',
        videos: lines.map(reportVideo),
    };
    const udid = text(session?.udid) ?? text(summary?.udid);
    if (udid) run.udid = udid;
    const device = text(session?.device) ?? text(summary?.device) ?? (udid ? names?.get(udid) : undefined);
    if (device) run.device = device;
    const mode = modeOf(meta);
    if (mode) run.mode = mode;
    const fromSummary = summary ? statsFromSummary(summary) : undefined;
    run.stats = fromSummary ?? statsFromDecisions(lines);
    if (!fromSummary) run.statsFromDecisions = true;
    const account = text(session?.account);
    if (account) run.account = account;
    const source = text(session?.source);
    if (source) run.source = source;
    const personality = text(session?.personality);
    if (personality) run.personality = personality;
    const startedAt = text(session?.startedAt);
    if (startedAt) run.startedAt = startedAt;
    if (session?.settings && typeof session.settings === 'object') run.settings = session.settings as ReportRun['settings'] & object;
    const model = lines.map((line) => text(line.model)).find(Boolean);
    if (model) run.model = model;
    if (meta.warmup) run.warmup = meta.warmup;
    const reason = text(summary?.reason);
    if (reason) run.reason = reason;
    const elapsedMs = number(summary?.elapsedMs);
    if (elapsedMs !== undefined) run.elapsedMs = elapsedMs;
    const captures = withCaptures ? await readCaptures(directory) : [];
    if (captures.length) run.captures = captures;
    return run;
}

async function readCaptures(directory: string): Promise<ReportCapture[]> {
    const raw = await readFile(path.join(directory, CAPTURE_INDEX), 'utf8').catch(() => '');
    return raw.split('\n').filter(Boolean).flatMap((line): ReportCapture[] => {
        try {
            const entry = JSON.parse(line) as Record<string, unknown>;
            const n = number(entry.n);
            const file = text(entry.file);
            const at = text(entry.at);
            if (n === undefined || !file || !at) return [];
            const afterVideo = number(entry.afterVideo);
            const sameAs = number(entry.sameAs);
            return [{
                n, file, at, kind: text(entry.kind) ?? 'frame',
                where: Array.isArray(entry.where) ? entry.where.filter((item): item is string => typeof item === 'string') : [],
                ...(afterVideo !== undefined ? { afterVideo } : {}),
                ...(sameAs !== undefined ? { sameAs } : {}),
                ...(entry.beforeStart === true ? { beforeStart: true } : {}),
            }];
        } catch {
            return [];
        }
    });
}

function escapeHtml(value: string): string {
    return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/**
 * A self-contained page: the data inline as JSON, drawn by page.js. `embed`: for
 * the dashboard's Runs tab (inside its frame): dark, no page background.
 * `planned`: the timeline's upcoming scheduled runs (src/agent/planned-runs.ts).
 */
export async function renderReport(
    runs: ReportRun[], kind: 'run' | 'index' | 'timeline', { embed = false, planned = [] as PlannedRun[] } = {},
): Promise<string> {
    const [css, js] = await Promise.all([
        readFile(new URL('page.css', PAGE_DIRECTORY), 'utf8'),
        readFile(new URL('page.js', PAGE_DIRECTORY), 'utf8'),
    ]);
    const title = kind === 'index'
        ? 'Doomscroll runs'
        : kind === 'timeline'
            ? 'Doomscroll timeline'
            : `Doomscroll run · ${runs[0]?.app ?? ''} ${runs[0]?.account ?? ''}`.trim();
    const modes = Object.fromEntries(Object.entries(SCROLL_MODES).map(([name, spec]) => [name, spec.label])) as Record<ScrollMode, string>;
    // `<` escaped so a caption can't close the script tag.
    const data = JSON.stringify({ kind, runs, modes, ...(kind === 'timeline' ? { planned, upcomingDays: UPCOMING_DAYS } : {}) }).replace(/</g, '\\u003c');
    return `<!doctype html>
<html lang="en"${embed ? ' data-theme="dark" class="embed"' : ''}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${css}</style>
</head>
<body>
<main id="app"></main>
<div id="tooltip" role="tooltip" hidden></div>
<script id="data" type="application/json">${data}</script>
<script>${js}</script>
</body>
</html>
`;
}

async function runDirectories(runsDirectory: string): Promise<string[]> {
    const entries = await readdir(runsDirectory, { withFileTypes: true }).catch(() => []);
    return entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(runsDirectory, entry.name)).sort();
}

/** Every run in the folder, newest first. */
export async function loadAllRuns(runsDirectory = RUNS_DIRECTORY, names?: Map<string, string>): Promise<ReportRun[]> {
    const lookup = names ?? await deviceNames();
    return (await Promise.all((await runDirectories(runsDirectory)).map((directory) => loadRun(directory, lookup))))
        .filter((run): run is ReportRun => run !== undefined)
        .reverse();
}

/** The runs the timeline can place (a start time), without their videos: it only needs the stats. */
export function timelineRuns(runs: ReportRun[]): ReportRun[] {
    return runs.filter((run) => run.startedAt || /^\d{4}-\d\d-\d\dT/.test(run.id)).map((run) => ({ ...run, videos: [] }));
}

/** Rewrites .agent-runs/index.html and timeline.html from every run folder in it. */
export async function writeIndex(runsDirectory = RUNS_DIRECTORY, names?: Map<string, string>): Promise<string> {
    const runs = await loadAllRuns(runsDirectory, names);
    const file = path.join(runsDirectory, 'index.html');
    await writeFile(file, await renderReport(runs, 'index'));
    await writeFile(path.join(runsDirectory, 'timeline.html'), await renderReport(timelineRuns(runs), 'timeline'));
    return file;
}

/** Writes the run's report.html, then refreshes the index and timeline next to it. */
export async function writeRunReport(directory: string): Promise<string | undefined> {
    const names = await deviceNames();
    const run = await loadRun(directory, names, { captures: true });
    if (!run) return undefined;
    const file = path.join(directory, 'report.html');
    await writeFile(file, await renderReport([run], 'run'));
    await writeIndex(path.dirname(directory), names);
    return file;
}

async function main(): Promise<void> {
    const only = process.argv[2];
    const directories = only ? [path.resolve(only)] : await runDirectories(RUNS_DIRECTORY);
    const names = await deviceNames();
    for (const directory of directories) {
        const run = await loadRun(directory, names, { captures: true });
        if (run) await writeFile(path.join(directory, 'report.html'), await renderReport([run], 'run'));
    }
    const index = await writeIndex(only ? path.dirname(path.resolve(only)) : RUNS_DIRECTORY, names);
    console.log(`[report] ${directories.length} run${directories.length === 1 ? '' : 's'} · open ${index} · timeline ${path.join(path.dirname(index), 'timeline.html')}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
    await main();
}
