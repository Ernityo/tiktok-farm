// npm run bench:finger -- --udid <xr> [--app tiktok] [--seconds 60] [--seed N]
//
// Records a real finger reference on Farm Bench (docs/bench-replay.md
// "Recording your finger"): the person scrolls the bench screens by hand, like
// the real app, and the scorecard compares the farm's touches with that.
//
// 1. builds a feed-order scenario from every confirmed, phone-size screen of the app;
// 2. pushes it into Farm Bench and launches replay with -replayFingerSeconds N
//    (drawings off, a small countdown at the top, the run ends by itself N
//    seconds after the first touch);
// 3. prints what to do on the phone, step by step;
// 4. waits for the results file to say `finished`, pulls it and saves it as
//    bench-app/recordings/finger-<app>-<udid>-<time>.json, the results file as is.
//
// From then on the scorecard uses the finger-*.json recordings instead of the
// swipe trainer (src/bench/finger-reference.ts).

import { copyFile, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { DEFAULT_FEED_SEED } from './feed-order.js';
import { RECORDINGS_DIR, replayFingerGestures } from './finger-reference.js';
import { parseReplayResults, type ReplayResults } from './replay-results.js';
import {
    buildScenario, FARM_BENCH_BUNDLE_ID, launchReplayCommand, pullNewestResults, pushScenario, runDevicectl, type CommandRunner,
} from './scenario.js';
import { BENCH_APPS, BENCH_SCREENS_DIR, type BenchApp } from './screens.js';

export const DEFAULT_FINGER_SECONDS = 60;
export const FINGER_RUNS_DIR = path.resolve('.bench-runs/finger');
/** How often the phone's results file is checked while the person scrolls. */
export const POLL_INTERVAL_MS = 5000;
/** How long to wait for the person to start, on top of the recording itself. */
export const START_GRACE_MS = 10 * 60_000;

export interface FingerOptions {
    udid: string;
    app: BenchApp;
    seconds: number;
    seed?: number;
    bundleId?: string;
    screensDir?: string;
    /** Where the scenario and the pulled results go (default .bench-runs/finger/<time>). */
    outRoot?: string;
    /** Where the recording is saved (default bench-app/recordings). */
    recordingsDir?: string;
}

export interface FingerDeps {
    devicectl: CommandRunner;
    sleep(ms: number): Promise<void>;
    now(): Date;
    log(line: string): void;
}

export interface FingerResult {
    file: string;
    results: ReplayResults;
    taps: number;
    swipes: number;
}

/** yyyyMMdd-HHmmss in local time, like the app's own file names. */
export function localStamp(date: Date): string {
    const two = (value: number) => String(value).padStart(2, '0');
    return `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}-${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`;
}

/** bench-app/recordings/finger-<app>-<udid>-<time>.json */
export function fingerRecordingName(app: BenchApp, udid: string, at: Date): string {
    return `finger-${app}-${udid.replace(/[^A-Za-z0-9_-]/g, '_')}-${localStamp(at)}.json`;
}

/** What the person does on the phone, click by click. */
export function fingerInstructions(seconds: number): string[] {
    return [
        'Now on the iPhone XR:',
        '  1. Look at the phone (keep it unlocked). Farm Bench is open and shows the first screen',
        `     (a TikTok-like video) with a small grey box at the top: "Recording your finger · starts at your first touch · ${seconds} s".`,
        '  2. Hold the phone the way you normally do when you scroll.',
        `  3. Touch the screen: the box starts counting down from ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}.`,
        '  4. Use it like the real app: swipe up to the next video, now and then swipe back down,',
        '     double-tap or tap the heart to like, tap the other buttons (save, comment, the + on the profile picture)',
        '     like you normally would. Watch some videos a few seconds, skip others quickly.',
        '     Nothing happens when a button has no next screen: that is fine, keep going.',
        `  5. Keep going until the box reaches 0:00. Farm Bench goes back to its menu by itself.`,
        '     (To stop early: hold three fingers on the screen for 2 seconds. That recording is saved too.)',
        '  6. Put the phone down. This window saves the recording and tells you when it is done.',
    ];
}

/**
 * Pushes the scenario, launches the finger recording, waits until the phone's
 * results say finished, pulls them and saves the recording.
 */
export async function recordFinger(options: FingerOptions, deps: FingerDeps): Promise<FingerResult> {
    const bundleId = options.bundleId ?? FARM_BENCH_BUNDLE_ID;
    const started = deps.now();
    const runDir = path.join(options.outRoot ?? FINGER_RUNS_DIR, localStamp(started));
    const log = deps.log;

    const seed = options.seed ?? DEFAULT_FEED_SEED;
    const built = await buildScenario({
        apps: [options.app], order: 'feed', seed, name: `finger-${options.app}-${localStamp(started)}`, now: started,
    }, path.join(runDir, 'scenario'), options.screensDir ?? BENCH_SCREENS_DIR);
    const { scenario, folder } = built;
    log(`scenario ${scenario.name}: ${scenario.screens.length} screens (${scenario.order.length} in the feed), feed order seed ${seed}`);
    if (built.skipped.length) log(`left out:\n  - ${built.skipped.join('\n  - ')}`);
    if (built.added.length) log(`links added:\n  - ${built.added.join('\n  - ')}`);

    log('pushing the scenario to Farm Bench');
    await pushScenario(options.udid, folder, deps.devicectl, bundleId);
    log(`launching Farm Bench: finger recording, ${options.seconds} s after your first touch`);
    await deps.devicectl(launchReplayCommand(options.udid, { drawings: 'off', fingerSeconds: options.seconds }, bundleId));
    log('');
    for (const line of fingerInstructions(options.seconds)) log(line);
    log('');

    const deadline = started.getTime() + options.seconds * 1000 + START_GRACE_MS;
    let poll = 0;
    let waitingSaid = false;
    for (;;) {
        await deps.sleep(POLL_INTERVAL_MS);
        poll += 1;
        const pollDir = path.join(runDir, 'polls', String(poll));
        const pulled = await pullNewestResults(options.udid, pollDir, deps.devicectl, bundleId).catch((error: unknown) => {
            log(`could not read the phone's results yet (${error instanceof Error ? error.message : String(error)}); trying again`);
            return undefined;
        });
        let results: ReplayResults | undefined;
        if (pulled) {
            try {
                const parsed = parseReplayResults(JSON.parse(await readFile(pulled, 'utf8')));
                if (parsed.scenario.name === scenario.name) results = parsed;
            } catch {
                // half written or an older app: look again
            }
        }
        if (results?.finished) {
            const dest = path.join(options.recordingsDir ?? RECORDINGS_DIR, fingerRecordingName(options.app, options.udid, deps.now()));
            await mkdir(path.dirname(dest), { recursive: true });
            await copyFile(pulled!, dest);
            await mkdir(path.join(runDir, 'results'), { recursive: true });
            await copyFile(pulled!, path.join(runDir, 'results', path.basename(pulled!)));
            await rm(path.join(runDir, 'polls'), { recursive: true, force: true });
            const taps = results.gestures.filter((gesture) => gesture.kind === 'tap').length;
            const swipes = results.gestures.filter((gesture) => gesture.kind.startsWith('swipe')).length;
            log(`finished (${results.endReason ?? 'no end reason'}): ${results.gestures.length} gestures, ${taps} taps, ${swipes} swipes`);
            if (results.recordedBy !== 'finger') log('warning: the results do not say recordedBy "finger" — is the newest Farm Bench build installed?');
            else if (!replayFingerGestures(results).length) log('warning: no touches were recorded; the scorecard will not use this file');
            if (swipes < 10) log(`only ${swipes} swipes: consider recording again and scrolling more (aim for 30 or more)`);
            log(`saved ${dest}`);
            return { file: dest, results, taps, swipes };
        }
        if (results && !waitingSaid) {
            log('Farm Bench is recording; waiting for the countdown to end');
            waitingSaid = true;
        }
        await rm(pollDir, { recursive: true, force: true });
        if (deps.now().getTime() > deadline) {
            throw new Error(`No finished finger recording after ${Math.round((deadline - started.getTime()) / 60_000)} minutes. `
                + 'Is Farm Bench showing the first screen? Run npm run bench:finger again to start over.');
        }
    }
}

export function parseFingerArgs(argv: string[], env: Record<string, string | undefined> = process.env): FingerOptions {
    const { values } = parseArgs({
        args: argv,
        options: {
            udid: { type: 'string' },
            app: { type: 'string', default: 'tiktok' },
            seconds: { type: 'string', default: String(DEFAULT_FINGER_SECONDS) },
            seed: { type: 'string' },
        },
    });
    const udid = values.udid ?? env.IOS_UDID;
    if (!udid) throw new Error('Pass --udid <the iPhone XR\'s UDID> (it is in devices.json)');
    if (!(BENCH_APPS as readonly string[]).includes(values.app)) throw new Error(`--app must be one of ${BENCH_APPS.join(', ')}`);
    const seconds = Number(values.seconds);
    if (!Number.isInteger(seconds) || seconds < 10 || seconds > 600) throw new Error('--seconds must be a whole number from 10 to 600');
    const seed = values.seed === undefined ? undefined : Number(values.seed);
    if (seed !== undefined && !Number.isInteger(seed)) throw new Error('--seed must be a whole number');
    return { udid, app: values.app as BenchApp, seconds, ...(seed !== undefined ? { seed } : {}) };
}

export function defaultFingerDeps(): FingerDeps {
    return {
        devicectl: runDevicectl,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        now: () => new Date(),
        log: (line) => console.log(line ? `[bench:finger] ${line}` : ''),
    };
}

async function main(): Promise<void> {
    const result = await recordFinger(parseFingerArgs(process.argv.slice(2)), defaultFingerDeps());
    console.log(`[bench:finger] done. The next bench:e2e (or --rescore) compares the farm with ${path.basename(result.file)}.`);
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
    main().catch((error: unknown) => {
        console.error(`[bench:finger] ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
    });
}
