// npm run bench:e2e -- --udid <xr> [--app tiktok|instagram|facebook] [--ids a,b,c]
//     [--allow-unverified] [--backend wda|ble] [--videos N] [--model-decisions]
//     [--update-baseline] [--drawings off|hidden|visible] [--boxes] [--agent-bench <file>]
//
// The Farm Bench end-to-end run (docs/farm-bench-plan.md step 5,
// docs/bench-replay.md "Running the end-to-end bench"):
//
// 1. builds a scenario from the verified screens and pushes it into Farm Bench;
// 2. launches Farm Bench straight into replay mode (devicectl);
// 3. runs the farm's normal agent session on it (capture → detection →
//    decision → tap/swipe/type), with the app's bundle ID pointed at Farm
//    Bench. Decisions come from a scripted decider by default (same plan every
//    run, free); --model-decisions uses the real OpenRouter model;
// 4. pulls the replay results, checks whether the tap drawings leaked into the
//    farm's captures, scores everything (src/bench/scorecard.ts), runs the
//    offline suite, compares with .bench-runs/baseline.json and writes
//    .bench-runs/<time>/report.html.
//
// Exits 1 on any failed check or regression. --update-baseline saves this run
// as the baseline when it passed. Needs wda:service running; never starts it.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';

import sharp from 'sharp';

import type { AppContext } from '../agent/session.js';
import type { PointerAction } from '../devices/humanize.js';
import { BASELINE_FILE, baselineKey, compareWithBaseline, readBaseline, writeBaseline, type BaselineComparison } from './baseline.js';
import { checkCaptureLeaks, type CaptureSample, type LeakReport } from './capture-leak.js';
import type { OfflineReport } from './compare.js';
import { renderE2eReport, type AgentBenchSummary, type RunTags } from './e2e-report.js';
import { fingerprint, matchFingerprint, scenarioFingerprints, type ScreenPrint } from './fingerprint.js';
import { loadFingerReference, RECORDINGS_DIR } from './finger-reference.js';
import { parseReplayResults, type ReplayResults } from './replay-results.js';
import {
    buildScenario, FARM_BENCH_BUNDLE_ID, launchReplayCommand, pullNewestResults, pushScenario, runDevicectl,
    type CommandRunner, type DevicectlCommand, type ReplayDrawings, type Scenario,
} from './scenario.js';
import { BENCH_APPS, BENCH_SCREENS_DIR, loadManifest, type BenchApp, type BenchScreen } from './screens.js';
import { BACKENDS, buildScorecard, farmDecision, type Backend, type CaptureTiming, type Check, type FarmRow, type Scorecard, type TouchTiming } from './scorecard.js';
import { canCommentOn, SCRIPTED_COMMENT, ScriptedDecider } from './scripted-decider.js';

export const BENCH_RUNS_DIR = path.resolve('.bench-runs');
export const PATCHES_DIR = path.resolve('Patches');
/** Videos carried out by default: test runs stay tiny. */
export const DEFAULT_VIDEOS = 6;
/** Wait after launching Farm Bench before the farm connects (the app loads the scenario). */
const LAUNCH_WAIT_MS = 3000;
/** Wait after the session before pulling (the app rewrites its results every half second). */
const FLUSH_WAIT_MS = 1500;
/** Captures kept for the screenshot-hiding check. */
const MAX_KEPT_CAPTURES = 300;

export interface E2eOptions {
    udid: string;
    app: BenchApp;
    ids?: string[];
    allowUnverified?: boolean;
    backend?: Backend;
    videos?: number;
    modelDecisions?: boolean;
    updateBaseline?: boolean;
    drawings?: ReplayDrawings;
    boxes?: boolean;
    /** A saved `npm run agent:bench` output to fold into the report. */
    agentBench?: string;
    /** Where run folders go (default .bench-runs). */
    outRoot?: string;
    screensDir?: string;
    baselineFile?: string;
    recordingsDir?: string;
    bundleId?: string;
}

/** What the farm session needs from the bench. */
export interface AgentRunParams {
    app: BenchApp;
    udid: string;
    bundleId: string;
    videos: number;
    logDirectory: string;
    decisions: { kind: 'scripted'; decider: ScriptedDecider } | { kind: 'model'; apiKey: string };
    /** The run may comment (the scenario has a comment sheet to type in). */
    comments: boolean;
    /** Times every capture and touch (and keeps the captures). */
    wrapContext(context: AppContext): AppContext;
    log(line: string): void;
}

export interface AgentRunOutcome {
    logDirectory: string;
    summary?: Record<string, unknown>;
    error?: string;
}

export type AgentRunner = (params: AgentRunParams) => Promise<AgentRunOutcome>;

export interface E2eDeps {
    devicectl: CommandRunner;
    runAgent: AgentRunner;
    sleep(ms: number): Promise<void>;
    now(): Date;
    gitSha(): Promise<string>;
    wdaPatchHash(): Promise<string>;
    runOffline(screens: readonly BenchScreen[], screensDir: string): Promise<OfflineReport>;
    log(line: string): void;
    env: Record<string, string | undefined>;
}

export interface E2eResult {
    runDir: string;
    reportFile: string;
    pass: boolean;
    failures: string[];
    scorecard: Scorecard;
    comparison: BaselineComparison;
    leak: LeakReport;
    baselineUpdated: boolean;
}

// ---------------------------------------------------------------------------
// Timing captures and touches

/** Where a list of pointer actions first puts the finger. */
export function firstPoint(actions: readonly PointerAction[]): { x: number; y: number } | undefined {
    const move = actions.find((action): action is Extract<PointerAction, { type: 'pointerMove' }> => action.type === 'pointerMove');
    return move ? { x: move.x, y: move.y } : undefined;
}

/** Wraps an app context so every capture and touch is timed (and captures kept). */
export class BenchRecorder {
    readonly captures: CaptureSample[] = [];
    readonly captureTimings: CaptureTiming[] = [];
    readonly touches: TouchTiming[] = [];

    constructor(private readonly clock: () => number = Date.now) {}

    readonly wrap = (context: AppContext): AppContext => ({
        ...context,
        screenshot: async () => {
            const startedAt = this.clock();
            const image = await context.screenshot();
            const endedAt = this.clock();
            this.captureTimings.push({ startedAt, endedAt });
            if (this.captures.length < MAX_KEPT_CAPTURES) this.captures.push({ at: endedAt, image });
            return image;
        },
        touch: {
            udid: context.touch.udid,
            perform: async (actions) => {
                const startedAt = this.clock();
                await context.touch.perform(actions);
                const first = firstPoint(actions);
                this.touches.push({ startedAt, endedAt: this.clock(), ...(first ? { first } : {}) });
            },
        },
    });
}

// ---------------------------------------------------------------------------
// Tags

export function deviceDetailsCommand(udid: string): DevicectlCommand {
    return { command: 'xcrun', args: ['devicectl', 'device', 'info', 'details', '--device', udid, '--json-output', '-'] };
}

/** Phone model and iOS version from a `devicectl device info details` listing (looked up by key: the shape isn't documented). */
export function deviceDetailsFromListing(listing: unknown): { phoneModel?: string; iosVersion?: string } {
    const found: Record<string, string> = {};
    const walk = (value: unknown): void => {
        if (Array.isArray(value)) value.forEach(walk);
        else if (value && typeof value === 'object') {
            for (const [key, entry] of Object.entries(value)) {
                if (typeof entry === 'string' && !(key in found)) found[key] = entry;
                else walk(entry);
            }
        }
    };
    walk(listing);
    const phoneModel = found.marketingName ?? found.productType;
    const iosVersion = found.osVersionNumber ?? found.productVersion;
    return { ...(phoneModel ? { phoneModel } : {}), ...(iosVersion ? { iosVersion } : {}) };
}

/** sha256 over Patches/*.patch (name and content, sorted by name): which WDA patches the phone's WDA was built with. */
export async function patchHash(directory = PATCHES_DIR): Promise<string> {
    const hash = createHash('sha256');
    const names = (await readdir(directory).catch(() => [] as string[])).filter((name) => name.endsWith('.patch')).sort();
    for (const name of names) {
        hash.update(`${name}\n`);
        hash.update(await readFile(path.join(directory, name)));
    }
    return names.length ? hash.digest('hex') : 'none';
}

const gitHead = () => new Promise<string>((resolve) => {
    execFile('git', ['rev-parse', 'HEAD'], (error, stdout) => resolve(error ? 'unknown' : stdout.trim()));
});

// ---------------------------------------------------------------------------
// Reading the farm's run

/** The farm's video rows, each matched to the scenario screen its frame shows. */
export async function readFarmRows(logDirectory: string, prints: readonly ScreenPrint[]): Promise<FarmRow[]> {
    const raw = await readFile(path.join(logDirectory, 'decisions.jsonl'), 'utf8').catch(() => '');
    const rows: FarmRow[] = [];
    for (const line of raw.split('\n').filter(Boolean)) {
        let row: Record<string, unknown>;
        try {
            row = JSON.parse(line) as Record<string, unknown>;
        } catch {
            continue;
        }
        const frame = (row.frame ?? {}) as { file?: unknown; grabMs?: unknown };
        let screenId: string | undefined;
        if (typeof frame.file === 'string' && /^[\w.-]+$/.test(frame.file)) {
            const image = await readFile(path.join(logDirectory, frame.file)).catch(() => undefined);
            if (image) screenId = matchFingerprint(await fingerprint(image), prints)?.id;
        }
        const commented = row.commented && typeof row.commented === 'object' ? row.commented as { text?: unknown } : undefined;
        rows.push({
            video: typeof row.video === 'number' ? row.video : rows.length + 1,
            ...(screenId ? { screenId } : {}),
            decision: farmDecision(row),
            ...(typeof commented?.text === 'string' ? { comment: commented.text } : {}),
            ...(typeof frame.grabMs === 'number' ? { grabMs: frame.grabMs } : {}),
        });
    }
    return rows;
}

/** The model comparisons in a saved agent:bench output ("[bench] <model>: same as recorded x/y ..."). */
export function agentBenchLines(text: string): string[] {
    return text.split('\n').map((line) => line.trim()).filter((line) => /^\[bench\] .+: same as recorded \d+\/\d+/.test(line));
}

async function reportImages(folder: string, scenario: Scenario, ids: Iterable<string>): Promise<Map<string, string>> {
    const images = new Map<string, string>();
    for (const id of new Set(ids)) {
        const screen = scenario.screens.find((entry) => entry.id === id);
        if (!screen) continue;
        const data = await readFile(path.join(folder, screen.image)).catch(() => undefined);
        if (!data) continue;
        const jpeg = await sharp(data).resize({ width: scenario.device.width }).jpeg({ quality: 70 }).toBuffer();
        images.set(id, `data:image/jpeg;base64,${jpeg.toString('base64')}`);
    }
    return images;
}

const stamp = (now: Date) => now.toISOString().replace(/[:.]/g, '-').replace(/Z$/, '');

// ---------------------------------------------------------------------------
// The run

export async function runE2e(options: E2eOptions, deps: E2eDeps): Promise<E2eResult> {
    const backend = options.backend ?? 'wda';
    const videos = options.videos ?? DEFAULT_VIDEOS;
    const drawings = options.drawings ?? 'hidden';
    const bundleId = options.bundleId ?? FARM_BENCH_BUNDLE_ID;
    const screensDir = options.screensDir ?? BENCH_SCREENS_DIR;
    const started = deps.now();
    const runName = stamp(started);
    const runDir = path.join(options.outRoot ?? BENCH_RUNS_DIR, runName);
    await mkdir(runDir, { recursive: true });
    const log = deps.log;

    // 1. The scenario.
    const built = await buildScenario({
        apps: [options.app], ids: options.ids, allowUnverified: options.allowUnverified, name: `e2e-${runName}`, now: started,
    }, path.join(runDir, 'scenario'), screensDir);
    const { scenario, folder } = built;
    log(`scenario ${scenario.name}: ${scenario.screens.length} screens${scenario.verifiedOnly ? '' : ' (includes unconfirmed screens: a dry run)'}`);
    if (built.skipped.length) log(`left out:\n  - ${built.skipped.join('\n  - ')}`);
    const runVideos = Math.max(1, Math.min(videos, scenario.order.length));
    if (runVideos < videos) log(`only ${scenario.order.length} screens: running ${runVideos} videos`);
    const prints = await scenarioFingerprints(folder, scenario);

    // 2. Push and launch.
    const details = await deps.devicectl(deviceDetailsCommand(options.udid))
        .then(({ stdout }) => deviceDetailsFromListing(JSON.parse(stdout)))
        .catch((error: unknown) => {
            log(`phone details not read: ${error instanceof Error ? error.message : String(error)}`);
            return {};
        });
    log('pushing the scenario to Farm Bench');
    await pushScenario(options.udid, folder, deps.devicectl, bundleId);
    log(`launching Farm Bench in replay mode (drawings ${drawings})`);
    await deps.devicectl(launchReplayCommand(options.udid, { drawings, boxes: options.boxes ?? false }, bundleId));
    await deps.sleep(LAUNCH_WAIT_MS);

    // 3. The farm's own session.
    const recorder = new BenchRecorder();
    const comments = scenario.screens.some((screen) => canCommentOn(screen, scenario));
    let decisions: AgentRunParams['decisions'];
    if (options.modelDecisions) {
        const apiKey = deps.env.OPENROUTER_API_KEY;
        if (!apiKey) throw new Error('--model-decisions needs OPENROUTER_API_KEY in .env');
        decisions = { kind: 'model', apiKey };
    } else {
        decisions = { kind: 'scripted', decider: new ScriptedDecider(scenario, prints, comments ? { comment: SCRIPTED_COMMENT } : {}) };
    }
    const agentDir = path.join(runDir, 'agent');
    log(`running the farm session: ${runVideos} videos, ${decisions.kind} decisions`);
    let agent: AgentRunOutcome;
    try {
        agent = await deps.runAgent({
            app: options.app, udid: options.udid, bundleId, videos: runVideos, logDirectory: agentDir, decisions, comments,
            wrapContext: recorder.wrap, log: (line) => log(`[farm] ${line}`),
        });
    } catch (error) {
        agent = { logDirectory: agentDir, error: error instanceof Error ? error.message : String(error) };
    }
    if (agent.error) log(`the farm session stopped with an error: ${agent.error}`);

    // 4. Results back.
    await deps.sleep(FLUSH_WAIT_MS);
    log('pulling the replay results');
    const resultsFile = await pullNewestResults(options.udid, path.join(runDir, 'results'), deps.devicectl, bundleId);
    if (!resultsFile) throw new Error('Farm Bench has no results file: did replay start? (check the phone shows the first screen)');
    const results: ReplayResults = parseReplayResults(JSON.parse(await readFile(resultsFile, 'utf8')));
    if (results.scenario.name !== scenario.name) {
        throw new Error(`The newest results are for scenario ${results.scenario.name}, not ${scenario.name}: Farm Bench didn't play the pushed scenario`);
    }

    // 5. Score.
    const leak = await checkCaptureLeaks({ results, captures: recorder.captures, scenario, scenarioFolder: folder, prints });
    log(`drawings hidden from captures: ${leak.drawings === 'off' ? 'not checked (drawings off)' : leak.verdict === 'unchecked' ? 'not checked' : leak.verdict === 'hidden' ? 'yes' : 'no'}`);
    const rows = await readFarmRows(agent.logDirectory, prints);
    const manifest = await loadManifest(screensDir);
    log('running the offline suite');
    const offline = await deps.runOffline(manifest.screens.filter((entry) => entry.app === options.app), screensDir);
    const verifiedOffline = offline.results.filter((result) => result.verified);
    const offlineCheck: Check = {
        id: 'offline-suite', section: 'offline', label: 'Offline suite (verified screens)',
        value: `${verifiedOffline.length - offline.verifiedFailures}/${verifiedOffline.length} pass`, expected: 'all pass',
        status: verifiedOffline.length ? (offline.verifiedFailures ? 'fail' : 'pass') : 'n/a',
    };
    const scorecard = buildScorecard({
        backend, results, rows,
        labels: new Map(scenario.screens.map((screen) => [screen.id, screen.decision])),
        reference: await loadFingerReference(options.recordingsDir ?? RECORDINGS_DIR),
        captures: recorder.captureTimings, touches: recorder.touches, leak, extraChecks: [offlineCheck],
    });
    if (verifiedOffline.length) scorecard.metrics.offlinePassRate = (verifiedOffline.length - offline.verifiedFailures) / verifiedOffline.length;

    // 6. Baseline.
    const baselineFile = options.baselineFile ?? BASELINE_FILE;
    const baseline = await readBaseline(baselineFile);
    const key = baselineKey(options.app, backend);
    const checkStatuses = Object.fromEntries(scorecard.checks.map((check) => [check.id, check.status]));
    const comparison = compareWithBaseline(baseline.entries[key], { metrics: scorecard.metrics, checks: checkStatuses });

    const failures = [
        ...(agent.error ? [`Farm session error: ${agent.error}`] : []),
        ...scorecard.checks.filter((check) => check.status === 'fail').map((check) => `${check.label}: ${check.value} (passes when ${check.expected})`),
        ...comparison.regressions.map((regression) => `Regression: ${regression.detail}`),
    ];
    const pass = failures.length === 0;
    const sha = await deps.gitSha();

    let agentBench: AgentBenchSummary | undefined;
    if (options.agentBench) {
        const text = await readFile(options.agentBench, 'utf8');
        agentBench = { file: options.agentBench, text, lines: agentBenchLines(text) };
    }
    const tags: RunTags = {
        startedAt: started.toISOString(), run: runName, sha, wdaPatchHash: await deps.wdaPatchHash(), udid: options.udid,
        backend, app: options.app, decisions: decisions.kind, videos: runVideos, ...details,
    };
    const agentSummary = agent.summary;
    const html = renderE2eReport({
        tags, results, scenario, scorecard, leak, offline, comparison, failures,
        images: await reportImages(folder, scenario, results.visits.map((visit) => visit.screenId)),
        ...(agentBench ? { agentBench } : {}),
        agent: { directory: agent.logDirectory, ...(agentSummary ? { summary: agentSummary } : {}), ...(agent.error ? { error: agent.error } : {}) },
    });
    const reportFile = path.join(runDir, 'report.html');
    await writeFile(reportFile, html);
    await writeFile(path.join(runDir, 'scorecard.json'), `${JSON.stringify({
        tags, pass, failures, scorecard, comparison,
        leak: { ...leak, regions: leak.regions },
        offline: { verifiedFailures: offline.verifiedFailures, summary: offline.summary },
    }, null, 2)}\n`);

    let baselineUpdated = false;
    if (options.updateBaseline) {
        if (!pass) log('baseline not updated: the run failed');
        else if (!scenario.verifiedOnly) log('baseline not updated: the scenario includes unconfirmed screens (a dry run)');
        else {
            await writeBaseline({
                savedAt: deps.now().toISOString(), run: runName, sha, app: options.app, backend,
                metrics: scorecard.metrics, checks: checkStatuses,
            }, baselineFile);
            baselineUpdated = true;
            log(`baseline updated for ${key}`);
        }
    }
    return { runDir, reportFile, pass, failures, scorecard, comparison, leak, baselineUpdated };
}

// ---------------------------------------------------------------------------
// CLI

export function parseE2eArgs(argv: string[], env: Record<string, string | undefined> = process.env): E2eOptions {
    const { values } = parseArgs({
        args: argv,
        options: {
            udid: { type: 'string' },
            app: { type: 'string', default: 'tiktok' },
            ids: { type: 'string' },
            'allow-unverified': { type: 'boolean', default: false },
            backend: { type: 'string', default: 'wda' },
            videos: { type: 'string', default: String(DEFAULT_VIDEOS) },
            'model-decisions': { type: 'boolean', default: false },
            'update-baseline': { type: 'boolean', default: false },
            drawings: { type: 'string', default: 'hidden' },
            boxes: { type: 'boolean', default: false },
            'agent-bench': { type: 'string' },
        },
    });
    const udid = values.udid ?? env.IOS_UDID;
    if (!udid) throw new Error('Pass --udid <the iPhone XR\'s UDID> (it is in devices.json)');
    if (!(BENCH_APPS as readonly string[]).includes(values.app)) throw new Error(`--app must be one of ${BENCH_APPS.join(', ')}`);
    if (!(BACKENDS as readonly string[]).includes(values.backend)) throw new Error(`--backend must be one of ${BACKENDS.join(', ')}`);
    if (!['off', 'hidden', 'visible'].includes(values.drawings)) throw new Error('--drawings must be off, hidden or visible');
    const videos = Number.parseInt(values.videos, 10);
    if (!Number.isInteger(videos) || videos < 1 || videos > 50) throw new Error('--videos must be 1-50');
    const ids = values.ids?.split(',').map((id) => id.trim()).filter(Boolean);
    return {
        udid,
        app: values.app as BenchApp,
        ...(ids?.length ? { ids } : {}),
        allowUnverified: values['allow-unverified'],
        backend: values.backend as Backend,
        videos,
        modelDecisions: values['model-decisions'],
        updateBaseline: values['update-baseline'],
        drawings: values.drawings as ReplayDrawings,
        boxes: values.boxes,
        ...(values['agent-bench'] ? { agentBench: values['agent-bench'] } : {}),
    };
}

export function defaultDeps(): E2eDeps {
    return {
        devicectl: runDevicectl,
        runAgent: async (params) => (await import('./e2e-agent.js')).runFarmSession(params),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        now: () => new Date(),
        gitSha: gitHead,
        wdaPatchHash: () => patchHash(),
        runOffline: async (screens, directory) => (await import('./compare.js')).runOffline(screens, { verifiedOnly: true, directory }),
        log: (line) => console.log(`[bench:e2e] ${line}`),
        env: process.env,
    };
}

async function main(): Promise<void> {
    const options = parseE2eArgs(process.argv.slice(2));
    const result = await runE2e(options, defaultDeps());
    console.log(`[bench:e2e] ${result.pass ? 'PASS' : 'FAIL'} · report: ${result.reportFile}`);
    for (const line of result.failures) console.log(`[bench:e2e]   - ${line}`);
    process.exit(result.pass ? 0 : 1);
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
    main().catch((error: unknown) => {
        console.error(`[bench:e2e] ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
    });
}
