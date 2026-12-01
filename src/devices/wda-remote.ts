import { coordinatesForProfile } from './coordinates.js';
import { DvtEyes } from './eyes/dvt-eyes.js';
import { WdaEyes, type DvtSettings } from './eyes/wda-eyes.js';
import { withLastFrame } from './eyes/with-last-frame.js';
import { planTouchGesture, validateAction } from './gestures.js';
import { WdaHands } from './hands/wda-hands.js';
import { RemoteDeviceError, type Eyes, type AppSession, type AppSessionOptions, type AppState, type PasscodeKeypadLayout, type PhoneTouch, type RemoteAction, type ScreenInfo } from './phone.js';
import type { PhoneControl } from './phone-control.js';
import { typeText, type TypingReport } from './skills/typing.js';
import { lock, unlock } from './skills/unlock.js';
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
    validateAction,
    validatePoint,
    type TouchGesture,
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
 * Typing, unlock and lock are the skills in skills/, called on them. The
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

    /** The unlock skill (skills/unlock.ts) on this phone's eyes and hands. */
    async unlock(udid: string): Promise<void> {
        this.assertTarget(udid);
        await unlock(this.eyes, this.hands, { passcode: this.passcode, keypad: this.passcodeKeypadLayout, screen: await this.getScreenInfo(udid) });
    }

    /** The lock skill: a side-button press, checked and pressed once more when it did not take. */
    async lock(udid: string): Promise<void> {
        this.assertTarget(udid);
        await lock(this.hands);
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

    /** The typing skill (skills/typing.ts) on this phone's eyes and hands. */
    async typeText(
        udid: string,
        text: string,
        options: { field?: { x: number; y: number }; wpm?: number; typoRate?: number } = {},
    ): Promise<TypingReport> {
        this.assertTarget(udid);
        return typeText(this.eyes, this.hands, text, { ...options, screen: this.cachedScreenInfo ?? await this.getScreenInfo(udid) });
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

