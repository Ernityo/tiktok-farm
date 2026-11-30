// Replay scenarios for the Farm Bench app (docs/bench-replay.md).
//
// A scenario is a folder the Mac pushes into the app's Documents: a
// `scenario.json` (the screens to show, their buttons, which screen comes
// after which action) and the screens' images. Replay mode shows the screens
// full screen at 1:1, records every touch, and writes `results-<time>.json`
// back into Documents (the `ReplayResults` type in ./replay-results.ts).
//
// This file builds the folder from the verified screens manifest and builds
// the `xcrun devicectl` commands that push it and pull the results back. The
// commands only run through `runDevicectl`, which step 5 (bench:e2e) calls.
//
// npm run bench:scenario -- [--app tiktok] [--device iphone-xr|iphone-se3] [--ids a,b,c]
//     [--allow-unverified] [--name <name>] [--start <id>] [--out <folder>] [--udid <udid>]
//
// A scenario holds one phone's screens (`--device`, default iphone-xr). With --udid and no
// --device, the phone's product type (devicectl) picks it: an SE 2nd/3rd gen gets iphone-se3.

import { execFile } from 'node:child_process';
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { DEFAULT_FEED_SEED, feedOrder, feedRole, type FeedOrder } from './feed-order.js';
import { profileForProductType } from '../devices/coordinates.js';
import {
    BENCH_APPS, BENCH_DEVICES, BENCH_SCREENS_DIR, benchDeviceForProfile, canReplay, DEFAULT_BENCH_DEVICE, fitsPhone, imagePath,
    isBenchDevice, loadManifest, type BenchApp, type BenchBox, type BenchDevice, type BenchManifest, type BenchScreen,
} from './screens.js';

export const SCENARIO_VERSION = 1;
export const SCENARIO_FILE = 'scenario.json';
/** Where scenarios go inside the app's data container (the app reads every folder in here). */
export const DEVICE_SCENARIOS_DIR = 'Documents/scenarios';
/** Where the app writes `results-<time>.json`. */
export const DEVICE_RESULTS_DIR = 'Documents';
export const DEFAULT_SCENARIOS_OUT = path.resolve('.bench-runs/scenarios');
/** The Farm Bench bundle ID. Override with FARM_BENCH_BUNDLE_ID when you had to change it to sign the app. */
export const FARM_BENCH_BUNDLE_ID = process.env.FARM_BENCH_BUNDLE_ID ?? 'com.example.farmbench';
/** Default time between the frames of a frame sequence. */
export const DEFAULT_FRAME_INTERVAL_MS = 1000;

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** A sequence of images shown one after the other on a timer (video progress). */
export interface ScenarioFrames {
    /** Images inside the scenario folder. The screen's own image is the first frame. */
    images: string[];
    intervalMs: number;
    /** Start again at the first frame after the last one; otherwise stay on the last. */
    loop: boolean;
}

export interface ScenarioScreen {
    id: string;
    app: BenchApp;
    /** The kind of screen (feed, ad, comment-sheet, ...). */
    screen: string;
    /** Image inside the scenario folder ("images/<id>.png"), the phone's size in pixels (828 × 1792 on the XR). */
    image: string;
    /** Buttons: box [x, y, width, height] in points, and on/off state when it has one. */
    controls: Record<string, { box: BenchBox; on?: boolean }>;
    /** After an action (a control name, swipeUp, swipeDown, doubleTap, back): the screen to show. Only links inside the scenario. */
    next: Record<string, string>;
    /** A one-time prompt: a tap anywhere (not on a linked button) goes to `next.back`, or else the next screen in `order`. */
    tapPast: boolean;
    /** A real text field is put over this box (the comment box), so the real keyboard opens. */
    textInput?: { box: BenchBox };
    frames?: ScenarioFrames;
    /** What the farm must decide on this screen (from the manifest's expect.decision), for the report. */
    decision?: string;
}

export interface Scenario {
    version: typeof SCENARIO_VERSION;
    name: string;
    /** ISO time; the app picks the newest scenario by this. */
    createdAt: string;
    /** The phone the screens were made on; Farm Bench lays the images out at this size (points). */
    device: { model: BenchDevice; width: number; height: number; scale: number };
    /** The screen shown when replay starts. */
    start: string;
    /** Screen ids in swipe order: swipe up goes to the next one, swipe down to the previous one (unless `next` says otherwise). */
    order: string[];
    screens: ScenarioScreen[];
    /** False when unverified screens were allowed in (a dry run, not a scored run). */
    verifiedOnly: boolean;
}

export interface ScenarioOptions {
    name?: string;
    /** Only screens made on this phone (default iphone-xr). */
    device?: BenchDevice;
    /** Only screens of these apps. */
    apps?: BenchApp[];
    /** Only these screens, in this order. */
    ids?: string[];
    /** Allow screens no one has confirmed yet (dry runs). Default false: verified only. */
    allowUnverified?: boolean;
    /** The first screen; default the first in order. */
    start?: string;
    /** Frame sequences: for a screen id, the ids of the screens whose images follow its own. */
    frames?: Record<string, { ids: string[]; intervalMs?: number; loop?: boolean }>;
    /**
     * The swipe order. manifest (default): the screens in manifest (or `ids`) order.
     * feed: like a real feed, seeded (src/bench/feed-order.ts); screens nothing links to
     * and that are never swiped to (profiles, comment sheets) are left out.
     */
    order?: 'manifest' | 'feed';
    /** The seed of the feed order (default 1). */
    seed?: number;
    now?: Date;
}

export interface ScenarioPlan {
    scenario: Scenario;
    /** Image to copy: source file (relative to the manifest folder) → path inside the scenario folder. */
    images: Array<{ from: string; to: string }>;
    /** Screens or links left out, and why. */
    skipped: string[];
    /** Links the scenario added (inheritFeedSwipes), in words. */
    added: string[];
}

const scenarioImage = (entry: BenchScreen) => `images/${entry.id}${path.extname(entry.image) || '.png'}`;

function stamp(now: Date): string {
    return now.toISOString().replace(/[:.]/g, '-').replace(/Z$/, '');
}

/**
 * A screen reached from a video by a button (its liked version) is the same
 * video in another state: in the real app, swiping on it goes to the next (or
 * previous) video of the feed. It isn't in the swipe order, so without a link
 * Farm Bench would leave it on screen ("end"): it gets the swipeUp / swipeDown
 * of the video it was reached from, unless it has its own. Profiles, comment
 * sheets and keyboards are left alone (their own links say how to leave them).
 * Changes `screens` in place; returns what was added.
 */
export function inheritFeedSwipes(screens: ScenarioScreen[], order: readonly string[]): Array<{ id: string; next: Record<string, string> }> {
    const byId = new Map(screens.map((screen) => [screen.id, screen]));
    const inOrder = new Set(order);
    const added = new Map<string, Record<string, string>>();
    const queue = order.map((id, index) => ({ id, up: order[index + 1], down: index > 0 ? order[index - 1] : undefined }));
    const seen = new Set(order);
    while (queue.length) {
        const { id, up, down } = queue.shift()!;
        for (const [action, target] of Object.entries(byId.get(id)?.next ?? {})) {
            const screen = byId.get(target);
            if (action === 'swipeUp' || action === 'swipeDown' || !screen || inOrder.has(target) || seen.has(target)) continue;
            if (feedRole({ id: screen.id, screen: screen.screen, ...(screen.decision ? { decision: screen.decision } : {}) }) === 'linked-only') continue;
            seen.add(target);
            const extra: Record<string, string> = {};
            if (up && !screen.next.swipeUp) extra.swipeUp = up;
            if (down && !screen.next.swipeDown) extra.swipeDown = down;
            if (Object.keys(extra).length) {
                Object.assign(screen.next, extra);
                added.set(target, extra);
            }
            queue.push({ id: target, up: screen.next.swipeUp, down: screen.next.swipeDown });
        }
    }
    return [...added].map(([id, next]) => ({ id, next }));
}

/** Picks the screens and writes the scenario description. Pure: nothing is read or written. Throws when nothing is left. */
export function planScenario(manifest: BenchManifest, options: ScenarioOptions = {}): ScenarioPlan {
    const now = options.now ?? new Date();
    const device = options.device ?? DEFAULT_BENCH_DEVICE;
    const skipped: string[] = [];
    const byId = new Map(manifest.screens.map((entry) => [entry.id, entry]));
    const usable = (entry: BenchScreen): string | undefined => {
        if (entry.offlineOnly) {
            return fitsPhone(entry.device, entry.size)
                ? 'computer test only (offlineOnly, ticked on the Screens page)'
                : 'not the phone\'s own size (offlineOnly)';
        }
        if (!options.allowUnverified && !canReplay(entry)) return 'not confirmed yet (use --allow-unverified for a dry run)';
        if (entry.device !== device) return `made on ${entry.device}, not ${device}`;
        return undefined;
    };

    let candidates: BenchScreen[];
    if (options.ids?.length) {
        candidates = [];
        for (const id of options.ids) {
            const entry = byId.get(id);
            if (!entry) throw new Error(`No screen ${id} in the manifest`);
            candidates.push(entry);
        }
    } else {
        candidates = manifest.screens;
    }
    if (options.apps?.length) candidates = candidates.filter((entry) => options.apps!.includes(entry.app));

    let chosen: BenchScreen[] = [];
    for (const entry of candidates) {
        const why = usable(entry);
        if (why) skipped.push(`${entry.id}: ${why}`);
        else chosen.push(entry);
    }
    if (!chosen.length) {
        throw new Error(`No screen can be replayed with these options.${skipped.length ? `\n- ${skipped.join('\n- ')}` : ''}`);
    }
    let feed: FeedOrder | undefined;
    if (options.order === 'feed') {
        feed = feedOrder(chosen.map((entry) => ({
            id: entry.id, screen: entry.screen, decision: entry.expect.decision, isAd: entry.expect.isAd, next: entry.next,
            ...(entry.expect.reelId ? { reelId: entry.expect.reelId } : {}),
        })), options.seed ?? DEFAULT_FEED_SEED);
        if (!feed.order.length) throw new Error('No screen to swipe to in a feed order (only profiles, comment sheets or linked screens)');
        for (const { id, why } of feed.dropped) skipped.push(`${id}: ${why}`);
        const kept = new Set([...feed.order, ...feed.linked]);
        chosen = chosen.filter((entry) => kept.has(entry.id));
    }

    const inScenario = new Set(chosen.map((entry) => entry.id));
    const images = new Map<string, string>();
    const addImage = (entry: BenchScreen) => {
        const to = scenarioImage(entry);
        images.set(to, entry.image);
        return to;
    };

    const screens = chosen.map((entry): ScenarioScreen => {
        const next: Record<string, string> = {};
        for (const [action, target] of Object.entries(entry.next ?? {})) {
            if (inScenario.has(target)) next[action] = target;
            else skipped.push(`${entry.id}: next.${action} → ${target} left out (that screen is not in the scenario)`);
        }
        const screen: ScenarioScreen = {
            id: entry.id,
            app: entry.app,
            screen: entry.screen,
            image: addImage(entry),
            controls: Object.fromEntries(Object.entries(entry.controls).map(([name, control]) => [
                name, control.on === undefined ? { box: control.box } : { box: control.box, on: control.on },
            ])),
            next,
            tapPast: entry.expect.decision === 'tap-past',
        };
        const textBox = entry.controls.textBox;
        if (textBox) screen.textInput = { box: textBox.box };
        if (entry.expect.decision) screen.decision = entry.expect.decision;
        const frames = options.frames?.[entry.id];
        if (frames?.ids.length) {
            const list = [screen.image];
            for (const id of frames.ids) {
                const frame = byId.get(id);
                if (!frame) throw new Error(`Frame ${id} for ${entry.id} is not in the manifest`);
                const why = usable(frame);
                if (why) throw new Error(`Frame ${id} for ${entry.id} can't be used: ${why}`);
                list.push(addImage(frame));
            }
            screen.frames = { images: list, intervalMs: frames.intervalMs ?? DEFAULT_FRAME_INTERVAL_MS, loop: frames.loop ?? false };
        }
        return screen;
    });

    const order = feed ? feed.order : screens.map((screen) => screen.id);
    const added = inheritFeedSwipes(screens, order)
        .map(({ id, next }) => `${id}: ${Object.entries(next).map(([action, target]) => `${action} → ${target}`).join(', ')} (swipes on like the video it is a state of)`);

    for (const [id] of Object.entries(options.frames ?? {})) {
        if (!inScenario.has(id)) throw new Error(`Frames are given for ${id}, which is not in the scenario`);
    }
    const start = options.start ?? (feed ? feed.order[0]! : screens[0]!.id);
    if (!inScenario.has(start)) throw new Error(`The start screen ${start} is not in the scenario`);

    const apps = [...new Set(chosen.map((entry) => entry.app))];
    const name = options.name ?? `${apps.length === 1 ? apps[0] : 'mixed'}-${stamp(now)}`;
    if (!NAME.test(name)) throw new Error(`Scenario name ${name}: use letters, digits, dots, dashes and underscores`);
    const spec = BENCH_DEVICES[device];

    return {
        scenario: {
            version: SCENARIO_VERSION,
            name,
            createdAt: now.toISOString(),
            device: { model: device, width: spec.width, height: spec.height, scale: spec.scale },
            start,
            order,
            screens,
            verifiedOnly: !options.allowUnverified,
        },
        images: [...images].map(([to, from]) => ({ from, to })),
        skipped,
        added,
    };
}

/** Writes the scenario folder `<outDir>/<name>/` (scenario.json + images/). Replaces an older folder of the same name. */
export async function writeScenario(plan: ScenarioPlan, outDir = DEFAULT_SCENARIOS_OUT, screensDir = BENCH_SCREENS_DIR): Promise<string> {
    const folder = path.join(outDir, plan.scenario.name);
    await rm(folder, { recursive: true, force: true });
    await mkdir(path.join(folder, 'images'), { recursive: true });
    for (const { from, to } of plan.images) {
        const source = imagePath(screensDir, from);
        if (!source) throw new Error(`The image ${from} leaves the bench screens folder`);
        await copyFile(source, path.join(folder, to));
    }
    await writeFile(path.join(folder, SCENARIO_FILE), `${JSON.stringify(plan.scenario, null, 2)}\n`);
    return folder;
}

/** Loads the manifest, plans the scenario and writes its folder. */
export async function buildScenario(options: ScenarioOptions = {}, outDir = DEFAULT_SCENARIOS_OUT, screensDir = BENCH_SCREENS_DIR): Promise<{ folder: string } & ScenarioPlan> {
    const plan = planScenario(await loadManifest(screensDir), options);
    const folder = await writeScenario(plan, outDir, screensDir);
    return { folder, ...plan };
}

// ---------------------------------------------------------------------------
// devicectl commands. Built here, run only by runDevicectl (step 5).

export interface DevicectlCommand {
    command: 'xcrun';
    args: string[];
}

const container = (bundleId: string) => ['--domain-type', 'appDataContainer', '--domain-identifier', bundleId];

/** Copies a scenario folder into the app's Documents/scenarios/<name>, replacing what was there. */
export function pushScenarioCommand(udid: string, scenarioFolder: string, bundleId = FARM_BENCH_BUNDLE_ID): DevicectlCommand {
    const name = path.basename(path.resolve(scenarioFolder));
    return {
        command: 'xcrun',
        args: [
            'devicectl', 'device', 'copy', 'to', '--device', udid,
            '--source', path.resolve(scenarioFolder),
            '--destination', `${DEVICE_SCENARIOS_DIR}/${name}`,
            ...container(bundleId),
            '--remove-existing-content', 'true',
        ],
    };
}

/** Lists the files directly in the app's Documents as JSON on stdout (parse with resultFilesFromListing). */
export function listDocumentsCommand(udid: string, bundleId = FARM_BENCH_BUNDLE_ID): DevicectlCommand {
    return {
        command: 'xcrun',
        args: [
            'devicectl', 'device', 'info', 'files', '--device', udid,
            ...container(bundleId),
            '--subdirectory', DEVICE_RESULTS_DIR, '--no-recurse',
            '--json-output', '-',
        ],
    };
}

/** Copies one results file (a name from the listing) from the app's Documents to `destination` on the Mac. */
export function pullResultsCommand(udid: string, fileName: string, destination: string, bundleId = FARM_BENCH_BUNDLE_ID): DevicectlCommand {
    if (!isResultsFileName(fileName)) throw new Error(`Not a results file name: ${fileName}`);
    return {
        command: 'xcrun',
        args: [
            'devicectl', 'device', 'copy', 'from', '--device', udid,
            '--source', `${DEVICE_RESULTS_DIR}/${fileName}`,
            '--destination', path.resolve(destination),
            ...container(bundleId),
        ],
    };
}

export type ReplayDrawings = 'off' | 'hidden' | 'visible';

/**
 * Launches Farm Bench straight into replay mode with the newest scenario.
 * `drawings`: the live tap drawings (off, hidden from screenshots, visible).
 * `fingerSeconds`: a finger reference recording (npm run bench:finger) that ends by
 * itself that many seconds after the first touch; the app turns the drawings off for it.
 * The app reads these as launch arguments (UserDefaults). They follow `--`, or devicectl
 * reads `-replayAutostart` as its own short options ("Missing value for '-t <seconds>'").
 */
export function launchReplayCommand(
    udid: string,
    options: { drawings?: ReplayDrawings; boxes?: boolean; fingerSeconds?: number } = {},
    bundleId = FARM_BENCH_BUNDLE_ID,
): DevicectlCommand {
    const finger = options.fingerSeconds;
    if (finger !== undefined && (!Number.isInteger(finger) || finger < 1)) throw new Error(`fingerSeconds must be a whole number of seconds, got ${finger}`);
    return {
        command: 'xcrun',
        args: [
            'devicectl', 'device', 'process', 'launch', '--device', udid, '--terminate-existing', bundleId, '--',
            '-replayAutostart', 'YES',
            '-replayDrawings', options.drawings ?? 'off',
            '-replayBoxes', options.boxes ? 'YES' : 'NO',
            ...(finger !== undefined ? ['-replayFingerSeconds', String(finger)] : []),
        ],
    };
}

export const isResultsFileName = (name: string) => /^results-[A-Za-z0-9._-]+\.json$/.test(name);

/**
 * The results file names in a `devicectl device info files --json-output` listing,
 * oldest first (the names sort by time). The listing's exact shape isn't
 * documented, so this looks for any string field naming a results file.
 */
export function resultFilesFromListing(listing: unknown): string[] {
    const found = new Set<string>();
    const walk = (value: unknown): void => {
        if (typeof value === 'string') {
            const name = value.split('/').pop() ?? '';
            if (isResultsFileName(name)) found.add(name);
        } else if (Array.isArray(value)) {
            value.forEach(walk);
        } else if (value && typeof value === 'object') {
            Object.values(value).forEach(walk);
        }
    };
    walk(listing);
    return [...found].sort();
}

export type CommandRunner = (command: DevicectlCommand) => Promise<{ stdout: string }>;

/** Runs a devicectl command with execFile (no shell). */
export const runDevicectl: CommandRunner = (command) => new Promise((resolve, reject) => {
    execFile(command.command, command.args, { timeout: 120_000, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) reject(new Error(`${command.command} ${command.args.join(' ')} failed: ${stderr || error.message}`));
        else resolve({ stdout });
    });
});

/** Pushes a scenario folder to the phone. */
export async function pushScenario(udid: string, scenarioFolder: string, run: CommandRunner = runDevicectl, bundleId = FARM_BENCH_BUNDLE_ID): Promise<void> {
    await run(pushScenarioCommand(udid, scenarioFolder, bundleId));
}

/** Pulls the newest results file into `localDir`; undefined when the phone has none. */
export async function pullNewestResults(udid: string, localDir: string, run: CommandRunner = runDevicectl, bundleId = FARM_BENCH_BUNDLE_ID): Promise<string | undefined> {
    const { stdout } = await run(listDocumentsCommand(udid, bundleId));
    const names = resultFilesFromListing(JSON.parse(stdout));
    const newest = names.at(-1);
    if (!newest) return undefined;
    await mkdir(localDir, { recursive: true });
    const destination = path.join(path.resolve(localDir), newest);
    await run(pullResultsCommand(udid, newest, destination, bundleId));
    return destination;
}

/** The command as one line to paste in a terminal. */
export function formatCommand(command: DevicectlCommand): string {
    const quote = (arg: string) => (/^[A-Za-z0-9_./:=@-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`);
    return [command.command, ...command.args].map(quote).join(' ');
}

// ---------------------------------------------------------------------------

function option(name: string): string | undefined {
    const index = process.argv.indexOf(name);
    return index >= 0 ? process.argv[index + 1] : undefined;
}

/**
 * The bench device for a phone, from its product type in `devicectl device info details`
 * (e.g. iPhone14,6 → iphone-se3); undefined when it can't be read or has no bench screens.
 */
export async function benchDeviceForPhone(udid: string, run: CommandRunner = runDevicectl): Promise<BenchDevice | undefined> {
    try {
        const { stdout } = await run({ command: 'xcrun', args: ['devicectl', 'device', 'info', 'details', '--device', udid, '--json-output', '-'] });
        return benchDeviceForProfile(profileForProductType(productTypeFromListing(JSON.parse(stdout))));
    } catch {
        return undefined;
    }
}

/** The first `productType` string anywhere in a devicectl JSON listing. */
export function productTypeFromListing(listing: unknown): string | undefined {
    if (Array.isArray(listing)) {
        for (const entry of listing) {
            const found = productTypeFromListing(entry);
            if (found) return found;
        }
    } else if (listing && typeof listing === 'object') {
        for (const [key, value] of Object.entries(listing)) {
            if (key === 'productType' && typeof value === 'string') return value;
            const found = productTypeFromListing(value);
            if (found) return found;
        }
    }
    return undefined;
}

/** `--device` checked, or the phone's own (with --udid), or the default. */
export async function resolveScenarioDevice(flag: string | undefined, udid: string | undefined, run: CommandRunner = runDevicectl): Promise<BenchDevice> {
    if (flag !== undefined) {
        if (!isBenchDevice(flag)) throw new Error(`--device must be one of ${Object.keys(BENCH_DEVICES).join(', ')}`);
        return flag;
    }
    return (udid ? await benchDeviceForPhone(udid, run) : undefined) ?? DEFAULT_BENCH_DEVICE;
}

async function main(): Promise<void> {
    const app = option('--app');
    if (app && !(BENCH_APPS as readonly string[]).includes(app)) throw new Error(`--app must be one of ${BENCH_APPS.join(', ')}`);
    const ids = option('--ids')?.split(',').map((id) => id.trim()).filter(Boolean);
    const device = await resolveScenarioDevice(option('--device'), option('--udid'));
    const result = await buildScenario({
        device,
        apps: app ? [app as BenchApp] : undefined,
        ids,
        allowUnverified: process.argv.includes('--allow-unverified'),
        name: option('--name'),
        start: option('--start'),
    }, option('--out') ? path.resolve(option('--out')!) : DEFAULT_SCENARIOS_OUT);
    console.log(`Scenario ${result.scenario.name} for the ${BENCH_DEVICES[device].label}: ${result.scenario.screens.length} screens, starts on ${result.scenario.start}`);
    console.log(`Written to ${result.folder}`);
    if (!result.scenario.verifiedOnly) console.log('Includes unconfirmed screens: a dry run only.');
    if (result.skipped.length) console.log(`Left out:\n- ${result.skipped.join('\n- ')}`);
    if (result.added.length) console.log(`Links added:\n- ${result.added.join('\n- ')}`);
    const udid = option('--udid');
    if (udid) {
        console.log('\nTo push it to the phone (not run here):');
        console.log(formatCommand(pushScenarioCommand(udid, result.folder)));
    }
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
    main().catch((error: unknown) => {
        console.error(error instanceof Error ? error.message : error);
        process.exit(1);
    });
}
