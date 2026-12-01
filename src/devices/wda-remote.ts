import { coordinatesForProfile } from './coordinates.js';
import { DvtEyes } from './eyes/dvt-eyes.js';
import { WdaEyes, type DvtSettings } from './eyes/wda-eyes.js';
import { withLastFrame } from './eyes/with-last-frame.js';
import { planTouchGesture, unlockWithKeypad, validateAction, validatePoint } from './gestures.js';
import { WdaHands } from './hands/wda-hands.js';
import { RemoteDeviceError, type Eyes, type AppSession, type AppSessionOptions, type AppState, type PasscodeKeypadLayout, type PhoneTouch, type RemoteAction, type ScreenInfo } from './phone.js';
import type { PhoneControl } from './phone-control.js';
import { ScreenKeyboard } from './screen-keyboard.js';
import { MAX_TYPING_LENGTH, typeOnKeyboard, type TypingReport } from './typing.js';
import { DEFAULT_WDA_TIMEOUT_MS, WdaClient } from './wda/wda-client.js';

// The backend-neutral types and gesture code moved to phone.ts and gestures.ts;
// re-exported here so older imports keep working.
export {
    AppState,
    RemoteDeviceError,
    type PasscodeKeypadLayout,
    type PhoneTouch,
    type RemoteAction,
    type ScreenInfo,
    type ScreenSize,
    type TouchEvent,
    type TouchPathPoint,
} from './phone.js';
export {
    passcodeDigitPoint,
    planTouchGesture,
    swipeTouch,
    unlockWithKeypad,
    validateAction,
    validatePoint,
    type TouchGesture,
    type UnlockDevice,
} from './gestures.js';

export interface RemoteControl {
    getScreenInfo(udid: string): Promise<ScreenInfo>;
    getScreenshot(udid: string): Promise<Buffer>;
    /** The screen now, full resolution: an MJPEG frame (JPEG), else a lossless PNG. See eyes/wda-eyes.ts. */
    captureScreen(udid: string): Promise<Buffer>;
    /** `signal` should be tied to the client request so the upstream device stream closes when the viewer leaves. */
    getMjpegStream(udid: string, signal?: AbortSignal): Promise<Response>;
    performAction(udid: string, action: RemoteAction): Promise<void>;
    isLocked(udid: string): Promise<boolean>;
    /** Drop any cached client for this device so its next use re-reads devices.json. */
    forget?(udid: string): void;
}

/** Which eyes a WDA phone uses: 'wda' (MJPEG frame + lossless PNG) or 'dvt' (DVT PNG only, no MJPEG). */
export type WdaEyesKind = 'wda' | 'dvt';

/**
 * PhoneControl of a WDA phone: a thin wrapper that holds the phone's eyes
 * (eyes/) and hands (hands/wda-hands.ts) on one WDA client (wda/wda-client.ts).
 * Typing, unlock and lock still live here until they become skills. The
 * WDA-only extras (request, sessions, settings, MJPEG) stay reachable for
 * registration, wda-service and frame-check.
 */
export class WdaRemoteControl implements PhoneControl {
    readonly client: WdaClient;
    readonly hands: WdaHands;
    readonly deviceUdid: string | undefined;
    readonly passcode: string | undefined;
    readonly passcodeKeypadLayout: PasscodeKeypadLayout;
    readonly eyesKind: WdaEyesKind;
    private readonly dvtOption: DvtSettings | boolean | undefined;
    private readonly usingDefaultFetch: boolean;
    private cachedScreenInfo: ScreenInfo | undefined;

    constructor({
        wdaUrl = process.env.WDA_URL ?? 'http://127.0.0.1:8100',
        mjpegUrl = process.env.MJPEG_URL ?? 'http://127.0.0.1:9100',
        deviceUdid = process.env.IOS_UDID,
        fetchImpl = fetch,
        timeoutMs = DEFAULT_WDA_TIMEOUT_MS,
        passcode = process.env.IOS_PASSCODE,
        passcodeKeypadLayout = coordinatesForProfile().passcodeKeypad,
        eyes,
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
        /** devices.json `eyes`. Default 'wda'. */
        eyes?: WdaEyesKind;
        /** Old name of `eyes` ('auto' = 'wda'); `eyes` wins. */
        captureSource?: 'auto' | 'dvt';
        /**
         * DVT helper for lossless screenshots: true or settings use it, false
         * uses WDA /screenshot. Not given: see eyes/wda-eyes.ts.
         */
        dvt?: DvtSettings | boolean;
    } = {}) {
        this.client = new WdaClient({ wdaUrl, mjpegUrl, fetchImpl, timeoutMs });
        this.hands = new WdaHands(this.client, deviceUdid ?? '');
        this.deviceUdid = deviceUdid;
        this.passcode = passcode;
        this.passcodeKeypadLayout = passcodeKeypadLayout;
        this.eyesKind = eyes ?? (captureSource === 'dvt' ? 'dvt' : 'wda');
        this.dvtOption = dvt;
        this.usingDefaultFetch = fetchImpl === fetch;
    }

    get wdaUrl(): string { return this.client.wdaUrl; }
    get mjpegUrl(): string { return this.client.mjpegUrl; }
    get fetch(): typeof fetch { return this.client.fetch; }
    get timeoutMs(): number { return this.client.timeoutMs; }

    assertTarget(udid: string): void {
        if (!this.deviceUdid || udid !== this.deviceUdid) {
            throw new RemoteDeviceError('Remote control is not configured for this device');
        }
    }

    /** A raw WDA request (wda/wda-client.ts). */
    request(pathname: string, options: RequestInit = {}): Promise<Response> {
        return this.client.request(pathname, options);
    }

    async getScreenInfo(udid: string, options: { force?: boolean } = {}): Promise<ScreenInfo> {
        this.assertTarget(udid);
        if (this.cachedScreenInfo && !options.force) return this.cachedScreenInfo;
        this.cachedScreenInfo = await this.client.screenInfo();
        return this.cachedScreenInfo;
    }

    async getScreenshot(udid: string): Promise<Buffer> {
        this.assertTarget(udid);
        return this.client.screenshot();
    }

    /** One JPEG off WDA's MJPEG server (WdaClient.streamFrame). */
    async getStreamFrame(udid: string, timeoutMs = this.timeoutMs): Promise<Buffer> {
        this.assertTarget(udid);
        return this.client.streamFrame(timeoutMs);
    }

    /** Old name of `eyesKind`, for callers not moved yet. */
    get captureSource(): 'auto' | 'dvt' {
        return this.eyesKind === 'dvt' ? 'dvt' : 'auto';
    }

    private builtEyes: Eyes | undefined;

    /**
     * This phone's eyes, built on first use: WdaEyes (MJPEG frame, lossless
     * PNG) or, with eyes 'dvt', DvtEyes. Every image is kept as the last frame.
     */
    get eyes(): Eyes {
        if (!this.builtEyes) {
            const udid = this.deviceUdid;
            if (!udid) throw new RemoteDeviceError('Remote control is not configured for this device');
            const dvtSettings = typeof this.dvtOption === 'object' ? this.dvtOption : {};
            const eyes = this.eyesKind === 'dvt'
                ? new DvtEyes({ udid, ...dvtSettings })
                : new WdaEyes({ udid, sources: this, dvt: this.dvtOption, live: this.usingDefaultFetch });
            this.builtEyes = withLastFrame(eyes, udid);
        }
        return this.builtEyes;
    }

    /** The screen now, full resolution (eyes.frame()). */
    captureScreen(udid: string): Promise<Buffer> {
        this.assertTarget(udid);
        return this.eyes.frame();
    }

    /** A full-resolution lossless PNG (eyes.lossless()), e.g. for on-screen keyboard matching. */
    getLosslessScreenshot(udid: string): Promise<Buffer> {
        this.assertTarget(udid);
        return this.eyes.lossless();
    }

    /** Release any background helpers (such as the persistent DVT screenshot process). */
    close(): void {
        void this.builtEyes?.close();
        this.builtEyes = undefined;
    }

    async getMjpegStream(udid: string, signal?: AbortSignal): Promise<Response> {
        this.assertTarget(udid);
        return this.client.mjpegStream(signal);
    }

    async isLocked(udid: string): Promise<boolean> {
        this.assertTarget(udid);
        return this.hands.isLocked();
    }

    async unlock(udid: string): Promise<void> {
        this.assertTarget(udid);
        await unlockWithKeypad({
            isLocked: () => this.hands.isLocked(),
            pressHome: () => this.hands.button('home'),
            screenSize: async () => (await this.getScreenInfo(udid)).screenSize,
            perform: (actions) => this.hands.perform(actions),
        }, this.passcode, this.passcodeKeypadLayout);
    }

    async lock(udid: string): Promise<void> {
        this.assertTarget(udid);
        if (await this.hands.isLocked()) return;
        // The side-button press needs a session, so reuse the running one
        // (an app session, say) rather than replacing it, else open a
        // short-lived one.
        const locked = await this.client.withSession(async (sessionId) => {
            // The first IOHID event on a freshly opened session is sometimes
            // dropped, so press a second time if the first one didn't take.
            // A late-landing first press just leaves the second one waking
            // the (still locked) screen.
            for (let press = 0; press < 2; press += 1) {
                await this.hands.pressSideButton(sessionId);
                for (let check = 0; check < 6; check += 1) {
                    await sleep(200);
                    if (await this.hands.isLocked()) return true;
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
        await this.client.withSession((sessionId) => this.client.setSessionSettings(sessionId, settings));
    }

    /** WDA's current settings, through the running session or a short-lived one. */
    async getSettings(udid: string): Promise<Record<string, unknown>> {
        this.assertTarget(udid);
        return this.client.withSession((sessionId) => this.client.sessionSettings(sessionId));
    }

    // Sessions and settings: see wda/wda-client.ts.
    setSessionSettings(sessionId: string, settings: Record<string, unknown>): Promise<void> { return this.client.setSessionSettings(sessionId, settings); }
    sessionSettings(sessionId: string): Promise<Record<string, unknown>> { return this.client.sessionSettings(sessionId); }
    activeSessionId(): Promise<string | undefined> { return this.client.activeSessionId(); }
    createSession(capabilities: Record<string, unknown> = {}): Promise<string> { return this.client.createSession(capabilities); }
    deleteSession(sessionId: string): Promise<void> { return this.client.deleteSession(sessionId); }
    isSessionAlive(sessionId: string): Promise<boolean> { return this.client.isSessionAlive(sessionId); }
    withSession<T>(use: (sessionId: string) => Promise<T>): Promise<T> { return this.client.withSession(use); }

    /** Opens a WDA session on `bundleId` (see wda-app-session.ts). */
    async openApp(udid: string, bundleId: string, options: AppSessionOptions): Promise<AppSession> {
        this.assertTarget(udid);
        return this.hands.openApp(bundleId, options);
    }

    /** Launches an app, relaunching it from cold when it runs (WdaHands.launchApp). */
    async launchApp(udid: string, bundleId: string, sessionId?: string): Promise<void> {
        this.assertTarget(udid);
        await this.hands.launchApp(bundleId, sessionId);
    }

    /** Brings an app to the front, launching it if it isn't running. */
    async activateApp(udid: string, bundleId: string, sessionId?: string): Promise<void> {
        this.assertTarget(udid);
        await this.hands.activateApp(bundleId, sessionId);
    }

    /** Closes an app. False when it wasn't running. */
    async terminateApp(udid: string, bundleId: string, sessionId?: string): Promise<boolean> {
        this.assertTarget(udid);
        return this.hands.terminateApp(bundleId, sessionId);
    }

    /** XCUIApplicationState of an app. */
    async appState(udid: string, bundleId: string, sessionId?: string): Promise<AppState> {
        this.assertTarget(udid);
        return this.hands.appState(bundleId, sessionId);
    }

    /** Opens a URL (a deep link, say) on the phone; with `bundleId`, in that app. */
    async openUrl(udid: string, url: string, options: { bundleId?: string; sessionId?: string } = {}): Promise<void> {
        this.assertTarget(udid);
        await this.hands.openUrl(url, options);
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
                // Lossless PNG: keys must match PNG references without JPEG artefacts.
                screenshot: () => this.getLosslessScreenshot(udid),
                scale,
                perform: (actions) => this.hands.perform(actions),
                performSequence: (actions) => this.hands.performTapSequence(actions),
            });
            await keyboard.open(options.field);
            return await typeOnKeyboard(keyboard, text, { wpm: options.wpm, typoRate: options.typoRate });
        } catch (error) {
            if (error instanceof RemoteDeviceError) throw error;
            throw new RemoteDeviceError(errorMessage(error));
        }
    }

    /** This device's touch screen, for automation that plans its own gestures (src/tiktok/actions.ts). */
    touch(udid: string): PhoneTouch {
        this.assertTarget(udid);
        return { udid, perform: (actions) => this.hands.perform(actions) };
    }

    async performAction(udid: string, action: RemoteAction): Promise<void> {
        this.assertTarget(udid);
        if (action.type === 'type') {
            const field = action.x !== undefined && action.y !== undefined ? { x: action.x, y: action.y } : undefined;
            await this.typeText(udid, action.text, { field, wpm: action.wpm, typoRate: action.typoRate });
            return;
        }
        if (action.type === 'home') {
            await this.hands.goHome();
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
            await this.hands.button('home');
            return;
        }
        if (action.type === 'volumeUp' || action.type === 'volumeDown') {
            await this.hands.button(action.type);
            return;
        }
        // Screen size is static hardware info — reuse the cached value from a
        // prior getScreenInfo() call instead of paying a full WDA round trip
        // just to validate coordinates on every single tap/swipe.
        const screen = this.cachedScreenInfo ?? await this.getScreenInfo(udid);
        validateAction(action, screen.screenSize);
        const gesture = planTouchGesture(action, screen.screenSize);
        await this.hands.perform(gesture.actions);
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
