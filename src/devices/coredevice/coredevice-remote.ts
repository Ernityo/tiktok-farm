// PhoneControl for iOS 27+ phones driven over the USB cable through CoreDevice,
// without WebDriverAgent: touches, buttons, screenshots and lock state go through
// the HID helper (hid-link.ts), apps through `xcrun devicectl`. Gestures are
// planned by the same code as WdaRemoteControl (planTouchGesture, humanize.ts,
// typing.ts / screen-keyboard.ts, unlockWithKeypad), so a tap, swipe or typed
// word is the same plan on both backends; only how it reaches the phone differs.
//
// See docs/ios27-coredevice-control-plan.md.

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import sharp from 'sharp';

import { coordinatesForProfile } from '../coordinates.js';
import { planTouchGesture, unlockWithKeypad, validateAction, validatePoint } from '../gestures.js';
import type { PointerAction, Random } from '../humanize.js';
import { sharedLastFrameStore, type LastFrameStore } from '../last-frame.js';
import {
    AppState,
    RemoteDeviceError,
    type AppSession,
    type AppSessionOptions,
    type PasscodeKeypadLayout,
    type PhoneTouch,
    type RemoteAction,
    type ScreenInfo,
    type ScreenSize,
} from '../phone.js';
import type { PhoneControl } from '../phone-control.js';
import { ScreenKeyboard } from '../screen-keyboard.js';
import { MAX_TYPING_LENGTH, typeOnKeyboard, type TypingReport } from '../typing.js';
import { pointToHid, RestartingHidLink, type HidFrame, type HidLinkHandle } from './hid-link.js';

// ---- pointer actions → one helper touch timeline ----

/**
 * How often the timeline reports the finger while it is down. 120 Hz is the
 * digitiser rate the finger recordings in this repo show (bench/scorecard.ts
 * CADENCE_MS, bench/finger-reference.ts), and what UIKit sees from a real
 * finger. Each sample after touch-down is moved by a small random amount
 * around that grid (no drift), because a perfectly even 8.333 ms spacing is a
 * known synthetic-touch tell (scorecard check 'cadence-exact').
 */
export const TOUCH_SAMPLE_PERIOD_MS = 1000 / 120;
/** Standard deviation of each sample's offset from the grid. */
export const TOUCH_SAMPLE_JITTER_SD_MS = 0.5;
/** No sample moves further than this from the grid. */
export const TOUCH_SAMPLE_JITTER_MAX_MS = 1.5;
/** What the helper accepts (hid_helper.py MAX_FRAMES / MAX_TIMELINE_MS). */
const MAX_FRAMES = 10_000;
const MAX_TIMELINE_MS = 60_000;

export interface TouchSampling {
    periodMs?: number;
    jitterSdMs?: number;
    jitterMaxMs?: number;
    random?: Random;
}

interface Keyframe { t: number; x: number; y: number }

/**
 * Turns one finger's W3C-style pointer actions (as WDA plays them) into a
 * helper timeline in 0–65535 touch space.
 *
 * - A pointerMove before pointerDown only places the finger; its duration and
 *   any pause while the finger is up still take time (the next touch starts later).
 * - While the finger is down, moves are straight lines at constant speed over
 *   their duration (as XCTest plays them) and pauses hold it still; the path is
 *   sampled every ~8.3 ms (TOUCH_SAMPLE_PERIOD_MS, jittered), still holds included,
 *   the way a digitiser keeps reporting a resting finger.
 * - The lift is the sample nearest the planned pointerUp time (on the same grid),
 *   at the last planned point, so a touch lasts its planned time ± half a sample.
 * - Several down/up strokes (a tap sequence) become one timeline with gaps.
 * - Refuses a gesture that leaves the finger down, a second pointerDown, or a
 *   pointerUp with no finger down. Pressure is ignored (the HID report has none).
 */
export function pointerActionsToFrames(
    actions: readonly PointerAction[],
    screen: ScreenSize,
    sampling: TouchSampling = {},
): HidFrame[] {
    const period = sampling.periodMs ?? TOUCH_SAMPLE_PERIOD_MS;
    const jitterSd = sampling.jitterSdMs ?? TOUCH_SAMPLE_JITTER_SD_MS;
    const jitterMax = Math.min(sampling.jitterMaxMs ?? TOUCH_SAMPLE_JITTER_MAX_MS, period / 3);
    const random = sampling.random ?? Math.random;
    if (!(period > 0)) throw new RemoteDeviceError('Touch sample period must be positive');

    const strokes: Keyframe[][] = [];
    let current: Keyframe[] | undefined;
    let t = 0;
    let x = 0;
    let y = 0;
    for (const action of actions) {
        if (action.type === 'pointerMove') {
            const duration = nonNegative(action.duration);
            const from = { t, x, y };
            t += duration;
            x = action.x;
            y = action.y;
            if (current) {
                if (duration === 0) {
                    // An instant jump: keep the previous point up to this instant.
                    if (current.at(-1)!.t < from.t) current.push(from);
                }
                current.push({ t, x, y });
            }
        } else if (action.type === 'pause') {
            t += nonNegative(action.duration);
            if (current) current.push({ t, x, y });
        } else if (action.type === 'pointerDown') {
            if (current) throw new RemoteDeviceError('pointerDown while the finger is already down');
            current = [{ t, x, y }];
        } else {
            if (!current) throw new RemoteDeviceError('pointerUp without a finger down');
            strokes.push(current);
            current = undefined;
        }
    }
    if (current) throw new RemoteDeviceError('The gesture ends with the finger still down; add a pointerUp');

    const jitter = (): number => {
        if (jitterSd <= 0 || jitterMax <= 0) return 0;
        const u = Math.max(random(), Number.EPSILON);
        const v = random();
        const g = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
        return Math.min(jitterMax, Math.max(-jitterMax, g * jitterSd));
    };
    const toHid = (point: { x: number; y: number }) => pointToHid(point, screen);
    const frames: HidFrame[] = [];
    let lastT = 0;
    const push = (time: number, point: { x: number; y: number }, down: boolean) => {
        const at = Math.max(lastT, Math.round(time * 100) / 100);
        lastT = at;
        frames.push({ t: at, contacts: [{ id: 0, ...toHid(point), down }] });
    };
    for (const stroke of strokes) {
        const start = stroke[0].t;
        const end = stroke.at(-1)!.t;
        // The lift is n samples after touch-down: the grid point nearest the planned lift.
        const n = Math.max(1, Math.round((end - start) / period));
        // Never before the previous stroke's lift (a 0 ms gap between strokes).
        push(start, positionAt(stroke, start), true);
        for (let k = 1; k < n; k += 1) {
            const at = start + k * period + jitter();
            push(at, positionAt(stroke, Math.min(at, end)), true);
        }
        const last = stroke.at(-1)!;
        push(start + n * period + jitter(), last, false);
    }
    if (frames.length > MAX_FRAMES) throw new RemoteDeviceError(`The gesture is too long (${frames.length} touch samples, at most ${MAX_FRAMES})`);
    if (lastT > MAX_TIMELINE_MS) throw new RemoteDeviceError(`The gesture is too long (${Math.round(lastT)} ms, at most ${MAX_TIMELINE_MS} ms)`);
    return frames;
}

function nonNegative(value: number): number {
    return Number.isFinite(value) && value > 0 ? value : 0;
}

/** The finger's position at `t` on a stroke's piecewise-linear path. */
function positionAt(stroke: readonly Keyframe[], t: number): { x: number; y: number } {
    if (t <= stroke[0].t) return { x: stroke[0].x, y: stroke[0].y };
    for (let i = 1; i < stroke.length; i += 1) {
        const b = stroke[i];
        if (t > b.t) continue;
        const a = stroke[i - 1];
        if (b.t === a.t) return { x: b.x, y: b.y };
        const u = (t - a.t) / (b.t - a.t);
        return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
    }
    const last = stroke.at(-1)!;
    return { x: last.x, y: last.y };
}

/** The total wait of actions that never touch the screen (moves and pauses only). */
function idleDurationMs(actions: readonly PointerAction[]): number {
    return actions.reduce((sum, action) => sum + (action.type === 'pause' || action.type === 'pointerMove' ? nonNegative(action.duration) : 0), 0);
}

// ---- xcrun devicectl ----

/** Runs one devicectl command and returns its JSON `result` (throws with devicectl's message on failure). */
export type DevicectlRunner = (args: string[]) => Promise<Record<string, unknown>>;

/**
 * The real runner: `xcrun devicectl <args> --json-output <tmp file> -q`, no
 * shell. devicectl writes the JSON document (with `error` on failure) even
 * when it exits non-zero.
 */
export function devicectlRunner({ timeoutMs = 30_000 }: { timeoutMs?: number } = {}): DevicectlRunner {
    return async (args) => {
        const directory = await mkdtemp(path.join(tmpdir(), 'devicectl-'));
        const output = path.join(directory, 'out.json');
        try {
            const failure = await new Promise<Error | undefined>((resolve) => {
                execFile('xcrun', ['devicectl', ...args, '--json-output', output, '-q'], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, _stdout, stderr) => {
                    resolve(error ? new Error(String(stderr).trim() || error.message) : undefined);
                });
            });
            let document: Record<string, unknown> | undefined;
            try {
                document = JSON.parse(await readFile(output, 'utf8')) as Record<string, unknown>;
            } catch {
                document = undefined;
            }
            return devicectlResult(document, failure);
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    };
}

/** The `result` of a devicectl JSON document, or an error with its message. */
export function devicectlResult(document: Record<string, unknown> | undefined, failure?: Error): Record<string, unknown> {
    const error = document?.error as { userInfo?: Record<string, { string?: string }> } | undefined;
    const outcome = (document?.info as { outcome?: string } | undefined)?.outcome;
    if (error || failure || outcome === 'failed' || !document?.result) {
        const info = error?.userInfo ?? {};
        const message = [info.NSLocalizedDescription?.string, info.NSLocalizedFailureReason?.string].filter(Boolean).join(' ')
            || failure?.message || 'devicectl returned no result';
        throw new RemoteDeviceError(`devicectl: ${message}`);
    }
    return document.result as Record<string, unknown>;
}

interface DevicectlProcess { executable?: string; processIdentifier?: number }
interface DevicectlApp { bundleIdentifier?: string; url?: string }

/** A file URL or path as a plain path without /private (iOS reports both /var and /private/var). */
function normalizePath(location: string): string {
    let value = location;
    if (value.startsWith('file://')) {
        try {
            value = decodeURIComponent(new URL(value).pathname);
        } catch {
            value = value.slice('file://'.length);
        }
    }
    return value.replace(/^\/private\//, '/');
}

/** Pids of the processes whose executable sits directly in the app bundle at `appUrl` (not its extensions). */
export function appProcessIds(processes: readonly DevicectlProcess[], appUrl: string): number[] {
    const bundle = normalizePath(appUrl).replace(/\/?$/, '/');
    return processes.filter((process) => {
        if (typeof process.executable !== 'string' || typeof process.processIdentifier !== 'number') return false;
        const executable = normalizePath(process.executable);
        return executable.startsWith(bundle) && !executable.slice(bundle.length).includes('/');
    }).map((process) => process.processIdentifier!);
}

// ---- the control ----

export interface CoreDeviceRemoteOptions {
    deviceUdid: string;
    /** The HID helper link (default: a RestartingHidLink that refuses phones below iOS 27). */
    link?: HidLinkHandle;
    devicectl?: DevicectlRunner;
    passcode?: string;
    passcodeKeypadLayout?: PasscodeKeypadLayout;
    /** Touch sample cadence and jitter (see TOUCH_SAMPLE_PERIOD_MS). */
    sampling?: TouchSampling;
    /** Live view frames per second (getMjpegStream). Default 3. */
    mjpegFps?: number;
    /** Where captureScreen / getLosslessScreenshot keep the last frame; null: nowhere. */
    lastFrames?: LastFrameStore | null;
    sleep?: (ms: number) => Promise<void>;
}

const LOCK_PRESS_MS = 120;
const DEFAULT_MJPEG_FPS = 3;
const MJPEG_BOUNDARY = 'BoundaryString';
const MJPEG_MAX_FAILURES = 3;
const TERMINATE_WAIT_MS = 3_000;

export class CoreDeviceRemoteControl implements PhoneControl {
    readonly deviceUdid: string;
    readonly link: HidLinkHandle;
    readonly passcode: string | undefined;
    readonly passcodeKeypadLayout: PasscodeKeypadLayout;
    private readonly devicectl: DevicectlRunner;
    private readonly sampling: TouchSampling;
    private readonly mjpegFps: number;
    private readonly lastFrames: LastFrameStore | null;
    private readonly sleep: (ms: number) => Promise<void>;
    private cachedScreenInfo: ScreenInfo | undefined;
    /**
     * The app this control last brought to the front (launch/activate/openUrl),
     * until Home, lock or terminating it. devicectl can't tell foreground from
     * background, so appState uses this to answer runningForeground.
     */
    private frontApp: string | undefined;

    constructor({
        deviceUdid,
        link,
        devicectl,
        passcode,
        passcodeKeypadLayout = coordinatesForProfile().passcodeKeypad,
        sampling = {},
        mjpegFps = DEFAULT_MJPEG_FPS,
        lastFrames,
        sleep,
    }: CoreDeviceRemoteOptions) {
        if (!deviceUdid) throw new RemoteDeviceError('CoreDevice control needs the phone\'s udid');
        this.deviceUdid = deviceUdid;
        this.link = link ?? new RestartingHidLink({ udid: deviceUdid });
        this.devicectl = devicectl ?? devicectlRunner();
        this.passcode = passcode;
        this.passcodeKeypadLayout = passcodeKeypadLayout;
        this.sampling = sampling;
        this.mjpegFps = mjpegFps > 0 ? mjpegFps : DEFAULT_MJPEG_FPS;
        this.lastFrames = lastFrames === undefined ? sharedLastFrameStore() : lastFrames;
        this.sleep = sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    }

    assertTarget(udid: string): void {
        if (udid !== this.deviceUdid) throw new RemoteDeviceError('Remote control is not configured for this device');
    }

    // ---- screen ----

    /** Points and scale from the phone's display info (portrait). No status bar size: CoreDevice doesn't report one. */
    async getScreenInfo(udid: string, options: { force?: boolean } = {}): Promise<ScreenInfo> {
        this.assertTarget(udid);
        if (this.cachedScreenInfo && !options.force) return this.cachedScreenInfo;
        const { display } = await this.link.info();
        const [width, height] = display?.pointSize ?? [];
        const scale = display?.pointScale;
        if (!(width! > 0) || !(height! > 0) || !(scale! > 0)) {
            throw new RemoteDeviceError('The phone did not report its display size over CoreDevice');
        }
        this.cachedScreenInfo = { screenSize: { width: Math.round(width!), height: Math.round(height!) }, scale: scale! };
        return this.cachedScreenInfo;
    }

    async getScreenshot(udid: string): Promise<Buffer> {
        this.assertTarget(udid);
        return this.screenshot();
    }

    /** A lossless PNG from the helper's DVT channel (there is no faster JPEG path), kept as the last frame. */
    async captureScreen(udid: string): Promise<Buffer> {
        this.assertTarget(udid);
        return this.recorded(await this.screenshot());
    }

    async getLosslessScreenshot(udid: string): Promise<Buffer> {
        this.assertTarget(udid);
        return this.recorded(await this.screenshot());
    }

    /**
     * A live view in WDA's MJPEG format (`multipart/x-mixed-replace;
     * boundary=BoundaryString`, JPEG parts with Content-Length) built from helper
     * screenshots at `mjpegFps`, until `signal` aborts or the reader cancels. The
     * first frame is taken before this returns, so a broken link throws here.
     */
    async getMjpegStream(udid: string, signal?: AbortSignal): Promise<Response> {
        this.assertTarget(udid);
        if (signal?.aborted) throw new RemoteDeviceError('The live view was closed before it started');
        const first = await this.jpegFrame();
        const intervalMs = 1000 / this.mjpegFps;
        const encoder = new TextEncoder();
        const part = (jpeg: Buffer): Uint8Array => Buffer.concat([
            encoder.encode(`--${MJPEG_BOUNDARY}\r\nContent-type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`),
            jpeg,
            encoder.encode('\r\n'),
        ]);
        let stopped = false;
        let wake: (() => void) | undefined;
        const stop = () => { stopped = true; wake?.(); };
        signal?.addEventListener('abort', stop, { once: true });
        const pause = (ms: number) => new Promise<void>((resolve) => {
            if (stopped) return resolve();
            const timer = setTimeout(() => { wake = undefined; resolve(); }, ms);
            wake = () => { clearTimeout(timer); wake = undefined; resolve(); };
        });
        let pending: Buffer | undefined = first;
        let nextAt = Date.now();
        let failures = 0;
        const body = new ReadableStream<Uint8Array>({
            pull: async (controller) => {
                for (;;) {
                    if (stopped) {
                        signal?.removeEventListener('abort', stop);
                        controller.close();
                        return;
                    }
                    if (pending) {
                        const jpeg = pending;
                        pending = undefined;
                        nextAt += intervalMs;
                        controller.enqueue(part(jpeg));
                        return;
                    }
                    await pause(Math.max(0, nextAt - Date.now()));
                    if (stopped) continue;
                    try {
                        pending = await this.jpegFrame();
                        failures = 0;
                    } catch (error) {
                        failures += 1;
                        if (failures >= MJPEG_MAX_FAILURES) {
                            signal?.removeEventListener('abort', stop);
                            controller.error(error);
                            return;
                        }
                        nextAt = Date.now() + intervalMs;
                    }
                }
            },
            cancel: () => stop(),
        });
        return new Response(body, { headers: { 'content-type': `multipart/x-mixed-replace; boundary=${MJPEG_BOUNDARY}` } });
    }

    private async screenshot(): Promise<Buffer> {
        try {
            return await this.link.screenshot();
        } catch (error) {
            throw asRemoteError(error);
        }
    }

    private async jpegFrame(): Promise<Buffer> {
        const png = await this.screenshot();
        return sharp(png).jpeg({ quality: 70 }).toBuffer();
    }

    private recorded(image: Buffer): Buffer {
        try {
            void this.lastFrames?.record(this.deviceUdid, image);
        } catch { /* keeping the last frame must never fail a capture */ }
        return image;
    }

    // ---- touch ----

    /** This phone's touch screen: each perform() is one helper timeline. */
    touch(udid: string): PhoneTouch {
        this.assertTarget(udid);
        return { udid, perform: (actions) => this.performPointerActions(actions) };
    }

    /** Plays one finger's pointer actions exactly as given (no validation, clamping or randomization), as WDA does. */
    private async performPointerActions(actions: readonly PointerAction[]): Promise<void> {
        const { screenSize } = await this.getScreenInfo(this.deviceUdid);
        if (!actions.some((action) => action.type === 'pointerDown')) {
            // Nothing touches the screen: only the waits remain.
            if (actions.some((action) => action.type === 'pointerUp')) pointerActionsToFrames(actions, screenSize, this.sampling);
            const idle = idleDurationMs(actions);
            if (idle > 0) await this.sleep(idle);
            return;
        }
        const frames = pointerActionsToFrames(actions, screenSize, this.sampling);
        try {
            await this.link.touch(frames);
        } catch (error) {
            throw asRemoteError(error);
        }
    }

    async performAction(udid: string, action: RemoteAction): Promise<void> {
        this.assertTarget(udid);
        switch (action.type) {
            case 'type': {
                const field = action.x !== undefined && action.y !== undefined ? { x: action.x, y: action.y } : undefined;
                await this.typeText(udid, action.text, { field, wpm: action.wpm, typoRate: action.typoRate });
                return;
            }
            case 'home':
                await this.pressHome();
                return;
            case 'unlock':
                await this.unlock(udid);
                return;
            case 'lock':
                await this.lock(udid);
                return;
            case 'wake':
                await this.wake();
                return;
            case 'volumeUp':
            case 'volumeDown':
                await this.button(action.type);
                return;
            default: {
                const screen = await this.getScreenInfo(udid);
                validateAction(action, screen.screenSize);
                const gesture = planTouchGesture(action, screen.screenSize);
                await this.performPointerActions(gesture.actions);
            }
        }
    }

    /**
     * Types like a person on the on-screen keyboard (typing.ts), exactly as WDA
     * does: keys read off lossless helper screenshots, every key a real HID tap,
     * and a word's taps played as one timeline. Never a HID keyboard (iOS would
     * hide the on-screen one).
     */
    async typeText(
        udid: string,
        text: string,
        options: { field?: { x: number; y: number }; wpm?: number; typoRate?: number } = {},
    ): Promise<TypingReport> {
        this.assertTarget(udid);
        if (typeof text !== 'string' || !text.length) throw new RemoteDeviceError('Enter some text to type');
        if (Array.from(text).length > MAX_TYPING_LENGTH) {
            throw new RemoteDeviceError(`Text is too long to type (max ${MAX_TYPING_LENGTH} characters)`);
        }
        const screen = await this.getScreenInfo(udid);
        if (options.field && !validatePoint(options.field.x, options.field.y, screen.screenSize)) {
            throw new RemoteDeviceError('Text field coordinates are outside the device screen');
        }
        try {
            const keyboard = new ScreenKeyboard({
                screenshot: () => this.getLosslessScreenshot(udid),
                scale: screen.scale,
                perform: (actions) => this.performPointerActions(actions),
                performSequence: async (actions) => {
                    await this.performPointerActions(actions);
                    return true;
                },
            });
            await keyboard.open(options.field);
            return await typeOnKeyboard(keyboard, text, { wpm: options.wpm, typoRate: options.typoRate });
        } catch (error) {
            throw asRemoteError(error);
        }
    }

    // ---- buttons and lock ----

    async isLocked(udid: string): Promise<boolean> {
        this.assertTarget(udid);
        try {
            return (await this.link.lockState()).locked;
        } catch (error) {
            throw asRemoteError(error);
        }
    }

    async unlock(udid: string): Promise<void> {
        this.assertTarget(udid);
        await unlockWithKeypad({
            isLocked: () => this.isLocked(udid),
            pressHome: () => this.button('home'),
            screenSize: async () => (await this.getScreenInfo(udid)).screenSize,
            perform: (actions) => this.performPointerActions(actions),
            sleep: this.sleep,
        }, this.passcode, this.passcodeKeypadLayout);
    }

    /** A short side-button press (a ~0.4 s hold would open Siri), checked through the lock state and pressed once more if it didn't take. */
    async lock(udid: string): Promise<void> {
        this.assertTarget(udid);
        if (await this.isLocked(udid)) return;
        this.frontApp = undefined;
        for (let press = 0; press < 2; press += 1) {
            await this.button('lock', LOCK_PRESS_MS);
            for (let check = 0; check < 6; check += 1) {
                await this.sleep(200);
                if (await this.isLocked(udid)) return;
            }
        }
        throw new RemoteDeviceError('Device did not lock after pressing the side button');
    }

    /**
     * Lights the screen without unlocking it, and never leaves an unlocked
     * phone's app: when the phone is unlocked (its screen is on, iOS locks it as
     * it goes dark) nothing is pressed; when it is locked, one Home press wakes
     * it onto the lock screen. (WDA presses Home either way, which sends an
     * unlocked phone to the Home Screen.)
     */
    private async wake(): Promise<void> {
        if (!(await this.isLocked(this.deviceUdid))) return;
        await this.button('home');
    }

    private async pressHome(): Promise<void> {
        this.frontApp = undefined;
        await this.button('home');
    }

    private async button(name: 'home' | 'lock' | 'volumeUp' | 'volumeDown', holdMs?: number): Promise<void> {
        try {
            await this.link.button(name, 'press', holdMs);
        } catch (error) {
            throw asRemoteError(error);
        }
    }

    // ---- apps (xcrun devicectl) ----

    openApp(udid: string, bundleId: string, options: AppSessionOptions): Promise<AppSession> {
        return openCoreDeviceAppSession(this, udid, bundleId, options);
    }

    /** Starts the app from cold: `devicectl device process launch --terminate-existing` (as XCTest's launch). */
    async launchApp(udid: string, bundleId: string): Promise<void> {
        this.assertTarget(udid);
        requireBundleId(bundleId);
        await this.devicectl(['device', 'process', 'launch', '--device', udid, '--terminate-existing', bundleId]);
        this.frontApp = bundleId;
    }

    /** Brings the app to the front without restarting it, launching it if it isn't running: a plain `devicectl device process launch`. */
    async activateApp(udid: string, bundleId: string): Promise<void> {
        this.assertTarget(udid);
        requireBundleId(bundleId);
        await this.devicectl(['device', 'process', 'launch', '--device', udid, bundleId]);
        this.frontApp = bundleId;
    }

    /** SIGTERMs the app's processes (`devicectl device process terminate --pid`) and waits until they are gone. False when it wasn't running. */
    async terminateApp(udid: string, bundleId: string): Promise<boolean> {
        this.assertTarget(udid);
        requireBundleId(bundleId);
        const pids = await this.appPids(bundleId);
        if (this.frontApp === bundleId) this.frontApp = undefined;
        if (!pids?.length) return false;
        for (const pid of pids) {
            try {
                await this.devicectl(['device', 'process', 'terminate', '--device', udid, '--pid', String(pid)]);
            } catch (error) {
                // It may have exited on its own in between.
                if (!/no such process/i.test(String((error as Error).message))) throw error;
            }
        }
        for (let waited = 0; waited < TERMINATE_WAIT_MS; waited += 250) {
            if (!(await this.appPids(bundleId))?.length) return true;
            await this.sleep(250);
        }
        throw new RemoteDeviceError(`${bundleId} is still running after terminating it`);
    }

    /**
     * What devicectl can tell: unknown (not installed), notRunning, or running.
     * It can't see foreground vs background, so a running app is
     * runningForeground when this control brought it to the front last (launch,
     * activate, openUrl) and nothing (Home, lock, terminate) has moved it since,
     * else runningBackground. An app the user or a tap opened reads as background.
     */
    async appState(udid: string, bundleId: string): Promise<AppState> {
        this.assertTarget(udid);
        requireBundleId(bundleId);
        const pids = await this.appPids(bundleId);
        if (pids === undefined) return AppState.unknown;
        if (!pids.length) return AppState.notRunning;
        return this.frontApp === bundleId ? AppState.runningForeground : AppState.runningBackground;
    }

    /**
     * Opens a URL through `devicectl device process launch --payload-url`, in
     * `bundleId` (brought to the front, not restarted). Without a bundle id an
     * http(s) URL opens in Safari; other schemes need the app's bundle id
     * (devicectl can't ask iOS which app handles them).
     */
    async openUrl(udid: string, url: string, options: { bundleId?: string } = {}): Promise<void> {
        this.assertTarget(udid);
        if (!url) throw new RemoteDeviceError('A URL is required');
        let bundleId = options.bundleId;
        if (!bundleId) {
            if (!/^https?:/i.test(url)) throw new RemoteDeviceError('Opening this URL over CoreDevice needs the bundle id of the app that handles it');
            bundleId = 'com.apple.mobilesafari';
        }
        await this.devicectl(['device', 'process', 'launch', '--device', udid, '--payload-url', url, bundleId]);
        this.frontApp = bundleId;
    }

    /** Pids of the app's main process(es); undefined when it is not installed. */
    private async appPids(bundleId: string): Promise<number[] | undefined> {
        const [apps, processes] = await Promise.all([
            this.devicectl(['device', 'info', 'apps', '--device', this.deviceUdid, '--include-default-apps', '--bundle-id', bundleId]),
            this.devicectl(['device', 'info', 'processes', '--device', this.deviceUdid]),
        ]);
        const app = ((apps.apps as DevicectlApp[] | undefined) ?? []).find((entry) => entry.bundleIdentifier === bundleId);
        if (!app?.url) return undefined;
        return appProcessIds((processes.runningProcesses as DevicectlProcess[] | undefined) ?? [], app.url);
    }

    /** Stops the HID helper. */
    close(): void {
        this.link.close();
    }
}

/** One app opened for automation on a CoreDevice phone: alive while its process runs. */
export class CoreDeviceAppSession implements AppSession {
    private closed = false;

    constructor(
        readonly remote: CoreDeviceRemoteControl,
        readonly udid: string,
        readonly bundleId: string,
        readonly terminateOnClose: boolean,
    ) {}

    async isAlive(): Promise<boolean> {
        if (this.closed) return false;
        const state = await this.remote.appState(this.udid, this.bundleId);
        return state !== AppState.notRunning && state !== AppState.unknown;
    }

    activate(): Promise<void> {
        return this.remote.activateApp(this.udid, this.bundleId);
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        if (this.terminateOnClose) await this.remote.terminateApp(this.udid, this.bundleId);
    }
}

/** launch: relaunch from cold; otherwise bring it to the front (launching it if needed; a no-op for the app already in front). */
export async function openCoreDeviceAppSession(
    remote: CoreDeviceRemoteControl,
    udid: string,
    bundleId: string,
    { launch, terminateOnClose = launch }: AppSessionOptions,
): Promise<CoreDeviceAppSession> {
    remote.assertTarget(udid);
    if (launch) await remote.launchApp(udid, bundleId);
    else await remote.activateApp(udid, bundleId);
    return new CoreDeviceAppSession(remote, udid, bundleId, terminateOnClose);
}

function requireBundleId(bundleId: string): void {
    if (!bundleId) throw new RemoteDeviceError('A bundle id is required');
}

function asRemoteError(error: unknown): RemoteDeviceError {
    if (error instanceof RemoteDeviceError) return error;
    return new RemoteDeviceError(error instanceof Error ? error.message : String(error), { cause: error });
}
