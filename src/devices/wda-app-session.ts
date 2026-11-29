import type { WdaRemoteControl } from './wda-remote.js';

/**
 * A WDA session on one app: what an Appium XCUITest session used to be for
 * this project, opened on WDA directly.
 *
 * WDA keeps a single session. Opening one ends the session open before it,
 * and WDA never expires a session on its own (there is no newCommandTimeout
 * without Appium): it lasts until close() or until another session replaces it.
 */
export interface AppSessionOptions {
    /**
     * true: relaunch the app from cold (terminating it first if it runs).
     * false: attach to it as it is: launched if not running, brought to the
     * front if in the background, left alone if already in front.
     */
    launch: boolean;
    /** Close the app when the session closes. Defaults to `launch`. */
    terminateOnClose?: boolean;
}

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

export class WdaAppSession {
    private closed = false;

    constructor(
        readonly remote: WdaRemoteControl,
        readonly udid: string,
        readonly bundleId: string,
        readonly sessionId: string,
    ) {}

    /** False once WDA dropped this session (another session replaced it, or WDA restarted). */
    isAlive(): Promise<boolean> {
        return this.remote.isSessionAlive(this.sessionId);
    }

    /** Brings this session's app back to the front (launching it if it was closed). */
    activate(): Promise<void> {
        return this.remote.activateApp(this.udid, this.bundleId, this.sessionId);
    }

    /** Types into the focused field with XCTest's keyboard input (see WdaRemoteControl.typeKeys). */
    typeKeys(text: string): Promise<void> {
        return this.remote.typeKeys(this.udid, text, { sessionId: this.sessionId });
    }

    /** Ends the session (once); WDA closes the app when the session was opened with terminateOnClose. */
    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        await this.remote.deleteSession(this.sessionId);
    }
}

/**
 * Opens a WDA session on `bundleId` (WDA launches or activates the app before
 * answering, and fails if it can't), then makes that app WDA's default active
 * application, as the Appium sessions did.
 */
export async function openAppSession(
    remote: WdaRemoteControl,
    udid: string,
    bundleId: string,
    options: AppSessionOptions,
): Promise<WdaAppSession> {
    remote.assertTarget(udid);
    const sessionId = await remote.createSession(appSessionCapabilities(bundleId, options));
    const session = new WdaAppSession(remote, udid, bundleId, sessionId);
    try {
        await remote.setSessionSettings(sessionId, { defaultActiveApplication: bundleId });
    } catch (error) {
        await session.close().catch(() => undefined);
        throw error;
    }
    return session;
}
