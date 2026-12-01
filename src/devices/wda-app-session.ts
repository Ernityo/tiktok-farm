import type { AppSession, AppSessionOptions } from './phone.js';
import type { WdaHands } from './hands/wda-hands.js';
import type { WdaClient } from './wda/wda-client.js';
import type { WdaRemoteControl } from './wda-remote.js';

export type { AppSessionOptions } from './phone.js';

/**
 * The capabilities the Appium XCUITest driver (7.26.3, startWdaSession in
 * build/lib/driver.js) sent to WDA for this project's sessions: bundleId,
 * noReset (so nothing was reset or reinstalled), forceAppLaunch and
 * shouldTerminateApp as given, waitForIdleTimeout 0 (feeds autoplay video, so
 * the app never becomes idle), and the driver's defaults for the rest.
 */
export function appSessionCapabilities(bundleId: string, { launch, terminateOnClose = launch }: AppSessionOptions): Record<string, unknown> {
    return {
        bundleId,
        arguments: [],
        environment: {},
        eventloopIdleDelaySec: 0,
        shouldWaitForQuiescence: true,
        shouldUseTestManagerForVisibilityDetection: false,
        maxTypingFrequency: 60,
        shouldUseSingletonTestManager: true,
        waitForIdleTimeout: 0,
        forceAppLaunch: launch,
        shouldTerminateApp: terminateOnClose,
        useNativeCachingStrategy: true,
        forceSimulatorSoftwareKeyboardPresence: true,
    };
}

/**
 * A WDA session on one app: what an Appium XCUITest session used to be for
 * this project, opened on WDA directly.
 *
 * WDA keeps a single session. Opening one ends the session open before it,
 * and WDA never expires a session on its own (there is no newCommandTimeout
 * without Appium): it lasts until close() or until another session replaces it.
 */
export class WdaAppSession implements AppSession {
    private closed = false;
    /** Runs once, just before the session ends (WdaHands: puts WDA's MJPEG stream settings back). */
    beforeClose: (() => Promise<void>) | undefined;

    constructor(
        readonly hands: WdaHands,
        readonly bundleId: string,
        readonly sessionId: string,
    ) {}

    get udid(): string {
        return this.hands.udid;
    }

    /** The WDA client, for this session's settings (sessionSettings, setSessionSettings). */
    get remote(): WdaClient {
        return this.hands.client;
    }

    /** False once WDA dropped this session (another session replaced it, or WDA restarted). */
    isAlive(): Promise<boolean> {
        return this.hands.client.isSessionAlive(this.sessionId);
    }

    /** Brings this session's app back to the front (launching it if it was closed). */
    activate(): Promise<void> {
        return this.hands.activateApp(this.bundleId, this.sessionId);
    }

    /** Ends the session (once); WDA closes the app when the session was opened with terminateOnClose. */
    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        await this.beforeClose?.().catch(() => undefined);
        await this.hands.client.deleteSession(this.sessionId);
    }
}

/**
 * Opens a WDA session on `bundleId` (WDA launches or activates the app before
 * answering, and fails if it can't), then makes that app WDA's default active
 * application, as the Appium sessions did.
 */
export async function openWdaAppSession(hands: WdaHands, bundleId: string, options: AppSessionOptions): Promise<WdaAppSession> {
    const sessionId = await hands.client.createSession(appSessionCapabilities(bundleId, options));
    const session = new WdaAppSession(hands, bundleId, sessionId);
    try {
        await hands.client.setSessionSettings(sessionId, { defaultActiveApplication: bundleId });
    } catch (error) {
        await session.close().catch(() => undefined);
        throw error;
    }
    return session;
}

/** openWdaAppSession through a control (checks the udid first). */
export function openAppSession(
    remote: WdaRemoteControl,
    udid: string,
    bundleId: string,
    options: AppSessionOptions,
): Promise<WdaAppSession> {
    remote.assertTarget(udid);
    return remote.hands.openApp(bundleId, options);
}
