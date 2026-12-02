// npm run bench:e2e -- --udid <phone> [--app tiktok|instagram|facebook] [--device iphone-xr|iphone-se3] [--ids a,b,c]
//     [--allow-unverified] [--backend wda|ble|coredevice] [--videos N] [--model-decisions]
//     [--update-baseline] [--drawings off|hidden|visible] [--boxes] [--agent-bench <file>]
//     [--seed N]
// npm run bench:e2e -- --rescore .bench-runs/<time>     (offline: scores a run folder again)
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
// The screens are the phone's own: --device, or else the phone's product type
// (an SE 2nd/3rd gen plays the iphone-se3 screens, anything else the XR's), and the
// farm session uses that device's coordinate profile whatever devices.json says,
// so its taps and swipes match the images.
//
// --backend picks the pass thresholds and the baseline entry. wda and ble drive
// the phone the way devices.json says (its hands); coredevice always
// drives it over CoreDevice HID (iOS 27+), with no
// WDA started, verified or contacted, whatever devices.json says.
//
// Exits 1 on any failed check or regression. --update-baseline saves this run
// as the baseline when it passed. A WDA phone needs wda:service running; never starts it.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';

import sharp from 'sharp';

import type { AppContext } from '../agent/session.js';
import type { PointerAction } from '../devices/humanize.js';
import type { Phone, PhoneBackend } from '../devices/phone.js';
import { BASELINE_FILE, baselineKey, compareWithBaseline, readBaseline, writeBaseline, type BaselineComparison } from './baseline.js';
import { checkCaptureLeaks, type CaptureSample, type LeakReport } from './capture-leak.js';
import type { OfflineReport } from './compare.js';
import { renderE2eReport, type AgentBenchSummary, type RunTags } from './e2e-report.js';
import { fingerprint, matchFingerprint, scenarioFingerprints, type ScreenPrint } from './fingerprint.js';
import { loadFingerReference, RECORDINGS_DIR } from './finger-reference.js';
import { parseReplayResults, type ReplayResults } from './replay-results.js';
import {
    buildScenario, FARM_BENCH_BUNDLE_ID, SCENARIO_FILE, launchReplayCommand, productTypeFromListing, pullNewestResults, pushScenario, runDevicectl,
    type CommandRunner, type DevicectlCommand, type ReplayDrawings, type Scenario,
} from './scenario.js';
import { profileForProductType } from '../devices/coordinates.js';
import {
    BENCH_APPS, BENCH_DEVICES, BENCH_SCREENS_DIR, benchDeviceForProfile, DEFAULT_BENCH_DEVICE, isBenchDevice, loadManifest,
    type BenchApp, type BenchDevice, type BenchScreen,
} from './screens.js';
import { DEFAULT_FEED_SEED } from './feed-order.js';
import { matchFarmTouches, touchShape } from './touch-match.js';
import { BACKENDS, buildScorecard, farmDecision, type Backend, type CaptureTiming, type Check, type FarmRow, type Scorecard, type TouchTiming } from './scorecard.js';
import { canCommentOn, describeRunPlan, planScriptedRun, SCRIPTED_COMMENT, type FarmActions, type ScriptedRunPlan } from './action-plan.js';
import { ScriptedDecider } from './scripted-decider.js';

export const BENCH_RUNS_DIR = path.resolve('.bench-runs');
export const PATCHES_DIR = path.resolve('Patches');
/** Videos carried out by default: test runs stay tiny. */
export const DEFAULT_VIDEOS = 10;
/** Run subfolder for the captures the screenshot-hiding check found a drawing in. */
const LEAKS_DIR = 'leaks';
/** Wait after launching Farm Bench before the farm connects (the app loads the scenario). */
const LAUNCH_WAIT_MS = 3000;
/** Wait after the session before pulling (the app rewrites its results every half second). */
const FLUSH_WAIT_MS = 1500;
/** Captures kept for the screenshot-hiding check. */
const MAX_KEPT_CAPTURES = 300;

export interface E2eOptions {
    udid: string;
    app: BenchApp;
    /** Whose screens to play; default: the phone's own, from its product type (else iphone-xr). */
    device?: BenchDevice;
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
    /** The feed order's seed (default 1); not used with `ids`. */
    seed?: number;
    /** Re-score this existing run folder instead of running (offline). */
    rescore?: string;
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
    /** Creators the run follows (the scripted plan's follows; 0 = none). */
    follows: number;
    /** Carry out the scripted plan exactly (BenchSessionOptions.exactPlan): set for scripted decisions. */
    exactPlan: boolean;
    /** Times every capture and touch (and keeps the captures). */
    wrapContext(context: AppContext): AppContext;
    /** Drive the phone over this backend instead of its devices.json one (see sessionControlBackend). */
    controlBackend?: PhoneBackend;
    /** The coordinate profile of the scenario's screens (BENCH_DEVICES), used instead of the phone's own. */
    coordinateProfile?: string;
    log(line: string): void;
}

/**
 * The control backend the farm session is forced onto for a bench backend:
 * coredevice always drives over CoreDevice (no WDA). wda and ble return
 * undefined: the phone is driven as devices.json says, as before.
 */
export function sessionControlBackend(backend: Backend): PhoneBackend | undefined {
    return backend === 'coredevice' ? 'coredevice' : undefined;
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
    /** The clock the captures and touches are timed with (default Date.now). */
    clock?(): number;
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
        phone: this.wrapTyping(context.phone),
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
                const endedAt = this.clock();
                const first = firstPoint(actions);
                const shape = touchShape(actions);
                this.touches.push({ startedAt, endedAt, ...(first ? { first } : {}), ...(shape.points.length ? shape : {}) });
            },
        },
    });

    /**
     * The comment flow types through the typing skill (context.phone.typeText), not
     * context.touch: its tap on the text box (which opens the keyboard) reaches the
     * replay screen, so it is timed as one tap at the box over the whole typing request.
     * The key taps land on the iOS keyboard, which Farm Bench never sees.
     */
    private wrapTyping(phone: Phone): Phone {
        if (!phone) return phone;
        const typeText: Phone['typeText'] = async (text, options = {}) => {
            const startedAt = this.clock();
            try {
                return await phone.typeText(text, options);
            } finally {
                const field = options.field;
                this.touches.push({ startedAt, endedAt: this.clock(), typing: true, ...(field ? { first: field, points: [field], travelPt: 0 } : {}) });
            }
        };
        // A Phone is a plain object (open-phone.ts): a copy with the one method replaced.
        return { ...phone, typeText };
    }
}

// ---------------------------------------------------------------------------
// Tags

/** The bench device for a phone: `--device`, else its product type's (an SE 2nd/3rd gen → iphone-se3), else iphone-xr. */
export function pickBenchDevice(flag: BenchDevice | undefined, productType: string | undefined): BenchDevice {
    return flag ?? benchDeviceForProfile(profileForProductType(productType)) ?? DEFAULT_BENCH_DEVICE;
}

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

/** The farm's video rows, each matched to the scenario screen its frame shows (on a tie, one in `swiped`: the swipe order). */
export async function readFarmRows(logDirectory: string, prints: readonly ScreenPrint[], swiped?: ReadonlySet<string>): Promise<FarmRow[]> {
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
            if (image) screenId = matchFingerprint(await fingerprint(image), prints, undefined, swiped)?.id;
        }
        const commented = row.commented && typeof row.commented === 'object' ? row.commented as { text?: unknown } : undefined;
        const done = farmActions(row);
        rows.push({
            video: typeof row.video === 'number' ? row.video : rows.length + 1,
            ...(screenId ? { screenId } : {}),
            decision: farmDecision(row),
            ...(typeof commented?.text === 'string' ? { comment: commented.text } : {}),
            ...(typeof frame.grabMs === 'number' ? { grabMs: frame.grabMs } : {}),
            ...(Object.keys(done).length ? { done } : {}),
        });
    }
    return rows;
}

/** What a decisions.jsonl row says the farm did: liked, saved, followed, commented. */
export function farmActions(row: Record<string, unknown>): FarmActions {
    const object = (value: unknown) => (value && typeof value === 'object' ? value as Record<string, unknown> : undefined);
    const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
    const bool = (value: unknown) => (typeof value === 'boolean' ? value : undefined);
    const done: FarmActions = {};
    if (row.liked === true) done.liked = true;
    if (row.saved === true) done.saved = true;
    const followed = object(row.followed);
    if (followed) {
        const how = text(followed.how), verified = bool(followed.verified), error = text(followed.error);
        done.followed = { ...(how ? { how } : {}), ...(verified !== undefined ? { verified } : {}), ...(error ? { error } : {}) };
    }
    const commented = object(row.commented);
    if (commented) {
        const said = text(commented.text), verified = bool(commented.verified), error = text(commented.error);
        done.commented = { ...(said !== undefined ? { text: said } : {}), ...(verified !== undefined ? { verified } : {}), ...(error ? { error } : {}) };
    }
    return done;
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

/** What the bench timed on the Mac during a run, saved as timings.json so a run can be re-scored. */
export interface RunTimings {
    captures: CaptureTiming[];
    touches: TouchTiming[];
}

export const TIMINGS_FILE = 'timings.json';
/** The scripted run's plan (src/bench/action-plan.ts), kept so --rescore shows planned / done. */
export const PLAN_FILE = 'plan.json';

/** The swipe order as one line per screen, with its kind and label. */
export function describeOrder(scenario: Pick<Scenario, 'order' | 'screens'>): string[] {
    return scenario.order.map((id, index) => {
        const screen = scenario.screens.find((entry) => entry.id === id);
        return `${index + 1}. ${id} (${screen?.screen ?? '?'}${screen?.decision ? `, ${screen.decision}` : ''})`;
    });
}

interface FinishInput {
    runDir: string;
    /** File names to write (report and scorecard). */
    files: { report: string; scorecard: string };
    app: BenchApp;
    backend: Backend;
    scenario: Scenario;
    folder: string;
    results: ReplayResults;
    rows: FarmRow[];
    agent: AgentRunOutcome;
    timings: RunTimings;
    leak: LeakReport;
    offline?: OfflineReport;
    offlineCheck: Check;
    offlinePassRate?: number;
    tags: RunTags;
    agentBench?: AgentBenchSummary;
    baselineFile: string;
    recordingsDir?: string;
    /** The scripted run's plan (absent with model decisions). */
    plan?: ScriptedRunPlan;
    /** Changes the scorecard before it is judged (the re-score carries over what it can't measure again). */
    adjust?(scorecard: Scorecard): void;
}

/** Scores a run, compares it with the baseline and writes the report and scorecard.json. */
async function finishRun(input: FinishInput): Promise<{ pass: boolean; failures: string[]; scorecard: Scorecard; comparison: BaselineComparison; reportFile: string }> {
    const { results, scenario, agent } = input;
    const scorecard = buildScorecard({
        backend: input.backend, results, rows: input.rows,
        labels: new Map(scenario.screens.map((screen) => [screen.id, screen.decision])),
        reference: await loadFingerReference(input.recordingsDir ?? RECORDINGS_DIR),
        captures: input.timings.captures, touches: input.timings.touches, leak: input.leak, extraChecks: [input.offlineCheck],
        ...(input.plan ? { plan: input.plan } : {}),
    });
    if (input.offlinePassRate !== undefined) scorecard.metrics.offlinePassRate = input.offlinePassRate;
    input.adjust?.(scorecard);
    scorecard.pass = !scorecard.checks.some((check) => check.status === 'fail');

    const baseline = await readBaseline(input.baselineFile);
    const checkStatuses = Object.fromEntries(scorecard.checks.map((check) => [check.id, check.status]));
    const comparison = compareWithBaseline(baseline.entries[baselineKey(input.app, input.backend)], { metrics: scorecard.metrics, checks: checkStatuses });
    const failures = [
        ...(agent.error ? [`Farm session error: ${agent.error}`] : []),
        ...scorecard.checks.filter((check) => check.status === 'fail').map((check) => `${check.label}: ${check.value} (passes when ${check.expected})`),
        ...comparison.regressions.map((regression) => `Regression: ${regression.detail}`),
    ];
    const pass = failures.length === 0;
    const agentSummary = agent.summary;
    const html = renderE2eReport({
        tags: input.tags, results, scenario, scorecard, leak: input.leak, comparison, failures,
        ...(input.offline ? { offline: input.offline } : {}),
        images: await reportImages(input.folder, scenario, results.visits.map((visit) => visit.screenId)),
        ...(input.agentBench ? { agentBench: input.agentBench } : {}),
        agent: { directory: agent.logDirectory, ...(agentSummary ? { summary: agentSummary } : {}), ...(agent.error ? { error: agent.error } : {}) },
    });
    const reportFile = path.join(input.runDir, input.files.report);
    await writeFile(reportFile, html);
    await writeFile(path.join(input.runDir, input.files.scorecard), `${JSON.stringify({
        tags: input.tags, pass, failures, scorecard, comparison,
        leak: { ...input.leak, regions: input.leak.regions },
        offline: input.offline
            ? { verifiedFailures: input.offline.verifiedFailures, summary: input.offline.summary }
            : { carriedOver: input.offlineCheck },
    }, null, 2)}\n`);
    return { pass, failures, scorecard, comparison, reportFile };
}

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

    // 1. The phone (model, iOS, whose screens to play), then the scenario: a feed-like order
    //    unless the screens were named (--ids keeps their order).
    let productType: string | undefined;
    const details = await deps.devicectl(deviceDetailsCommand(options.udid))
        .then(({ stdout }) => {
            const listing: unknown = JSON.parse(stdout);
            productType = productTypeFromListing(listing);
            return deviceDetailsFromListing(listing);
        })
        .catch((error: unknown) => {
            log(`phone details not read: ${error instanceof Error ? error.message : String(error)}`);
            return {};
        });
    const device = pickBenchDevice(options.device, productType);
    const { coordinateProfile } = BENCH_DEVICES[device];
    log(`screens of the ${BENCH_DEVICES[device].label} (${device}${options.device ? ', from --device' : productType ? `, from ${productType}` : ', default'}); the farm uses the ${coordinateProfile} coordinate profile`);
    const built = await buildScenario({
        device, apps: [options.app], ids: options.ids, allowUnverified: options.allowUnverified, name: `e2e-${runName}`, now: started,
        ...(options.ids?.length ? {} : { order: 'feed' as const, seed: options.seed ?? DEFAULT_FEED_SEED }),
    }, path.join(runDir, 'scenario'), screensDir);
    const { scenario, folder } = built;
    log(`scenario ${scenario.name}: ${scenario.screens.length} screens${scenario.verifiedOnly ? '' : ' (includes unconfirmed screens: a dry run)'}`);
    if (built.skipped.length) log(`left out:\n  - ${built.skipped.join('\n  - ')}`);
    if (built.added.length) log(`links added:\n  - ${built.added.join('\n  - ')}`);
    // The last screen is the end of the feed: carrying it out would swipe past it into nothing
    // (and the session would swipe again, thinking the feed didn't move), so it is only shown.
    const runVideos = Math.max(1, Math.min(videos, scenario.order.length - 1));
    if (runVideos < videos) log(`only ${scenario.order.length} screens: running ${runVideos} videos (the last one ends the feed)`);
    log(`swipe order (${options.ids?.length ? 'as given by --ids' : `feed order, seed ${options.seed ?? DEFAULT_FEED_SEED}`}; the farm carries out the first ${runVideos}):\n  ${describeOrder(scenario).join('\n  ')}`);
    const prints = await scenarioFingerprints(folder, scenario);

    // 2. Push and launch.
    log('pushing the scenario to Farm Bench');
    await pushScenario(options.udid, folder, deps.devicectl, bundleId);
    log(`launching Farm Bench in replay mode (drawings ${drawings})`);
    await deps.devicectl(launchReplayCommand(options.udid, { drawings, boxes: options.boxes ?? false }, bundleId));
    await deps.sleep(LAUNCH_WAIT_MS);

    // 3. The farm's own session.
    const recorder = new BenchRecorder(deps.clock ?? Date.now);
    let decisions: AgentRunParams['decisions'];
    let plan: ScriptedRunPlan | undefined;
    let comments: boolean;
    let follows = 0;
    if (options.modelDecisions) {
        const apiKey = deps.env.OPENROUTER_API_KEY;
        if (!apiKey) throw new Error('--model-decisions needs OPENROUTER_API_KEY in .env');
        decisions = { kind: 'model', apiKey };
        comments = scenario.screens.some((screen) => canCommentOn(screen, scenario));
    } else {
        // Each kind of action once, where the screens allow it (src/bench/action-plan.ts).
        plan = planScriptedRun(scenario, { app: options.app, videos: runVideos, comment: SCRIPTED_COMMENT });
        decisions = { kind: 'scripted', decider: new ScriptedDecider(scenario, prints, plan) };
        comments = plan.actions.some((entry) => entry.action === 'comment' && entry.screenId);
        follows = plan.actions.filter((entry) => entry.action.startsWith('follow-') && entry.screenId).length;
        await writeFile(path.join(runDir, PLAN_FILE), `${JSON.stringify(plan, null, 2)}\n`);
        log(`plan (scripted, the same for the same screens, --seed and --videos):\n  ${describeRunPlan(plan).join('\n  ')}`);
    }
    const agentDir = path.join(runDir, 'agent');
    const controlBackend = sessionControlBackend(backend);
    log(`running the farm session: ${runVideos} videos, ${decisions.kind} decisions${controlBackend ? `, driven over ${controlBackend === 'coredevice' ? 'CoreDevice (no WDA)' : controlBackend}` : ''}`);
    let agent: AgentRunOutcome;
    try {
        agent = await deps.runAgent({
            app: options.app, udid: options.udid, bundleId, videos: runVideos, logDirectory: agentDir, decisions, comments,
            follows, exactPlan: plan !== undefined,
            wrapContext: recorder.wrap, ...(controlBackend ? { controlBackend } : {}), coordinateProfile, log: (line) => log(`[farm] ${line}`),
        });
    } catch (error) {
        agent = { logDirectory: agentDir, error: error instanceof Error ? error.message : String(error) };
    }
    if (agent.error) log(`the farm session stopped with an error: ${agent.error}`);
    const timings: RunTimings = { captures: recorder.captureTimings, touches: recorder.touches };
    await writeFile(path.join(runDir, TIMINGS_FILE), `${JSON.stringify(timings, null, 2)}\n`);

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
    // The dots are looked for while they are on screen, by the phone's clock: the matcher knows how far it is from the Mac's.
    const clockOffsetMs = matchFarmTouches(results, recorder.touches).offsetMs;
    const leak = await checkCaptureLeaks({
        results, captures: recorder.captures, scenario, scenarioFolder: folder, prints, ...(clockOffsetMs !== undefined ? { clockOffsetMs } : {}),
    });
    // The captures that showed a drawing, kept so a "no" can be looked at.
    const leakedCaptures = [...new Set(leak.regions.filter((region) => region.leaked).map((region) => region.capture))];
    if (leakedCaptures.length) await mkdir(path.join(runDir, LEAKS_DIR), { recursive: true });
    for (const index of leakedCaptures) await writeFile(path.join(runDir, LEAKS_DIR, `capture-${index}.png`), recorder.captures[index]!.image);
    log(`drawings hidden from captures: ${leak.drawings === 'off' ? 'not checked (drawings off)' : leak.verdict === 'unchecked' ? 'not checked' : leak.verdict === 'hidden' ? 'yes' : 'no'}`);
    const rows = await readFarmRows(agent.logDirectory, prints, new Set(scenario.order));
    const manifest = await loadManifest(screensDir);
    log('running the offline suite');
    const offline = await deps.runOffline(manifest.screens.filter((entry) => entry.app === options.app), screensDir);
    const verifiedOffline = offline.results.filter((result) => result.verified);
    const offlineCheck: Check = {
        id: 'offline-suite', section: 'offline', label: 'Offline suite (verified screens)',
        value: `${verifiedOffline.length - offline.verifiedFailures}/${verifiedOffline.length} pass`, expected: 'all pass',
        status: verifiedOffline.length ? (offline.verifiedFailures ? 'fail' : 'pass') : 'n/a',
    };
    const sha = await deps.gitSha();
    let agentBench: AgentBenchSummary | undefined;
    if (options.agentBench) {
        const text = await readFile(options.agentBench, 'utf8');
        agentBench = { file: options.agentBench, text, lines: agentBenchLines(text) };
    }
    const tags: RunTags = {
        startedAt: started.toISOString(), run: runName, sha,
        wdaPatchHash: backend === 'coredevice' ? 'not used (coredevice)' : await deps.wdaPatchHash(), udid: options.udid,
        backend, app: options.app, decisions: decisions.kind, videos: runVideos, ...details, screens: device, coordinateProfile,
    };
    const baselineFile = options.baselineFile ?? BASELINE_FILE;
    const { pass, failures, scorecard, comparison, reportFile } = await finishRun({
        runDir, files: { report: 'report.html', scorecard: 'scorecard.json' }, app: options.app, backend, scenario, folder, results, rows, agent,
        timings, leak, offline, offlineCheck, tags, baselineFile, ...(agentBench ? { agentBench } : {}), ...(plan ? { plan } : {}),
        ...(options.recordingsDir ? { recordingsDir: options.recordingsDir } : {}),
        ...(verifiedOffline.length ? { offlinePassRate: (verifiedOffline.length - offline.verifiedFailures) / verifiedOffline.length } : {}),
    });
    if (scorecard.touchMatch.notFromFarm.length) {
        log(`${scorecard.touchMatch.notFromFarm.length} touch(es) not from the farm (not scored): #${scorecard.touchMatch.notFromFarm.map((entry) => entry.gesture).join(', #')}`);
    }

    // 6. Baseline.
    let baselineUpdated = false;
    if (options.updateBaseline) {
        if (!pass) log('baseline not updated: the run failed');
        else if (!scenario.verifiedOnly) log('baseline not updated: the scenario includes unconfirmed screens (a dry run)');
        else {
            await writeBaseline({
                savedAt: deps.now().toISOString(), run: runName, sha, app: options.app, backend,
                metrics: scorecard.metrics, checks: Object.fromEntries(scorecard.checks.map((check) => [check.id, check.status])),
            }, baselineFile);
            baselineUpdated = true;
            log(`baseline updated for ${baselineKey(options.app, backend)}`);
        }
    }
    return { runDir, reportFile, pass, failures, scorecard, comparison, leak, baselineUpdated };
}

// ---------------------------------------------------------------------------
// Re-scoring a run folder (offline: no phone, no WDA)

/**
 * Touch timings rebuilt from an older run's scorecard.json (before timings.json
 * was saved): each paired touch's start and end come back exactly from its
 * latency entry; where it went down is the gesture's start.
 */
export function touchesFromLatencies(results: ReplayResults, latencies: ReadonlyArray<{ gesture: number; overheadMs: number; startLagMs?: number }>): TouchTiming[] {
    const started = Date.parse(results.startedAt);
    const touches: TouchTiming[] = [];
    for (const latency of latencies) {
        const gesture = results.gestures.find((entry) => entry.index === latency.gesture);
        if (!gesture || latency.startLagMs === undefined || !Number.isFinite(started)) continue;
        const startedAt = started + gesture.startedAtMs - latency.startLagMs;
        touches.push({ startedAt, endedAt: startedAt + gesture.durationMs + latency.overheadMs, first: gesture.start });
    }
    return touches;
}

export interface RescoreResult {
    reportFile: string;
    scorecardFile: string;
    pass: boolean;
    failures: string[];
    scorecard: Scorecard;
    /** Where the touch timings came from. */
    timingsFrom: 'timings.json' | 'scorecard.json latencies';
}

/**
 * Scores an existing run folder again with today's scoring: the replay results,
 * the farm's run folder and the scenario are read back; the touch timings from
 * timings.json (or rebuilt from the old scorecard's latencies). What can't be
 * measured again (the screenshot-hiding check, the offline suite, capture
 * latency without timings.json) is carried over from the old scorecard.
 * Writes report-rescored.html and scorecard-rescored.json; the baseline is
 * compared with, never updated.
 */
export async function rescoreRun(runDir: string, options: { baselineFile?: string; recordingsDir?: string; log?(line: string): void } = {}): Promise<RescoreResult> {
    const log = options.log ?? (() => undefined);
    const old = JSON.parse(await readFile(path.join(runDir, 'scorecard.json'), 'utf8')) as {
        tags: RunTags; scorecard: Scorecard; leak: LeakReport;
    };
    const resultsDir = path.join(runDir, 'results');
    const resultFiles = (await readdir(resultsDir)).filter((name) => /^results-.*\.json$/.test(name)).sort();
    if (!resultFiles.length) throw new Error(`No results-*.json in ${resultsDir}`);
    const results = parseReplayResults(JSON.parse(await readFile(path.join(resultsDir, resultFiles.at(-1)!), 'utf8')));
    const scenarioRoot = path.join(runDir, 'scenario');
    const scenarioNames = await readdir(scenarioRoot);
    const scenarioName = scenarioNames.includes(results.scenario.name) ? results.scenario.name : scenarioNames[0];
    if (!scenarioName) throw new Error(`No scenario in ${scenarioRoot}`);
    const folder = path.join(scenarioRoot, scenarioName);
    const scenario = JSON.parse(await readFile(path.join(folder, SCENARIO_FILE), 'utf8')) as Scenario;
    const prints = await scenarioFingerprints(folder, scenario);
    const agentDir = path.join(runDir, 'agent');
    const rows = await readFarmRows(agentDir, prints, new Set(scenario.order));
    const summary = await readFile(path.join(agentDir, 'summary.json'), 'utf8').then((text) => JSON.parse(text) as Record<string, unknown>).catch(() => undefined);
    const plan = await readFile(path.join(runDir, PLAN_FILE), 'utf8').then((text) => JSON.parse(text) as ScriptedRunPlan).catch(() => undefined);

    let timings: RunTimings;
    let timingsFrom: RescoreResult['timingsFrom'];
    const saved = await readFile(path.join(runDir, TIMINGS_FILE), 'utf8').catch(() => undefined);
    if (saved) {
        timings = JSON.parse(saved) as RunTimings;
        timingsFrom = 'timings.json';
    } else {
        timings = { captures: [], touches: touchesFromLatencies(results, old.scorecard.latencies ?? []) };
        timingsFrom = 'scorecard.json latencies';
    }
    log(`re-scoring ${runDir}: ${results.gestures.length} gestures, ${timings.touches.length} farm touches (from ${timingsFrom})`);
    const carried = (id: string) => old.scorecard.checks.find((check) => check.id === id);
    const offlineCheck: Check = carried('offline-suite') ?? {
        id: 'offline-suite', section: 'offline', label: 'Offline suite (verified screens)', value: 'not run', expected: 'all pass', status: 'n/a',
    };
    const offlinePassRate = old.scorecard.metrics?.offlinePassRate;
    const out = await finishRun({
        runDir, files: { report: 'report-rescored.html', scorecard: 'scorecard-rescored.json' },
        app: old.tags.app as BenchApp, backend: old.tags.backend as Backend, scenario, folder, results, rows,
        agent: { logDirectory: agentDir, ...(summary ? { summary } : {}) },
        timings, leak: old.leak, offlineCheck, tags: old.tags, ...(plan ? { plan } : {}),
        baselineFile: options.baselineFile ?? BASELINE_FILE,
        ...(options.recordingsDir ? { recordingsDir: options.recordingsDir } : {}),
        ...(offlinePassRate !== undefined ? { offlinePassRate } : {}),
        adjust: (scorecard) => {
            const capture = carried('capture-latency');
            if (timings.captures.length || !capture) return;
            const index = scorecard.checks.findIndex((check) => check.id === 'capture-latency');
            if (index >= 0) scorecard.checks[index] = { ...capture, note: 'from the original run (its capture timings were not saved)' };
            const p90 = old.scorecard.metrics?.captureP90Ms;
            if (p90 !== undefined) scorecard.metrics.captureP90Ms = p90;
        },
    });
    return {
        reportFile: out.reportFile, scorecardFile: path.join(runDir, 'scorecard-rescored.json'),
        pass: out.pass, failures: out.failures, scorecard: out.scorecard, timingsFrom,
    };
}

// ---------------------------------------------------------------------------
// CLI

export function parseE2eArgs(argv: string[], env: Record<string, string | undefined> = process.env): E2eOptions {
    const { values } = parseArgs({
        args: argv,
        options: {
            udid: { type: 'string' },
            app: { type: 'string', default: 'tiktok' },
            device: { type: 'string' },
            ids: { type: 'string' },
            'allow-unverified': { type: 'boolean', default: false },
            backend: { type: 'string', default: 'wda' },
            videos: { type: 'string', default: String(DEFAULT_VIDEOS) },
            'model-decisions': { type: 'boolean', default: false },
            'update-baseline': { type: 'boolean', default: false },
            drawings: { type: 'string', default: 'hidden' },
            boxes: { type: 'boolean', default: false },
            'agent-bench': { type: 'string' },
            seed: { type: 'string' },
            rescore: { type: 'string' },
        },
    });
    const udid = values.udid ?? env.IOS_UDID;
    if (values.rescore) return { udid: udid ?? '', app: values.app as BenchApp, rescore: values.rescore };
    if (!udid) throw new Error('Pass --udid <the phone\'s UDID> (it is in devices.json)');
    if (values.device !== undefined && !isBenchDevice(values.device)) throw new Error(`--device must be one of ${Object.keys(BENCH_DEVICES).join(', ')}`);
    if (!(BENCH_APPS as readonly string[]).includes(values.app)) throw new Error(`--app must be one of ${BENCH_APPS.join(', ')}`);
    if (!(BACKENDS as readonly string[]).includes(values.backend)) throw new Error(`--backend must be one of ${BACKENDS.join(', ')}`);
    if (!['off', 'hidden', 'visible'].includes(values.drawings)) throw new Error('--drawings must be off, hidden or visible');
    const videos = Number.parseInt(values.videos, 10);
    if (!Number.isInteger(videos) || videos < 1 || videos > 50) throw new Error('--videos must be 1-50');
    const ids = values.ids?.split(',').map((id) => id.trim()).filter(Boolean);
    const seed = values.seed === undefined ? undefined : Number.parseInt(values.seed, 10);
    if (seed !== undefined && !Number.isInteger(seed)) throw new Error('--seed must be a whole number');
    return {
        udid,
        app: values.app as BenchApp,
        ...(values.device ? { device: values.device as BenchDevice } : {}),
        ...(ids?.length ? { ids } : {}),
        allowUnverified: values['allow-unverified'],
        backend: values.backend as Backend,
        videos,
        modelDecisions: values['model-decisions'],
        updateBaseline: values['update-baseline'],
        drawings: values.drawings as ReplayDrawings,
        boxes: values.boxes,
        ...(values['agent-bench'] ? { agentBench: values['agent-bench'] } : {}),
        ...(seed !== undefined ? { seed } : {}),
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
    if (options.rescore) {
        const rescored = await rescoreRun(path.resolve(options.rescore), { log: (line) => console.log(`[bench:e2e] ${line}`) });
        console.log(`[bench:e2e] re-scored: ${rescored.pass ? 'PASS' : 'FAIL'} · report: ${rescored.reportFile}`);
        for (const line of rescored.failures) console.log(`[bench:e2e]   - ${line}`);
        const foreign = rescored.scorecard.touchMatch.notFromFarm;
        for (const entry of foreign) {
            console.log(`[bench:e2e]   not from the farm: #${entry.gesture} ${entry.kind} at ${(entry.atMs / 1000).toFixed(1)} s, (${Math.round(entry.start.x)}, ${Math.round(entry.start.y)}), contact ${entry.radius?.toFixed(2) ?? '–'}/${entry.radiusTolerance?.toFixed(2) ?? '–'}`);
        }
        process.exit(rescored.pass ? 0 : 1);
    }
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
