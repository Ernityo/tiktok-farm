import { existsSync } from 'node:fs';

import { coordinatesForProfile } from './coordinates.js';
import { defaultPymobiledevice3Python } from './dvt-capture.js';
import { humanSwipe, humanTap, pathFromActions, type PointerAction, type Random } from './humanize.js';
import type { AppSession, AppSessionOptions, PhoneControl } from './phone-control.js';
import { ScreenCapture, type DvtOption, type ScreenCaptureSource } from './screen-capture.js';
import { ScreenKeyboard } from './screen-keyboard.js';
import { MAX_TYPING_LENGTH, typeOnKeyboard, type TypingReport } from './typing.js';
import { openAppSession } from './wda-app-session.js';

const DEFAULT_TIMEOUT_MS = 10_000;
// IOHID consumer page / Power usage: the side (lock) button.
const HID_CONSUMER_PAGE = 0x0c;
const HID_POWER_USAGE = 0x30;
const SIDE_BUTTON_PRESS_S = 0.15;

export interface ScreenSize {
    width: number;
    height: number;
}

export interface ScreenInfo {
    screenSize: ScreenSize;
    scale: number;
    statusBarSize?: ScreenSize;
}

export type RemoteAction =
    // `humanize`: vary press length and add a tiny finger roll; the point
    // itself is kept (a mouse click is already imprecise).
    | { type: 'tap'; x: number; y: number; humanize?: boolean }
    | { type: 'home' }
    | { type: 'lock' }
    | { type: 'wake' }
    | { type: 'unlock' }
    | { type: 'volumeUp' }
    | { type: 'volumeDown' }
    // Type text by tapping each key on the on-screen keyboard, with human
    // timing (see typing.ts). Opens the keyboard first if needed: by tapping
    // (x, y) when given, else the first text field on screen.
    | { type: 'type'; text: string; x?: number; y?: number; wpm?: number; typoRate?: number }
    | {
        type: 'swipe';
        startX: number;
        startY: number;
        endX: number;
        endY: number;
        durationMs: number;
        // 'path': keep the given endpoints and duration but follow a curved,
        // variable-speed trajectory. 'full': also randomize endpoints and
        // duration. Omitted: exact straight-line swipe (calibration, plugins).
        humanize?: 'path' | 'full';
    };

/** A point the finger passed through, `t` ms after touch-down. */
export interface TouchPathPoint { x: number; y: number; t: number }

/** What a tap or swipe actually does on screen (after any randomization). */
export type TouchEvent =
    | { type: 'tap'; x: number; y: number }
    | {
        type: 'swipe'; startX: number; startY: number; endX: number; endY: number; durationMs: number;
        /** The real trajectory (curved path, variable speed). */
        path?: TouchPathPoint[];
    };

export interface PasscodeKeypadLayout {
    // x for columns [1,4,7/0], [2,5,8], [3,6,9]
    columnX: [number, number, number];
    // y for rows [1,2,3], [4,5,6], [7,8,9], [0]
    rowY: [number, number, number, number];
}

// Standard iOS numeric keypad: 1-9 in a 3x3 grid, 0 centered beneath it.
// Row spacing may vary by device profile, so rows are stored explicitly.
export function passcodeDigitPoint(digit: number, layout: PasscodeKeypadLayout): { x: number; y: number } {
    if (digit === 0) {
        return { x: layout.columnX[1], y: layout.rowY[3] };
    }
    const index = digit - 1;
    return {
        x: layout.columnX[index % 3],
        y: layout.rowY[Math.floor(index / 3)],
    };
}

interface WdaPayload<T> {
    value: T;
}

interface W3cActionItem {
    type: 'pointerMove' | 'pointerDown' | 'pointerUp' | 'pause';
    duration?: number;
    x?: number;
    y?: number;
    origin?: 'viewport';
    button?: number;
    pressure?: number;
}

interface W3cPointerSource {
    type: 'pointer';
    id: string;
    parameters: { pointerType: 'touch' };
    actions: W3cActionItem[];
}

export interface RemoteControl {
    getScreenInfo(udid: string): Promise<ScreenInfo>;
    getScreenshot(udid: string): Promise<Buffer>;
    /** The screen now, full resolution: an MJPEG frame (JPEG), else /screenshot (PNG). See screen-capture.ts. */
    captureScreen(udid: string): Promise<Buffer>;
    /** `signal` should be tied to the client request so the upstream device stream closes when the viewer leaves. */
    getMjpegStream(udid: string, signal?: AbortSignal): Promise<Response>;
    performAction(udid: string, action: RemoteAction): Promise<void>;
    isLocked(udid: string): Promise<boolean>;
    /** Drop any cached client for this device so its next use re-reads devices.json. */
    forget?(udid: string): void;
}

export class RemoteDeviceError extends Error {
    /** WDA's HTTP status, when WDA answered with an error (unset when it couldn't be reached). */
    status?: number;
}

/** XCUIApplicationState, as WDA's /wda/apps/state answers it. */
export const AppState = {
    unknown: 0,
    notRunning: 1,
    runningBackgroundSuspended: 2,
    runningBackground: 3,
    runningForeground: 4,
} as const;
export type AppState = typeof AppState[keyof typeof AppState];

/**
 * A phone's touch screen as automation sees it: `perform` plays one
 * finger's pointer actions on the device (WDA: straight through its
 * coordinate route). Get one from PhoneControl.touch(udid).
 */
export interface PhoneTouch {
    readonly udid: string;
    perform(actions: readonly PointerAction[]): Promise<void>;
}

const HEADER_END = Buffer.from('\r\n\r\n');

/**
 * The first part of WDA's multipart MJPEG body:
 * `--BoundaryString\r\nContent-type: image/jpeg\r\nContent-Length: N\r\n\r\n<N bytes>`.
 */
async function readFirstJpeg(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<Buffer> {
    let buffered = Buffer.alloc(0);
    let start = -1;
    let length = -1;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) throw new RemoteDeviceError('WDA video stream ended before a full frame');
        buffered = Buffer.concat([buffered, value]);
        if (start < 0) {
            const end = buffered.indexOf(HEADER_END);
            if (end < 0) continue;
            const match = /content-length:\s*(\d+)/i.exec(buffered.subarray(0, end).toString('latin1'));
            if (!match) throw new RemoteDeviceError('WDA video frame has no Content-Length');
            start = end + HEADER_END.length;
            length = Number(match[1]);
        }
        if (buffered.length >= start + length) return Buffer.from(buffered.subarray(start, start + length));
    }
}

function resolveCaptureSource(explicit?: ScreenCaptureSource): ScreenCaptureSource {
    if (explicit) return explicit;
    return process.env.CAPTURE_SOURCE?.trim().toLowerCase() === 'dvt' ? 'dvt' : 'auto';
}

function resolveDvtOption(
    explicit: DvtOption | boolean | undefined,
    captureSource: ScreenCaptureSource,
    usingDefaultFetch: boolean,
): DvtOption | undefined {
    if (explicit === false) return undefined;
    if (explicit === true) return {};
    if (explicit !== undefined) return explicit;
    if (captureSource === 'dvt') return {};
    const env = process.env.DVT_SCREENSHOTS?.trim().toLowerCase();
    if (env === '0' || env === 'false' || env === 'off') return undefined;
    if (env === '1' || env === 'true' || env === 'on') return {};
    // In live runs (real fetch, not a unit-test mock), route lossless screenshots
    // through CoreDevice/DVT whenever pymobiledevice3's interpreter is installed.
    return usingDefaultFetch && existsSync(defaultPymobiledevice3Python()) ? {} : undefined;
}

export class WdaRemoteControl implements PhoneControl {
    readonly wdaUrl: string;
    readonly mjpegUrl: string;
    readonly deviceUdid: string | undefined;
    readonly fetch: typeof fetch;
    readonly timeoutMs: number;
    readonly passcode: string | undefined;
    readonly passcodeKeypadLayout: PasscodeKeypadLayout;
    readonly captureSource: ScreenCaptureSource;
    private readonly dvtOption: DvtOption | undefined;
    private cachedScreenInfo: ScreenInfo | undefined;

    constructor({
        wdaUrl = process.env.WDA_URL ?? 'http://127.0.0.1:8100',
        mjpegUrl = process.env.MJPEG_URL ?? 'http://127.0.0.1:9100',
        deviceUdid = process.env.IOS_UDID,
        fetchImpl = fetch,
        timeoutMs = DEFAULT_TIMEOUT_MS,
        passcode = process.env.IOS_PASSCODE,
        passcodeKeypadLayout = coordinatesForProfile().passcodeKeypad,
        captureSource,
        dvt,
    }: {
        wdaUrl?: string;
        mjpegUrl?: string;
        deviceUdid?: string;
        fetchImpl?: typeof fetch;
        timeoutMs?: number;
        passcode?: string;
        passcodeKeypadLayout?: PasscodeKeypadLayout;
        captureSource?: ScreenCaptureSource;
        dvt?: DvtOption | boolean;
    } = {}) {
        this.wdaUrl = wdaUrl.replace(/\/$/, '');
        this.mjpegUrl = mjpegUrl.replace(/\/$/, '');
        this.deviceUdid = deviceUdid;
        this.fetch = fetchImpl;
        this.timeoutMs = timeoutMs;
        this.passcode = passcode;
        this.passcodeKeypadLayout = passcodeKeypadLayout;
        this.captureSource = resolveCaptureSource(captureSource);
        this.dvtOption = resolveDvtOption(dvt, this.captureSource, fetchImpl === fetch);
    }

    assertTarget(udid: string): void {
        if (!this.deviceUdid || udid !== this.deviceUdid) {
            throw new RemoteDeviceError('Remote control is not configured for this device');
        }
    }

    async request(pathname: string, options: RequestInit = {}): Promise<Response> {
        // WDA answers a bodyless POST with an empty 400, so give command
        // endpoints like /wda/homescreen and /wda/lock an empty JSON object.
        if (options.method === 'POST' && options.body === undefined) {
            options = { ...options, headers: { 'content-type': 'application/json', ...options.headers }, body: '{}' };
        }
        let response: Response;
        try {
            response = await this.fetch(`${this.wdaUrl}${pathname}`, {
                ...options,
                signal: AbortSignal.timeout(this.timeoutMs),
            });
        } catch (error) {
            // Keep the cause: Node's fetch only says "fetch failed", the
            // ECONNREFUSED of a closed port forward is in error.cause.
            throw new RemoteDeviceError(`WebDriverAgent is unavailable: ${errorMessage(error)}`, { cause: error });
        }
        if (!response.ok) {
            const detail = await response.text();
            const error = new RemoteDeviceError(`WebDriverAgent returned ${response.status}${detail ? `: ${detail}` : ''}`);
            error.status = response.status;
            throw error;
        }
        return response;
    }

    async getScreenInfo(udid: string, options: { force?: boolean } = {}): Promise<ScreenInfo> {
        this.assertTarget(udid);
        if (this.cachedScreenInfo && !options.force) return this.cachedScreenInfo;
        const response = await this.request('/wda/screen');
        const payload = await response.json() as WdaPayload<ScreenInfo>;
        this.cachedScreenInfo = payload.value;
        return payload.value;
    }

    async getScreenshot(udid: string): Promise<Buffer> {
        this.assertTarget(udid);
        const response = await this.request('/screenshot');
        const payload = await response.json() as WdaPayload<unknown>;
        if (typeof payload.value !== 'string') {
            throw new RemoteDeviceError('WebDriverAgent returned an invalid screenshot');
        }
        return Buffer.from(payload.value, 'base64');
    }

    /**
     * One JPEG off WDA's MJPEG server: connect, read the first frame, disconnect.
     * WDA only captures while a client is connected, so the frame was taken
     * after this call started (unless another viewer, e.g. the dashboard's live
     * view, was already connected: then it can be up to one frame older). It skips
     * the PNG re-encode and base64 of /screenshot.
     */
    async getStreamFrame(udid: string, timeoutMs = this.timeoutMs): Promise<Buffer> {
        this.assertTarget(udid);
        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(new RemoteDeviceError(`No MJPEG frame within ${timeoutMs} ms`)), timeoutMs);
        try {
            let response: Response;
            try {
                response = await this.fetch(`${this.mjpegUrl}/`, { signal: abort.signal });
            } catch (error) {
                throw new RemoteDeviceError(`WDA video stream is unavailable: ${errorMessage(error)}`);
            }
            if (!response.ok || !response.body) throw new RemoteDeviceError(`WDA video stream returned ${response.status}`);
            const reader = response.body.getReader();
            try {
                return await readFirstJpeg(reader);
            } catch (error) {
                throw error instanceof RemoteDeviceError ? error : new RemoteDeviceError(`WDA video stream broke: ${errorMessage(error)}`);
            }
        } finally {
            clearTimeout(timer);
            abort.abort();
        }
    }

    private screenCapture: ScreenCapture | undefined;

    private ensureScreenCapture(udid: string): ScreenCapture {
        this.screenCapture ??= new ScreenCapture(this, udid, {
            source: this.captureSource,
            dvt: this.dvtOption,
        });
        return this.screenCapture;
    }

    /**
     * The screen now, full resolution: in 'auto' mode one MJPEG frame (JPEG)
     * with lossless fallback (DVT when enabled, else WDA /screenshot); in
     * 'dvt' mode always a lossless PNG over CoreDevice/DVT.
     */
    captureScreen(udid: string): Promise<Buffer> {
        this.assertTarget(udid);
        return this.ensureScreenCapture(udid).grab();
    }

    /**
     * Full-resolution lossless PNG: routes through CoreDevice/DVT when enabled,
     * otherwise WDA /screenshot. Used where lossless pixels matter (e.g.
     * on-screen keyboard matching).
     */
    getLosslessScreenshot(udid: string): Promise<Buffer> {
        this.assertTarget(udid);
        if (!this.dvtOption) return this.getScreenshot(udid);
        return this.ensureScreenCapture(udid).grabLossless();
    }

    /** Release any background helpers (such as the persistent DVT screenshot process). */
    close(): void {
        this.screenCapture?.close();
        this.screenCapture = undefined;
    }

    async getMjpegStream(udid: string, signal?: AbortSignal): Promise<Response> {
        this.assertTarget(udid);
        // A connect deadline for the handshake, then hand the stream over to the
        // caller's signal so it lives exactly as long as the client stays connected.
        const connect = new AbortController();
        const timer = setTimeout(() => connect.abort(new RemoteDeviceError('WDA video stream did not connect in time')), this.timeoutMs);
        const combined = signal ? AbortSignal.any([signal, connect.signal]) : connect.signal;
        let response: Response;
        try {
            response = await this.fetch(`${this.mjpegUrl}/`, { signal: combined });
        } catch (error) {
            throw new RemoteDeviceError(`WDA video stream is unavailable: ${errorMessage(error)}`);
        } finally {
            clearTimeout(timer);
        }
        if (!response.ok || !response.body) {
            throw new RemoteDeviceError(`WDA video stream returned ${response.status}`);
        }
        return response;
    }

    async isLocked(udid: string): Promise<boolean> {
        this.assertTarget(udid);
        const response = await this.request('/wda/locked');
        const payload = await response.json() as WdaPayload<boolean>;
        return payload.value;
    }

    async unlock(udid: string): Promise<void> {
        this.assertTarget(udid);
        await unlockWithKeypad({
            isLocked: () => this.isLocked(udid),
            pressHome: () => this.pressHome(),
            screenSize: async () => (await this.getScreenInfo(udid)).screenSize,
            perform: (actions) => this.performPointerActions(actions),
        }, this.passcode, this.passcodeKeypadLayout);
    }

    async lock(udid: string): Promise<void> {
        this.assertTarget(udid);
        if (await this.isLocked(udid)) return;
        // WDA's /wda/lock calls XCTest's pressLockButton, which iOS ignores
        // (it times out waiting for the lock). A synthesized side-button press
        // works, as long as it is held long enough: 0.05s is ignored, 0.15s
        // locks. The IOHID route needs a session, so reuse the running one
        // (an app session, say) rather than replacing it, else open a
        // short-lived one.
        const locked = await this.withSession(async (sessionId) => {
            // The first IOHID event on a freshly opened session is sometimes
            // dropped, so press a second time if the first one didn't take.
            // A late-landing first press just leaves the second one waking
            // the (still locked) screen.
            for (let press = 0; press < 2; press += 1) {
                await this.postJson(`/session/${sessionId}/wda/performIoHidEvent`, {
                    page: HID_CONSUMER_PAGE, usage: HID_POWER_USAGE, duration: SIDE_BUTTON_PRESS_S,
                });
                for (let check = 0; check < 6; check += 1) {
                    await sleep(200);
                    if (await this.isLocked(udid)) return true;
                }
            }
            return false;
        });
        if (locked) return;
        throw new RemoteDeviceError('Device did not lock after pressing the side button');
    }

    /**
     * Sets WDA settings (e.g. the MJPEG quality), through the running session
     * or a short-lived one. The MJPEG ones are process-wide in WDA, so they
     * outlive that session.
     */
    async updateSettings(udid: string, settings: Record<string, unknown>): Promise<void> {
        this.assertTarget(udid);
        await this.withSession((sessionId) => this.setSessionSettings(sessionId, settings));
    }

    /** WDA's current settings, through the running session or a short-lived one. */
    async getSettings(udid: string): Promise<Record<string, unknown>> {
        this.assertTarget(udid);
        return this.withSession((sessionId) => this.sessionSettings(sessionId));
    }

    /** Sets WDA settings on one session (POST /session/:id/appium/settings: WDA's own route, no Appium involved). */
    async setSessionSettings(sessionId: string, settings: Record<string, unknown>): Promise<void> {
        await this.postJson(`/session/${sessionId}/appium/settings`, { settings });
    }

    /** WDA's settings as one session sees them (GET /session/:id/appium/settings). */
    async sessionSettings(sessionId: string): Promise<Record<string, unknown>> {
        const payload = await (await this.request(`/session/${sessionId}/appium/settings`)).json() as WdaPayload<Record<string, unknown>>;
        return payload.value;
    }

    /** The id of the session WDA has open now (it keeps at most one), if any. */
    async activeSessionId(): Promise<string | undefined> {
        const status = await (await this.request('/status')).json() as { sessionId?: string | null };
        return status.sessionId ?? undefined;
    }

    /**
     * Opens a WDA session (POST /session). WDA keeps one session: opening one
     * ends the session open before it (terminating its app if that session
     * was opened with shouldTerminateApp). `capabilities` are WDA's own
     * (bundleId, forceAppLaunch, shouldTerminateApp, ...: see
     * WebDriverAgentLib/Utilities/FBCapabilities.m); with a bundleId, WDA
     * launches or activates that app before answering. See wda-app-session.ts.
     */
    async createSession(capabilities: Record<string, unknown> = {}): Promise<string> {
        const response = await this.postJson('/session', { capabilities: { firstMatch: [capabilities], alwaysMatch: {} } });
        const payload = await response.json() as { sessionId?: string; value?: { sessionId?: string } };
        const sessionId = payload.sessionId ?? payload.value?.sessionId;
        if (!sessionId) throw new RemoteDeviceError('WebDriverAgent did not return a session id');
        return sessionId;
    }

    /** Ends a WDA session (DELETE /session/:id); WDA closes its app when it was opened with shouldTerminateApp. */
    async deleteSession(sessionId: string): Promise<void> {
        await this.request(`/session/${sessionId}`, { method: 'DELETE' });
    }

    /** False once WDA no longer has this session (another one replaced it, or WDA restarted). */
    async isSessionAlive(sessionId: string): Promise<boolean> {
        try {
            await this.request(`/session/${sessionId}`);
            return true;
        } catch (error) {
            // An unreachable WDA is not "session ended": let the caller see it.
            if (error instanceof RemoteDeviceError && error.status !== undefined) return false;
            throw error;
        }
    }

    /**
     * Runs `use` with a WDA session: the one open now (never replaced, so an
     * app session another process holds keeps going), else a short-lived one
     * without an app that is deleted afterwards (deleting it closes nothing).
     */
    async withSession<T>(use: (sessionId: string) => Promise<T>): Promise<T> {
        const running = await this.activeSessionId();
        const sessionId = running ?? await this.createSession();
        try {
            return await use(sessionId);
        } finally {
            if (!running) await this.deleteSession(sessionId).catch(() => {});
        }
    }

    /** Opens a WDA session on `bundleId` (see wda-app-session.ts). */
    openApp(udid: string, bundleId: string, options: AppSessionOptions): Promise<AppSession> {
        return openAppSession(this, udid, bundleId, options);
    }

    /**
     * Launches an app (POST /session/:id/wda/apps/launch). XCTest relaunches
     * it from cold when it is already running. Pass `sessionId` to use a
     * session you hold; otherwise the running or a short-lived one.
     */
    async launchApp(udid: string, bundleId: string, sessionId?: string): Promise<void> {
        await this.appCommand(udid, 'launch', bundleId, sessionId);
    }

    /** Brings an app to the front, launching it if it isn't running (POST /session/:id/wda/apps/activate). */
    async activateApp(udid: string, bundleId: string, sessionId?: string): Promise<void> {
        await this.appCommand(udid, 'activate', bundleId, sessionId);
    }

    /** Closes an app (POST /session/:id/wda/apps/terminate). False when it wasn't running. */
    async terminateApp(udid: string, bundleId: string, sessionId?: string): Promise<boolean> {
        return await this.appCommand(udid, 'terminate', bundleId, sessionId) === true;
    }

    /** XCUIApplicationState of an app (POST /session/:id/wda/apps/state). */
    async appState(udid: string, bundleId: string, sessionId?: string): Promise<AppState> {
        const value = await this.appCommand(udid, 'state', bundleId, sessionId);
        if (typeof value !== 'number') throw new RemoteDeviceError(`WebDriverAgent returned an invalid app state: ${JSON.stringify(value)}`);
        return value as AppState;
    }

    /**
     * Opens a URL (a deep link, say) on the phone (POST /session/:id/url).
     * With `bundleId`, iOS opens it in that app.
     */
    async openUrl(udid: string, url: string, options: { bundleId?: string; sessionId?: string } = {}): Promise<void> {
        this.assertTarget(udid);
        const body = { url, ...(options.bundleId ? { bundleId: options.bundleId } : {}) };
        await this.inSession(options.sessionId, (sessionId) => this.postJson(`/session/${sessionId}/url`, body));
    }

    private async appCommand(udid: string, command: 'launch' | 'activate' | 'terminate' | 'state', bundleId: string, sessionId?: string): Promise<unknown> {
        this.assertTarget(udid);
        if (!bundleId) throw new RemoteDeviceError('A bundle id is required');
        return this.inSession(sessionId, async (id) => {
            const payload = await (await this.postJson(`/session/${id}/wda/apps/${command}`, { bundleId })).json() as WdaPayload<unknown>;
            return payload.value;
        });
    }

    private inSession<T>(sessionId: string | undefined, use: (sessionId: string) => Promise<T>): Promise<T> {
        return sessionId ? use(sessionId) : this.withSession(use);
    }

    private postJson(pathname: string, body: unknown): Promise<Response> {
        return this.request(pathname, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        });
    }

    private async pressHome(): Promise<void> {
        await this.request('/wda/pressButton', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'home' }),
        });
    }

    /**
     * Types `text` on the phone like a person: opens the keyboard if needed,
     * then taps every key with realistic rhythm. The keyboard is read off
     * screenshots and matched against reference keyboards (screen-keyboard.ts);
     * one that matches none throws (KeyboardLayoutMismatch's message) before
     * anything is typed on it.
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
        if (options.field) {
            const screen = this.cachedScreenInfo ?? await this.getScreenInfo(udid);
            if (!validatePoint(options.field.x, options.field.y, screen.screenSize)) {
                throw new RemoteDeviceError('Text field coordinates are outside the device screen');
            }
        }
        try {
            const { scale } = this.cachedScreenInfo ?? await this.getScreenInfo(udid);
            const keyboard = new ScreenKeyboard({
                // Lossless PNG (CoreDevice/DVT when enabled, else WDA /screenshot): keys must match PNG references without JPEG artefacts.
                screenshot: () => this.getLosslessScreenshot(udid),
                scale,
                perform: (actions) => this.performPointerActions(actions),
                performSequence: (actions) => this.performKeySequence(actions),
            });
            await keyboard.open(options.field);
            return await typeOnKeyboard(keyboard, text, { wpm: options.wpm, typoRate: options.typoRate });
        } catch (error) {
            if (error instanceof RemoteDeviceError) throw error;
            throw new RemoteDeviceError(errorMessage(error));
        }
    }

    /**
     * Plays one finger's pointer actions on WDA's patched coordinate route
     * (Patches/appium-webdriveragent-8.9.1-absolute-touch.patch), exactly as
     * given: no validation, clamping or randomization here. Coordinate
     * actions skip XCTest's application-element lookup, which can hang on
     * TikTok's continuously updating feed.
     */
    private async performPointerActions(actions: readonly PointerAction[]): Promise<void> {
        await this.request('/wda/absolute-actions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ actions: pointerSource(actions.map(withViewportOrigin)) }),
        });
    }

    /** This device's touch screen, for automation that plans its own gestures (src/tiktok/actions.ts). */
    touch(udid: string): PhoneTouch {
        this.assertTarget(udid);
        return { udid, perform: (actions) => this.performPointerActions(actions) };
    }

    /**
     * Several taps in one request on the patched route
     * (Patches/appium-webdriveragent-8.9.1-tap-sequence.patch). False when
     * this WDA build doesn't have it: never send a multi-tap to
     * /wda/absolute-actions, which plays it as one swipe (swipe-typing).
     */
    private async performKeySequence(actions: PointerAction[]): Promise<boolean> {
        if (this.noTapSequences) return false;
        const response = await this.fetch(`${this.wdaUrl}/wda/absolute-tap-sequence`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ actions: pointerSource(actions.map(withViewportOrigin)) }),
        });
        if (response.status === 404) {
            this.noTapSequences = true;
            console.log('[typing] this WebDriverAgent has no tap-sequence route (run npm run wda:prepare); typing one key per request');
            return false;
        }
        if (!response.ok) throw new Error(`Tap sequence failed: ${await response.text()}`);
        return true;
    }

    private noTapSequences = false;

    async performAction(udid: string, action: RemoteAction): Promise<void> {
        this.assertTarget(udid);
        if (action.type === 'type') {
            const field = action.x !== undefined && action.y !== undefined ? { x: action.x, y: action.y } : undefined;
            await this.typeText(udid, action.text, { field, wpm: action.wpm, typoRate: action.typoRate });
            return;
        }
        if (action.type === 'home') {
            await this.request('/wda/homescreen', { method: 'POST' });
            return;
        }
        if (action.type === 'unlock') {
            await this.unlock(udid);
            return;
        }
        if (action.type === 'lock') {
            await this.lock(udid);
            return;
        }
        if (action.type === 'wake') {
            // A Home press lights the screen without leaving the lock screen.
            await this.pressHome();
            return;
        }
        if (action.type === 'volumeUp' || action.type === 'volumeDown') {
            await this.request('/wda/pressButton', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ name: action.type === 'volumeUp' ? 'volumeup' : 'volumedown' }),
            });
            return;
        }
        // Screen size is static hardware info — reuse the cached value from a
        // prior getScreenInfo() call instead of paying a full WDA round trip
        // just to validate coordinates on every single tap/swipe.
        const screen = this.cachedScreenInfo ?? await this.getScreenInfo(udid);
        validateAction(action, screen.screenSize);
        const gesture = planTouchGesture(action, screen.screenSize);
        await this.performPointerActions(gesture.actions);
    }
}

/** What unlockWithKeypad needs from a phone. */
export interface UnlockDevice {
    isLocked(): Promise<boolean>;
    /** Wakes the screen (WDA: the Home button). */
    pressHome(): Promise<void>;
    screenSize(): Promise<ScreenSize>;
    perform(actions: readonly PointerAction[]): Promise<void>;
    sleep?(ms: number): Promise<void>;
}

/**
 * Wakes and unlocks a phone, the same way for every backend: press Home to
 * wake the screen, swipe up from the bottom edge, then tap the passcode on the
 * keypad. Does nothing when the phone is unlocked.
 *
 * WDA's own /wda/unlock just presses Home twice, which only works on
 * Home-button phones: on Face ID models (iPhone X and later) the lock screen
 * stays up until it is swiped away. Without a passcode the swipe lands on the
 * last app / Home Screen; with one, on the keypad.
 */
export async function unlockWithKeypad(
    device: UnlockDevice,
    passcode: string | undefined,
    layout: PasscodeKeypadLayout,
): Promise<void> {
    const wait = device.sleep ?? sleep;
    if (!(await device.isLocked())) return;
    if (passcode !== undefined && !/^\d+$/.test(passcode)) {
        throw new RemoteDeviceError('IOS_PASSCODE must contain only digits');
    }
    const swipeUpFromBottom = async ({ width, height }: ScreenSize): Promise<void> => {
        const x = Math.round(width / 2);
        const gesture = planTouchGesture({
            type: 'swipe', startX: x, startY: height - 8, endX: x, endY: Math.round(height * 0.45),
            durationMs: 250, humanize: 'path',
        }, { width, height });
        await device.perform(gesture.actions);
    };
    await device.pressHome();
    await wait(600);
    const screenSize = await device.screenSize();
    await swipeUpFromBottom(screenSize);
    await wait(800);
    if (!passcode) {
        if (await device.isLocked()) {
            // A notification or the screen dimming can eat the first swipe.
            await device.pressHome();
            await wait(600);
            await swipeUpFromBottom(screenSize);
            await wait(800);
        }
        if (await device.isLocked()) {
            throw new RemoteDeviceError('Device is still locked after swiping up; if it has a passcode, save it on the device page');
        }
        return;
    }
    for (const character of passcode) {
        const digit = Number(character);
        if (!Number.isInteger(digit) || digit < 0 || digit > 9) {
            throw new RemoteDeviceError('IOS_PASSCODE must contain only digits');
        }
        const { x, y } = passcodeDigitPoint(digit, layout);
        const { actions } = planTouchGesture({ type: 'tap', x, y, humanize: true }, { width: Infinity, height: Infinity });
        await device.perform(actions);
        await wait(250);
    }
    if (await device.isLocked()) {
        throw new RemoteDeviceError('Device is still locked after entering the passcode');
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export function validatePoint(x: number, y: number, { width, height }: ScreenSize): boolean {
    return Number.isFinite(x) && Number.isFinite(y)
        && x >= 0 && x <= width && y >= 0 && y <= height;
}

export function validateAction(action: RemoteAction, screenSize: ScreenSize): void {
    if (action.type !== 'tap' && action.type !== 'swipe') return;
    const valid = action.type === 'tap'
        ? validatePoint(action.x, action.y, screenSize)
        : validatePoint(action.startX, action.startY, screenSize)
            && validatePoint(action.endX, action.endY, screenSize);
    if (!valid) {
        throw new RemoteDeviceError('Touch coordinates are outside the device screen');
    }
}

function pointerSource(actions: W3cActionItem[]): W3cPointerSource[] {
    return [{
        type: 'pointer',
        id: 'finger1',
        parameters: { pointerType: 'touch' },
        actions,
    }];
}

export interface TouchGesture {
    actions: PointerAction[];
    touch: TouchEvent;
}

const EXACT_TAP_HOLD_MS = 80;
const EXACT_SWIPE_HOLD_MS = 100;

/**
 * Turn a tap/swipe action into the pointer actions to perform plus a summary
 * of the touch they make, applying the requested randomization.
 * Points are kept on screen.
 */
export function planTouchGesture(
    action: Extract<RemoteAction, { type: 'tap' | 'swipe' }>,
    screenSize: ScreenSize,
    random: Random = Math.random,
): TouchGesture {
    const keepOnScreen = (items: PointerAction[]): PointerAction[] => items.map((item) => item.type === 'pointerMove'
        ? { ...item, x: Math.min(screenSize.width, Math.max(0, item.x)), y: Math.min(screenSize.height, Math.max(0, item.y)) }
        : item);
    if (action.type === 'tap') {
        const actions = keepOnScreen(action.humanize === true
            ? humanTap({ x: action.x, y: action.y }, { radius: 0 }, random).actions
            : [
                { type: 'pointerMove', duration: 0, x: action.x, y: action.y },
                { type: 'pointerDown', button: 0 },
                { type: 'pause', duration: EXACT_TAP_HOLD_MS },
                { type: 'pointerUp', button: 0 },
            ]);
        return { actions, touch: { type: 'tap', x: action.x, y: action.y } };
    }
    const from = { x: action.startX, y: action.startY };
    const to = { x: action.endX, y: action.endY };
    let actions: PointerAction[];
    if (action.humanize === 'full') {
        actions = humanSwipe(from, to, action.durationMs, {}, random).actions;
    } else if (action.humanize === 'path') {
        const none = { x: 0, y: 0 };
        actions = humanSwipe(from, to, action.durationMs, { startRadius: none, endRadius: none, durationJitter: 0 }, random).actions;
    } else {
        actions = [
            { type: 'pointerMove', duration: 0, x: from.x, y: from.y },
            { type: 'pointerDown', button: 0 },
            { type: 'pause', duration: EXACT_SWIPE_HOLD_MS },
            { type: 'pointerMove', duration: action.durationMs, x: to.x, y: to.y },
            { type: 'pointerUp', button: 0 },
        ];
    }
    actions = keepOnScreen(actions);
    const touch = swipeTouch(actions);
    // The exact swipe reports the movement time it was given (its fixed hold comes before it).
    return { actions, touch: action.humanize ? touch : { ...touch, durationMs: action.durationMs } };
}

/** Summary of a swipe, including its real trajectory. `durationMs` is finger down to lift, the touch-down pause included (as the phone measures it). */
export function swipeTouch(actions: readonly PointerAction[]): Extract<TouchEvent, { type: 'swipe' }> {
    const path = pathFromActions(actions);
    const start = path[0] ?? { x: 0, y: 0, t: 0 };
    const end = path.at(-1) ?? start;
    return { type: 'swipe', startX: start.x, startY: start.y, endX: end.x, endY: end.y, durationMs: end.t - start.t, path };
}

function withViewportOrigin(item: PointerAction): W3cActionItem {
    return item.type === 'pointerMove' ? { ...item, origin: 'viewport' } : item;
}
