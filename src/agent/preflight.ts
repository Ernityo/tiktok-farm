// The preflight: a calibration and performance check run before every
// doomscroll, before any social app is opened. A failed check stops the run
// with its reason (PreflightFailedError).
//
//   npm run agent:preflight -- [--udid X] [--force]
//
// Two levels:
//
// - quick, every time (a few seconds): the phone is in devices.json with its
//   size set (coordinateProfile, matching the phone's model and its real
//   screen), devicectl sees it, it opens (on WDA: wda-service answers and is
//   this phone's), it unlocks, and a few frames come back on time, at the
//   right size, not black.
// - full (about 2-3 min): the quick checks, one real model call on a fixed
//   bench screen, and a Farm Bench run (the same run as `npm run bench:e2e`,
//   on this phone's backend, scripted decisions): every tap and swipe must
//   land, latencies stay under BENCH_THRESHOLDS, Farm Bench stays in front,
//   nothing leaks into the captures, the offline suite passes, and nothing
//   regresses against .bench-runs/baseline.json (no baseline = blocked).
//   The finger-realism checks only warn: BLE and CoreDevice have no
//   known-fail list yet, so they would never pass.
//
// A full pass is cached per phone (.agent-runs/preflight/<udid>.json): it stays
// good until PREFLIGHT_CACHE_MS after the end of the last doomscroll on that
// phone, whatever the app, so IG then TikTok right after only runs the quick
// checks. The cache is dropped when a session ends with an error or on a
// verification screen, and is not used when the phone's devices.json entry,
// its backend or the code (git HEAD) changed. --force (or a session's
// `preflight: 'force'`) ignores it. AGENT_PREFLIGHT=off skips the preflight.
//
// It copes with what usually goes wrong on its own where it safely can: a
// locked or asleep phone is woken and unlocked, a WDA that is still starting is
// waited for (up to 2 min), devicectl's "Failed to allocate RSD device" gets
// CoreDeviceService restarted once, and a failed model call is retried once.
// What it can't fix comes with the fix to run (an expired WDA signing profile:
// npm run wda:prepare).
//
// Read-only on the phone apart from the unlock and the Farm Bench run; never
// opens TikTok, Instagram or Facebook.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';

import sharp from 'sharp';

import { coordinatesForProfile, profileForProductType, type DeviceCoordinates } from '../devices/coordinates.js';
import { openPhone, phoneNotReady } from '../devices/open-phone.js';
import type { Phone } from '../devices/phone.js';
import { controlBackendOf, eyesOf, loadRegisteredDevices, type RegisteredDevice } from '../devices/registry.js';
import { unlockPhone } from '../tiktok/actions.js';
import type { E2eResult } from '../bench/e2e.js';
import { BENCH_THRESHOLDS, type Backend } from '../bench/scorecard.js';

// ---------------------------------------------------------------------------
// Thresholds: all in one place.

export const PREFLIGHT_THRESHOLDS = {
    /** A full pass stays good this long after the last doomscroll on the phone ended (or after the pass). */
    cacheMs: 30 * 60_000,
    /** Frames grabbed by the quick check (after one warm-up grab that opens helpers and tunnels). */
    frames: 3,
    /** Slowest of those frames, ms (the bench's capture p90 limit). */
    maxFrameMs: BENCH_THRESHOLDS.wda.maxCaptureP90Ms,
    /** A frame whose mean and spread are both under these (0-255) is black: the screen is asleep or off. */
    blackMean: 4,
    blackSpread: 3,
    /** Frame aspect ratio vs the profile's screen, relative. */
    aspectTolerance: 0.02,
    /** The phone's own screen size vs the profile's, points. */
    screenSizeTolerancePt: 1,
    /** The model's reply time on the fixed bench screen, ms (the agent's own request timeout is 8 s). */
    maxModelMs: 8_000,
    /** Farm Bench videos: the same as the bench default, so the baseline comparison is fair. */
    benchVideos: 10,
    /** How long to wait for a WDA that is starting or connecting, and how often to ask. */
    wdaWaitMs: 120_000,
    wdaPollMs: 5_000,
    /** WDA's signing profile: blocked when it ends within the first, a warning within the second (free accounts get 7 days). */
    profileBlockMs: 60 * 60_000,
    profileWarnMs: 48 * 60 * 60_000,
} as const;

export const PREFLIGHT_CACHE_DIR = path.resolve('.agent-runs', 'preflight');
export const PREFLIGHT_BENCH_DIR = path.resolve('.bench-runs', 'preflight');

// ---------------------------------------------------------------------------
// Results

export type PreflightLevel = 'quick' | 'full';

export interface PreflightCheck {
    id: string;
    label: string;
    status: 'pass' | 'fail' | 'warn';
    detail: string;
}

export interface PreflightReport {
    udid: string;
    name: string;
    backend: Backend;
    level: PreflightLevel;
    /** Why the full checks were skipped or run. */
    cache: string;
    pass: boolean;
    checks: PreflightCheck[];
    startedAt: string;
    elapsedMs: number;
    benchRunDir?: string;
}

export class PreflightFailedError extends Error {
    constructor(readonly report: PreflightReport) {
        const reasons = report.checks.filter((check) => check.status === 'fail').map((check) => `${check.label}: ${check.detail}`);
        super(`Preflight failed on ${report.name || report.udid}, run stopped before any app opened:\n  - ${reasons.join('\n  - ')}`);
        this.name = 'PreflightFailedError';
    }
}

const pass = (id: string, label: string, detail: string): PreflightCheck => ({ id, label, status: 'pass', detail });
const fail = (id: string, label: string, detail: string): PreflightCheck => ({ id, label, status: 'fail', detail });
const warn = (id: string, label: string, detail: string): PreflightCheck => ({ id, label, status: 'warn', detail });
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

// ---------------------------------------------------------------------------
// The device's size

/**
 * The device's size is set when its devices.json entry names a coordinate
 * profile (a missing one silently falls back to the default iphone8 layout),
 * and that profile fits the phone's model (when the model is one a profile
 * lists).
 */
export function deviceSizeChecks(device: RegisteredDevice, productType: string | undefined): PreflightCheck[] {
    const label = 'Device size set';
    const profile = device.coordinateProfile;
    if (!profile) {
        return [fail('size-set', label, `${device.name || device.udid} has no coordinateProfile in devices.json (taps would use the default iphone8 layout); set it on the device page`)];
    }
    let coordinates: DeviceCoordinates;
    try {
        coordinates = coordinatesForProfile(profile);
    } catch (error) {
        return [fail('size-set', label, message(error))];
    }
    const { width, height } = coordinates.screenSize;
    const checks = [pass('size-set', label, `${profile} (${width}×${height} pt)`)];
    const expected = profileForProductType(productType);
    if (!productType) checks.push(fail('size-model', 'Profile fits the phone model', 'the phone\'s model could not be read from devicectl'));
    else if (!expected) checks.push(warn('size-model', 'Profile fits the phone model', `${productType} is in no profile's list; the screen size check below decides`));
    else if (expected !== profile) checks.push(fail('size-model', 'Profile fits the phone model', `${productType} is a ${expected} phone, devices.json says ${profile}`));
    else checks.push(pass('size-model', 'Profile fits the phone model', `${productType} → ${profile}`));
    return checks;
}

/** The phone's real screen (read by openPhone) against the profile's. */
export function screenSizeCheck(device: RegisteredDevice, screen: Phone['screen']): PreflightCheck {
    const label = 'Real screen matches the profile';
    if (!device.coordinateProfile) return fail('size-screen', label, 'no coordinateProfile');
    const want = coordinatesForProfile(device.coordinateProfile).screenSize;
    const got = screen.screenSize;
    const tolerance = PREFLIGHT_THRESHOLDS.screenSizeTolerancePt;
    const ok = Math.abs(got.width - want.width) <= tolerance && Math.abs(got.height - want.height) <= tolerance;
    const detail = `phone ${got.width}×${got.height} pt @${screen.scale}x, profile ${want.width}×${want.height} pt`;
    return ok ? pass('size-screen', label, detail) : fail('size-screen', label, detail);
}

// ---------------------------------------------------------------------------
// Frames

export interface FrameSample {
    ms: number;
    width: number;
    height: number;
    mean: number;
    spread: number;
}

export async function measureFrame(grab: () => Promise<Buffer>): Promise<FrameSample> {
    const started = performance.now();
    const image = await grab();
    const ms = Math.round(performance.now() - started);
    const { width = 0, height = 0, depth } = await sharp(image).metadata();
    // The colour channels only (an alpha channel would read as bright), on a 0-255 scale:
    // DVT and CoreDevice PNGs are 16 bits per channel (0-65535).
    const colour = (await sharp(image).removeAlpha().stats()).channels.slice(0, 3);
    const toByte = depth === 'ushort' ? 1 / 257 : 1;
    const average = (values: number[]) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0);
    return {
        ms, width, height,
        mean: average(colour.map((channel) => channel.mean)) * toByte,
        spread: average(colour.map((channel) => channel.stdev)) * toByte,
    };
}

/**
 * devicectl errors that pass by themselves: CoreDeviceService went away mid-command (it restarts
 * by itself), or a launched app's process id couldn't be read (error 10004, seen once while
 * other phones were busy; the next launch worked).
 */
const DEVICECTL_DROPPED = /communicating with a remote process|CoreDeviceError error 3\b|CoreDeviceError error 10004\b/i;

const isBlackFrame = (sample: FrameSample) => sample.mean < PREFLIGHT_THRESHOLDS.blackMean && sample.spread < PREFLIGHT_THRESHOLDS.blackSpread;
const isBlack = (samples: readonly FrameSample[]) => samples.some(isBlackFrame);

/** Frame time, size (aspect ratio of the phone's screen) and black-screen checks over the measured frames. */
export function frameChecks(samples: readonly FrameSample[], screen: Phone['screen']): PreflightCheck[] {
    if (!samples.length) return [fail('frames', 'Frames', 'no frame came back')];
    const t = PREFLIGHT_THRESHOLDS;
    const slowest = Math.max(...samples.map((sample) => sample.ms));
    const checks = [
        slowest <= t.maxFrameMs
            ? pass('frame-time', 'Frame time', `slowest ${slowest} ms of ${samples.length} (≤ ${t.maxFrameMs} ms)`)
            : fail('frame-time', 'Frame time', `slowest ${slowest} ms of ${samples.length} (must be ≤ ${t.maxFrameMs} ms)`),
    ];
    const want = screen.screenSize.width / screen.screenSize.height;
    const wrong = samples.find((sample) => !sample.height || Math.abs(sample.width / sample.height / want - 1) > t.aspectTolerance || sample.width < screen.screenSize.width);
    const first = samples[0]!;
    checks.push(wrong
        ? fail('frame-size', 'Frame size', `${wrong.width}×${wrong.height} px doesn't fit the ${screen.screenSize.width}×${screen.screenSize.height} pt screen`)
        : pass('frame-size', 'Frame size', `${first.width}×${first.height} px`));
    const black = samples.find(isBlackFrame);
    checks.push(black
        ? fail('frame-black', 'Screen shows something', `black frame (mean ${black.mean.toFixed(1)}): the screen is asleep or off`)
        : pass('frame-black', 'Screen shows something', `mean ${first.mean.toFixed(0)}, spread ${first.spread.toFixed(0)}`));
    return checks;
}

// ---------------------------------------------------------------------------
// WDA: signing profile and readiness

export interface SigningProfile {
    expiresAt: string;
    /** UDIDs the profile is for (absent: any device, e.g. an enterprise profile). */
    devices?: string[];
}

/** The WDA runner's signing profile against the phone and the clock. */
export function wdaSigningCheck(profile: SigningProfile | undefined, udid: string, now: number): PreflightCheck {
    const label = 'WDA signing profile';
    if (!profile) return warn('wda-profile', label, 'WDA build not found; can\'t check its profile (npm run wda:prepare builds it)');
    const left = Date.parse(profile.expiresAt) - now;
    const fix = 'run npm run wda:prepare (the WDA service picks up the new build)';
    if (profile.devices && !profile.devices.includes(udid)) return fail('wda-profile', label, `the profile does not include this phone (${udid}): ${fix}`);
    if (!Number.isFinite(left)) return warn('wda-profile', label, `unreadable expiry date ${profile.expiresAt}`);
    if (left <= 0) return fail('wda-profile', label, `expired ${profile.expiresAt}: the phone refuses to install WDA (the WDA service then loops, printing Password:). Fix: ${fix}`);
    if (left <= PREFLIGHT_THRESHOLDS.profileBlockMs) return fail('wda-profile', label, `expires ${profile.expiresAt}, within the hour: ${fix}`);
    const days = (left / 86_400_000).toFixed(1);
    if (left <= PREFLIGHT_THRESHOLDS.profileWarnMs) return warn('wda-profile', label, `expires ${profile.expiresAt} (in ${days} days): ${fix} soon`);
    return pass('wda-profile', label, `valid until ${profile.expiresAt} (${days} days)`);
}

/**
 * True for a WDA problem that goes away by itself: WDA is starting or connecting, or the service says it is
 * retrying (after a USB drop or a CoreDeviceService restart it relaunches WDA on its own).
 */
export function wdaProblemIsTransient(problem: string): boolean {
    if (!/is not ready \(/i.test(problem)) return false;
    return /retrying/i.test(problem) || /is not ready \((?!failed|error|stopped)/i.test(problem);
}

/**
 * Waits for the phone's WDA to be ready and verified (phoneNotReady): a transient
 * state is asked again every wdaPollMs, up to wdaWaitMs; anything else fails at once.
 */
export async function waitForWda(
    notReady: () => Promise<string | undefined>,
    deps: { sleep(ms: number): Promise<void>; now(): number; log(line: string): void },
): Promise<PreflightCheck> {
    const label = 'WDA ready';
    const started = deps.now();
    let problem = await notReady();
    let lastLog = started;
    while (problem && wdaProblemIsTransient(problem) && deps.now() - started < PREFLIGHT_THRESHOLDS.wdaWaitMs) {
        if (deps.now() - lastLog >= 15_000 || lastLog === started) {
            deps.log(`waiting for WDA (${Math.round((deps.now() - started) / 1000)} s): ${problem}`);
            lastLog = deps.now();
        }
        await deps.sleep(PREFLIGHT_THRESHOLDS.wdaPollMs);
        problem = await notReady();
    }
    const waited = Math.round((deps.now() - started) / 1000);
    if (!problem) return pass('wda-ready', label, waited ? `after ${waited} s` : 'ready');
    if (wdaProblemIsTransient(problem)) {
        return fail('wda-ready', label, `${problem} — still not ready after ${waited} s. Look at the wda:service terminal; `
            + 'if it prints Password: or "Failed to install", run npm run wda:prepare; if the phone dropped off USB, replug it');
    }
    return fail('wda-ready', label, problem);
}

// ---------------------------------------------------------------------------
// Farm Bench

/**
 * What blocks the run in a Farm Bench result: a farm session error, any failed
 * check outside the realism section, any regression against the baseline, and
 * a missing baseline. Failed realism checks only warn.
 */
export function benchChecks(result: Pick<E2eResult, 'failures' | 'scorecard' | 'comparison' | 'runDir'>, backend: Backend): PreflightCheck[] {
    const checks: PreflightCheck[] = [];
    for (const line of result.failures.filter((entry) => entry.startsWith('Farm session error'))) {
        checks.push(fail('bench-session', 'Farm Bench session', line));
    }
    const failed = result.scorecard.checks.filter((check) => check.status === 'fail');
    for (const check of failed.filter((entry) => entry.section !== 'realism')) {
        checks.push(fail(`bench-${check.id}`, `Farm Bench: ${check.label}`, `${check.value} (passes when ${check.expected})`));
    }
    for (const check of failed.filter((entry) => entry.section === 'realism')) {
        checks.push(warn(`bench-${check.id}`, `Farm Bench: ${check.label}`, `${check.value} (finger: ${check.expected})`));
    }
    if (result.comparison.missing) {
        checks.push(fail('bench-baseline', 'Farm Bench baseline', `no baseline for tiktok/${backend}: run npm run bench:e2e -- --udid <udid> --backend ${backend} --update-baseline once`));
    } else {
        for (const regression of result.comparison.regressions) checks.push(fail(`bench-regression-${regression.id}`, 'Farm Bench regression', regression.detail));
    }
    if (!checks.some((check) => check.status === 'fail')) {
        checks.push(pass('bench', 'Farm Bench run', `taps, swipes, latency and baseline OK (${path.basename(result.runDir)})`));
    }
    return checks;
}

// ---------------------------------------------------------------------------
// Cache

export interface PreflightCache {
    udid: string;
    /** Hash of the devices.json entry (without pluginData), the backend and git HEAD. */
    fingerprint: string;
    passedAt: string;
    /** When the last doomscroll on this phone ended without an error. */
    lastSessionEndAt?: string;
    benchRunDir?: string;
}

/** What has to stay the same for a cached pass to count. Accounts and niches (pluginData) don't matter. */
export function deviceFingerprint(device: RegisteredDevice, gitSha: string): string {
    const { pluginData: _pluginData, name: _name, ...rest } = device;
    const stable = JSON.stringify(rest, Object.keys(rest).sort());
    const extra = JSON.stringify({ hands: controlBackendOf(device), eyes: eyesOf(device), gitSha });
    return createHash('sha256').update(stable).update(extra).digest('hex').slice(0, 16);
}

/** Why the cache can't be used, or undefined when it can. */
export function cacheProblem(cache: PreflightCache | undefined, fingerprint: string, now: number): string | undefined {
    if (!cache) return 'no earlier pass';
    if (cache.fingerprint !== fingerprint) return 'devices.json entry, backend or code changed since the last pass';
    const from = Math.max(Date.parse(cache.passedAt), cache.lastSessionEndAt ? Date.parse(cache.lastSessionEndAt) : 0);
    if (!Number.isFinite(from)) return 'unreadable cache';
    const age = now - from;
    if (age > PREFLIGHT_THRESHOLDS.cacheMs) return `last pass or session end ${Math.round(age / 60_000)} min ago (> ${PREFLIGHT_THRESHOLDS.cacheMs / 60_000} min)`;
    return undefined;
}

const cacheFile = (udid: string, directory: string) => path.join(directory, `${udid}.json`);

export async function readPreflightCache(udid: string, directory = PREFLIGHT_CACHE_DIR): Promise<PreflightCache | undefined> {
    try {
        const parsed = JSON.parse(await readFile(cacheFile(udid, directory), 'utf8')) as PreflightCache;
        return parsed?.udid === udid && typeof parsed.passedAt === 'string' ? parsed : undefined;
    } catch {
        return undefined;
    }
}

async function writePreflightCache(cache: PreflightCache, directory: string): Promise<void> {
    await mkdir(directory, { recursive: true });
    await writeFile(cacheFile(cache.udid, directory), `${JSON.stringify(cache, null, 2)}\n`);
}

/**
 * A doomscroll on this phone ended. A clean end pushes the cache window
 * forward (only when there is a pass to push); an error or a verification
 * screen drops the cache, so the next run does the full checks.
 */
export async function recordSessionEnd(udid: string, outcome: 'ok' | 'error', options: { now?: Date; directory?: string } = {}): Promise<void> {
    const directory = options.directory ?? PREFLIGHT_CACHE_DIR;
    if (outcome === 'error') {
        await rm(cacheFile(udid, directory), { force: true });
        return;
    }
    const cache = await readPreflightCache(udid, directory);
    if (!cache) return;
    await writePreflightCache({ ...cache, lastSessionEndAt: (options.now ?? new Date()).toISOString() }, directory);
}

// ---------------------------------------------------------------------------
// Running it

export interface PreflightDeps {
    /** The phone's product type (devicectl); throws when devicectl can't reach the phone. */
    productType(udid: string): Promise<string | undefined>;
    /** WDA phones: why WDA can't be used right now (phoneNotReady), or undefined when it can. */
    wdaNotReady(device: RegisteredDevice): Promise<string | undefined>;
    /** WDA phones: the signing profile of the WDA build the service launches. */
    wdaSigningProfile(): Promise<SigningProfile | undefined>;
    /** Restarts CoreDeviceService (it comes back by itself): the fix for devicectl's "Failed to allocate RSD device". */
    restartCoreDevice(): Promise<void>;
    sleep(ms: number): Promise<void>;
    openPhone(device: RegisteredDevice): Promise<Phone>;
    unlock(phone: Phone, log: (line: string) => void): Promise<void>;
    /** One model call on a fixed bench screen; resolves with its time in ms. */
    modelCheck(): Promise<number>;
    runBench(device: RegisteredDevice, backend: Backend, log: (line: string) => void): Promise<E2eResult>;
    gitSha(): Promise<string>;
    now(): Date;
    log(line: string): void;
    cacheDirectory: string;
}

export interface PreflightOptions {
    /** Ignore a cached pass. */
    force?: boolean;
}

/** Runs the preflight (quick, plus full unless a cached pass covers it) and returns the report. Never throws for a failed check. */
export async function runPreflight(device: RegisteredDevice, options: PreflightOptions, deps: PreflightDeps): Promise<PreflightReport> {
    const started = deps.now();
    const backend = controlBackendOf(device) as Backend;
    const fingerprint = deviceFingerprint(device, await deps.gitSha());
    const cache = await readPreflightCache(device.udid, deps.cacheDirectory);
    const problem = options.force ? 'forced' : cacheProblem(cache, fingerprint, started.getTime());
    const level: PreflightLevel = problem ? 'full' : 'quick';
    const checks: PreflightCheck[] = [];
    const failed = () => checks.some((check) => check.status === 'fail');
    let benchRunDir: string | undefined;
    deps.log(`${device.name || device.udid} (${backend}): ${level} preflight${problem ? ` (${problem})` : ` (cached pass from ${cache!.passedAt})`}`);

    // 1. Setup: devicectl sees the phone, its size is set and fits its model.
    let productType: string | undefined;
    try {
        productType = await deps.productType(device.udid).catch(async (error: unknown) => {
            if (!/allocate RSD/i.test(message(error))) throw error;
            // The known fix: restart CoreDeviceService (replugging doesn't help), then ask once more.
            deps.log('devicectl: "Failed to allocate RSD device": restarting CoreDeviceService and trying again');
            await deps.restartCoreDevice();
            await deps.sleep(3000);
            return deps.productType(device.udid);
        });
        checks.push(pass('devicectl', 'devicectl sees the phone', productType ?? 'model unknown'));
    } catch (error) {
        const text = message(error);
        checks.push(fail('devicectl', 'devicectl sees the phone', /allocate RSD/i.test(text) ? `${text} (still failing after restarting CoreDeviceService: replug the phone)` : text));
    }
    if (backend === 'wda') checks.push(wdaSigningCheck(await deps.wdaSigningProfile().catch(() => undefined), device.udid, started.getTime()));
    checks.push(...deviceSizeChecks(device, productType));

    // 2. The model (no phone needed): before the phone work, to fail fast.
    if (level === 'full' && !failed()) {
        try {
            // One retry, as the agent loop does on a failed model call (OpenRouter 502s come and go).
            const ms = await deps.modelCheck().catch((error: unknown) => {
                deps.log(`model call failed, retrying once: ${message(error)}`);
                return deps.modelCheck();
            });
            checks.push(ms <= PREFLIGHT_THRESHOLDS.maxModelMs
                ? pass('model', 'Model answers', `${ms} ms (≤ ${PREFLIGHT_THRESHOLDS.maxModelMs} ms)`)
                : fail('model', 'Model answers', `${ms} ms (must be ≤ ${PREFLIGHT_THRESHOLDS.maxModelMs} ms)`));
        } catch (error) {
            checks.push(fail('model', 'Model answers', message(error)));
        }
    }

    // 3. The phone: opens, real screen size, unlocks, frames.
    if (!failed() && backend === 'wda') {
        checks.push(await waitForWda(() => deps.wdaNotReady(device), {
            sleep: deps.sleep, now: () => deps.now().getTime(), log: deps.log,
        }));
    }
    if (!failed()) {
        let phone: Phone | undefined;
        try {
            phone = await deps.openPhone(device);
            checks.push(pass('open', 'Phone opens', `${phone.backend} hands, ${phone.eyesKind} eyes`));
            checks.push(screenSizeCheck(device, phone.screen));
            await deps.unlock(phone, (line) => deps.log(line));
            const opened = phone;
            await opened.eyes.frame(); // warm-up: opens helpers and tunnels
            const measure = async () => {
                const samples: FrameSample[] = [];
                for (let index = 0; index < PREFLIGHT_THRESHOLDS.frames; index += 1) samples.push(await measureFrame(() => opened.eyes.frame()));
                return samples;
            };
            let samples = await measure();
            if (isBlack(samples) && opened.hands.can.buttons) {
                // Unlocked but asleep (auto-lock off, or not locked yet): Home wakes the screen without touching it.
                // No app is opened; at worst it goes to the Home Screen.
                deps.log('the screen is black: pressing Home to wake it, then unlocking again');
                await opened.hands.button('home');
                await deps.sleep(1500);
                await deps.unlock(opened, (line) => deps.log(line));
                samples = await measure();
            }
            checks.push(...frameChecks(samples, phone.screen));
        } catch (error) {
            checks.push(fail('open', 'Phone opens and shows frames', message(error)));
        } finally {
            await phone?.close().catch(() => undefined);
        }
    }

    // 4. Farm Bench: hands, eyes and brain end to end, against the baseline.
    if (level === 'full' && !failed()) {
        try {
            const bench = () => deps.runBench(device, backend, (line) => deps.log(`[bench] ${line}`));
            const result = await bench().catch(async (error: unknown) => {
                const text = message(error);
                if (/allocate RSD/i.test(text)) {
                    deps.log('Farm Bench: devicectl "Failed to allocate RSD device": restarting CoreDeviceService and running it again');
                    await deps.restartCoreDevice();
                    await deps.sleep(3000);
                } else if (DEVICECTL_DROPPED.test(text)) {
                    // CoreDeviceService went away under devicectl (restarted for another phone, say): it comes back by itself.
                    deps.log(`Farm Bench: devicectl hiccup (${text.slice(-120)}); running it again in 10 s`);
                    await deps.sleep(10_000);
                } else {
                    throw error;
                }
                return bench();
            });
            benchRunDir = result.runDir;
            checks.push(...benchChecks(result, backend));
        } catch (error) {
            const text = message(error);
            const hint = /Not a valid replay results file/i.test(text)
                ? ' — the Farm Bench app on the phone writes a results format this code does not know: update this checkout (git pull) or reinstall Farm Bench from it (bench-app/README.md)'
                : '';
            checks.push(fail('bench', 'Farm Bench run', `${text}${hint}`));
        }
    }

    const ok = !failed();
    const report: PreflightReport = {
        udid: device.udid, name: device.name, backend, level, cache: problem ?? 'cached pass', pass: ok, checks,
        startedAt: started.toISOString(), elapsedMs: deps.now().getTime() - started.getTime(),
        ...(benchRunDir ? { benchRunDir } : {}),
    };
    if (level === 'full' && ok) {
        await writePreflightCache({ udid: device.udid, fingerprint, passedAt: deps.now().toISOString(), ...(benchRunDir ? { benchRunDir } : {}) }, deps.cacheDirectory);
    } else if (!ok) {
        await rm(cacheFile(device.udid, deps.cacheDirectory), { force: true });
    }
    return report;
}

/** True when AGENT_PREFLIGHT turns the preflight off. */
export function preflightDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return /^(off|0|false|no)$/i.test(env.AGENT_PREFLIGHT ?? '');
}

/**
 * The preflight before a doomscroll: runs it, logs every check, writes the
 * report to `.agent-runs/preflight/last-<udid>.json`, and throws
 * PreflightFailedError when a check failed.
 */
export async function ensurePreflight(device: RegisteredDevice, options: PreflightOptions = {}, deps: PreflightDeps = defaultPreflightDeps()): Promise<PreflightReport | undefined> {
    if (preflightDisabled()) {
        deps.log('AGENT_PREFLIGHT=off: preflight skipped');
        return undefined;
    }
    const report = await runPreflight(device, options, deps);
    for (const check of report.checks) deps.log(`  ${check.status === 'pass' ? 'ok  ' : check.status === 'warn' ? 'warn' : 'FAIL'} ${check.label}: ${check.detail}`);
    deps.log(`${report.pass ? 'passed' : 'FAILED'} (${report.level}, ${(report.elapsedMs / 1000).toFixed(1)} s)`);
    await mkdir(deps.cacheDirectory, { recursive: true });
    await writeFile(path.join(deps.cacheDirectory, `last-${device.udid}.json`), `${JSON.stringify(report, null, 2)}\n`).catch(() => undefined);
    if (!report.pass) throw new PreflightFailedError(report);
    return report;
}

// ---------------------------------------------------------------------------
// The real dependencies

const gitHead = () => new Promise<string>((resolve) => {
    execFile('git', ['rev-parse', 'HEAD'], (error, stdout) => resolve(error ? 'unknown' : stdout.trim()));
});

/** One real model call on a fixed, verified TikTok bench screen. */
async function modelCheck(): Promise<number> {
    const apiKey = process.env.OPENROUTER_API_KEY;
    if (!apiKey) throw new Error('OPENROUTER_API_KEY is not set in .env');
    const { BENCH_SCREENS_DIR, loadManifest } = await import('../bench/screens.js');
    const { DEFAULT_AGENT_MODEL, OpenRouterDecider, systemPrompt } = await import('./model.js');
    const manifest = await loadManifest(BENCH_SCREENS_DIR);
    const screen = manifest.screens.find((entry) => entry.app === 'tiktok' && entry.verified && entry.id.includes('full-feed'))
        ?? manifest.screens.find((entry) => entry.app === 'tiktok');
    if (!screen) throw new Error(`no TikTok screen in ${BENCH_SCREENS_DIR}/manifest.json`);
    const image = await sharp(path.join(BENCH_SCREENS_DIR, screen.image)).resize({ width: 360 }).jpeg({ quality: 70 }).toBuffer();
    const niche = { description: 'Everyday lifestyle videos', keywords: [], avoid: [] };
    const decider = new OpenRouterDecider(apiKey, process.env.AGENT_MODEL || DEFAULT_AGENT_MODEL, systemPrompt(niche, 'casual', 'French', 'tiktok', { noOcrText: true }));
    const decision = await decider.decide({
        video: 1, image, isAd: false,
        engagement: { likes: 0, likesAllowed: 0, saves: 0, savesAllowed: 0 },
    });
    return decision.ms;
}

const run = (command: string, args: string[]) => new Promise<string>((resolve, reject) => {
    execFile(command, args, { maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
});

/**
 * The signing profile embedded in the WDA runner that wda-service launches: Xcode's DerivedData folder whose
 * info.plist names the WDA project of this checkout (wda/prepare.ts builds it there).
 */
async function wdaSigningProfile(): Promise<SigningProfile | undefined> {
    const { readdir } = await import('node:fs/promises');
    const { homedir } = await import('node:os');
    const driverPath = path.resolve(process.env.XCUITEST_DRIVER_PATH ?? '.appium2/node_modules/appium-xcuitest-driver');
    const project = path.join(driverPath, 'node_modules/appium-webdriveragent/WebDriverAgent.xcodeproj');
    const root = path.join(homedir(), 'Library/Developer/Xcode/DerivedData');
    for (const name of (await readdir(root)).filter((entry) => entry.startsWith('WebDriverAgent-'))) {
        const folder = path.join(root, name);
        const workspace = await run('plutil', ['-extract', 'WorkspacePath', 'raw', path.join(folder, 'info.plist')]).catch(() => '');
        if (workspace.trim() !== project) continue;
        const profileFile = path.join(folder, 'Build/Products/Debug-iphoneos/WebDriverAgentRunner-Runner.app/embedded.mobileprovision');
        const decoded = await run('security', ['cms', '-D', '-i', profileFile]).catch(() => undefined);
        if (!decoded) return undefined;
        // Field by field: the profile holds certificates (data), which plutil can't turn into JSON.
        const field = (key: string, format: 'raw' | 'json') => new Promise<string | undefined>((resolve) => {
            const child = execFile('plutil', ['-extract', key, format, '-o', '-', '-'], { maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => resolve(error ? undefined : stdout.trim()));
            child.stdin?.end(decoded);
        });
        const expiration = await field('ExpirationDate', 'raw');
        if (!expiration) return undefined;
        const devices = await field('ProvisionedDevices', 'json');
        return { expiresAt: new Date(expiration).toISOString(), ...(devices ? { devices: JSON.parse(devices) as string[] } : {}) };
    }
    return undefined;
}

async function runBench(device: RegisteredDevice, backend: Backend, log: (line: string) => void): Promise<E2eResult> {
    const { defaultDeps, runE2e } = await import('../bench/e2e.js');
    const { benchDeviceForProfile } = await import('../bench/screens.js');
    const benchDevice = benchDeviceForProfile(device.coordinateProfile);
    return runE2e({
        udid: device.udid, app: 'tiktok', backend, videos: PREFLIGHT_THRESHOLDS.benchVideos, outRoot: PREFLIGHT_BENCH_DIR,
        ...(benchDevice ? { device: benchDevice } : {}),
    }, { ...defaultDeps(), log });
}

export function defaultPreflightDeps(log: (line: string) => void = (line) => console.log(`[preflight] ${line}`)): PreflightDeps {
    return {
        productType: async (udid) => {
            const { deviceDetailsCommand } = await import('../bench/e2e.js');
            const { productTypeFromListing, runDevicectl } = await import('../bench/scenario.js');
            const { stdout } = await runDevicectl(deviceDetailsCommand(udid));
            return productTypeFromListing(JSON.parse(stdout));
        },
        wdaNotReady: (device) => phoneNotReady(device),
        wdaSigningProfile,
        restartCoreDevice: () => new Promise<void>((resolve) => {
            execFile('pkill', ['-f', 'CoreDeviceService'], () => resolve());
        }),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        // Full-resolution stream while open, as in a session (eyes:check does the same).
        openPhone: (device) => openPhone(device, { wda: { stream: 'now' } }),
        unlock: (phone, unlockLog) => unlockPhone(phone, unlockLog),
        modelCheck,
        runBench,
        gitSha: gitHead,
        now: () => new Date(),
        log,
        cacheDirectory: PREFLIGHT_CACHE_DIR,
    };
}

// ---------------------------------------------------------------------------
// CLI

async function main(): Promise<void> {
    const { values } = parseArgs({ options: { udid: { type: 'string' }, force: { type: 'boolean', default: false } } });
    const { resolveDevice } = await import('./session.js');
    const device = resolveDevice(await loadRegisteredDevices(), values.udid ?? process.env.IOS_UDID);
    await ensurePreflight(device, { force: values.force });
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
    main().then(() => process.exit(0), (error: unknown) => {
        console.error(`[preflight] ${message(error)}`);
        process.exit(1);
    });
}
