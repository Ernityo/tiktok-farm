// Hands of an iOS 27+ phone driven over the USB cable through CoreDevice,
// without WebDriverAgent: pointer actions become device helper touch timelines
// (120 Hz samples with jitter), buttons and lock state go through the helper
// (helper/device-helper-link.ts), apps through devicectl (apps/devicectl.ts).
// Gesture planning is not here (gestures.ts, humanize.ts).

import { DevicectlApps, type DevicectlRunner } from '../apps/devicectl.js';
import { openDevicectlAppSession } from '../apps/devicectl-app-session.js';
import { iosMajor, MIN_COREDEVICE_IOS_MAJOR, pointToHid, type DeviceHelperHandle, type HidFrame } from '../helper/device-helper-link.js';
import type { PointerAction, Random } from '../humanize.js';
import {
    RemoteDeviceError,
    type AppSession,
    type AppSessionOptions,
    type AppState,
    type Hands,
    type PhoneButton,
    type ScreenInfo,
    type ScreenOcclusion,
    type ScreenSize,
} from '../phone.js';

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
/** What the helper accepts (device_helper.py MAX_FRAMES / MAX_TIMELINE_MS). */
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

// ---- the hands ----

/** How long the side button is held to lock (a ~0.4 s hold would open Siri). */
const LOCK_PRESS_MS = 120;

/** The part of the device helper link the hands use. */
export type HandsLink = Pick<DeviceHelperHandle, 'touch' | 'button' | 'lockState' | 'info'>;

export interface CoreDeviceHandsOptions {
    udid: string;
    /** The device helper link (the phone's eyes use the same one). */
    link: HandsLink;
    /** Apps over devicectl. Default: a DevicectlApps built from `devicectl`. */
    apps?: DevicectlApps;
    /** Tests: a fake devicectl runner (then there is no DVT kill fallback). */
    devicectl?: DevicectlRunner;
    /** Touch sample cadence and jitter (see TOUCH_SAMPLE_PERIOD_MS). */
    sampling?: TouchSampling;
    sleep?: (ms: number) => Promise<void>;
}

export class CoreDeviceHands implements Hands {
    readonly can = { buttons: true, lockState: true, unlock: true };
    readonly limits = {};
    readonly udid: string;
    readonly link: HandsLink;
    readonly apps: DevicectlApps;
    private readonly sampling: TouchSampling;
    private readonly sleep: (ms: number) => Promise<void>;
    private cachedScreenInfo: ScreenInfo | undefined;

    constructor({ udid, link, apps, devicectl, sampling = {}, sleep }: CoreDeviceHandsOptions) {
        this.udid = udid;
        this.link = link;
        this.sampling = sampling;
        this.sleep = sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
        this.apps = apps ?? new DevicectlApps(udid, { run: devicectl, sleep: this.sleep });
    }

    /** Points and scale from the phone's display info (portrait). No status bar size: CoreDevice doesn't report one. */
    async screenInfo(options: { force?: boolean } = {}): Promise<ScreenInfo> {
        if (this.cachedScreenInfo && !options.force) return this.cachedScreenInfo;
        const { display, productVersion } = await this.link.info();
        const major = iosMajor(productVersion);
        if (major === undefined || major < MIN_COREDEVICE_IOS_MAJOR) {
            // Touch without a media stream is only verified from iOS 27 (and the stream would set isCaptured).
            throw new RemoteDeviceError(`CoreDevice control needs iOS ${MIN_COREDEVICE_IOS_MAJOR}+, phone ${this.udid} runs ${productVersion ?? 'an unknown version'}`);
        }
        const [width, height] = display?.pointSize ?? [];
        const scale = display?.pointScale;
        if (!(width! > 0) || !(height! > 0) || !(scale! > 0)) {
            throw new RemoteDeviceError('The phone did not report its display size over CoreDevice');
        }
        this.cachedScreenInfo = { screenSize: { width: Math.round(width!), height: Math.round(height!) }, scale: scale! };
        return this.cachedScreenInfo;
    }

    /** Plays one finger's pointer actions exactly as given (no validation, clamping or randomization), as one helper timeline. */
    async perform(actions: readonly PointerAction[]): Promise<void> {
        const { screenSize } = await this.screenInfo();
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

    /** Several taps are one timeline with gaps, so this always works. */
    async performTapSequence(actions: readonly PointerAction[]): Promise<boolean> {
        await this.perform(actions);
        return true;
    }

    /** Nothing of these hands is drawn on the screen. */
    occlusion(): ScreenOcclusion[] {
        return [];
    }

    /**
     * One button press. Home and lock move the front app away (appState then
     * answers runningBackground), except Home on a locked phone: that only
     * wakes the screen or asks for the passcode. The lock press is short
     * (LOCK_PRESS_MS).
     */
    async button(name: PhoneButton): Promise<void> {
        if (name === 'lock' || (name === 'home' && !(await this.isLocked()))) this.apps.leftFront();
        await this.pressButton(name, name === 'lock' ? LOCK_PRESS_MS : undefined);
    }

    /** The Home button leaves an app on this backend. */
    goHome(): Promise<void> {
        return this.button('home');
    }

    /** A raw button press that leaves the front-app record alone (Home on the lock screen: wake, unlock). */
    async pressButton(name: PhoneButton, holdMs?: number): Promise<void> {
        try {
            await this.link.button(name, 'press', holdMs);
        } catch (error) {
            throw asRemoteError(error);
        }
    }

    async isLocked(): Promise<boolean> {
        try {
            return (await this.link.lockState()).locked;
        } catch (error) {
            throw asRemoteError(error);
        }
    }

    // ---- apps (devicectl) ----

    openApp(bundleId: string, options: AppSessionOptions): Promise<AppSession> {
        return openDevicectlAppSession(this, this.udid, bundleId, options);
    }

    /** Starts the app from cold (as XCTest's launch). */
    launchApp(bundleId: string): Promise<void> {
        return this.app(() => this.apps.launchApp(bundleId));
    }

    /** Brings the app to the front without restarting it, launching it if it isn't running. */
    activateApp(bundleId: string): Promise<void> {
        return this.app(() => this.apps.activateApp(bundleId));
    }

    /** Closes the app and waits until its process is gone. False when it wasn't running. */
    terminateApp(bundleId: string): Promise<boolean> {
        return this.app(() => this.apps.terminateApp(bundleId));
    }

    /** See DevicectlApps.appState: devicectl can't see foreground vs background. */
    appState(bundleId: string): Promise<AppState> {
        return this.app(() => this.apps.appState(bundleId));
    }

    /** Opens a URL in `bundleId`; an http(s) URL without one opens in Safari. */
    openUrl(url: string, options: { bundleId?: string } = {}): Promise<void> {
        return this.app(() => this.apps.openUrl(url, options));
    }

    private async app<T>(run: () => Promise<T>): Promise<T> {
        try {
            return await run();
        } catch (error) {
            throw asRemoteError(error);
        }
    }
}

function asRemoteError(error: unknown): RemoteDeviceError {
    if (error instanceof RemoteDeviceError) return error;
    return new RemoteDeviceError(error instanceof Error ? error.message : String(error), { cause: error });
}
