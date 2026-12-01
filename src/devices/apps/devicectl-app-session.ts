// One app opened for automation on a phone without WDA (CoreDevice HID and BLE phones): the
// WdaAppSession counterpart, on devicectl.

import { AppState, type AppSession, type AppSessionOptions } from '../phone.js';
import type { DevicectlApps } from './devicectl.js';

/** The part of DevicectlApps a session uses (hands pass a wrapper that maps errors). */
export type SessionApps = Pick<DevicectlApps, 'launchApp' | 'activateApp' | 'terminateApp' | 'appState'>;

export class DevicectlAppSession implements AppSession {
    private closed = false;

    constructor(
        private readonly apps: SessionApps,
        readonly udid: string,
        readonly bundleId: string,
        readonly terminateOnClose: boolean,
    ) {}

    /** Alive until closed, and while the app's process runs. */
    async isAlive(): Promise<boolean> {
        if (this.closed) return false;
        const state = await this.apps.appState(this.bundleId);
        return state !== AppState.notRunning && state !== AppState.unknown;
    }

    /** Brings the app back to the front (launching it if it was closed). */
    activate(): Promise<void> {
        return this.apps.activateApp(this.bundleId);
    }

    /** Ends the session (once); closes the app when it was opened with terminateOnClose. */
    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        if (this.terminateOnClose) await this.apps.terminateApp(this.bundleId);
    }
}

/** launch: relaunch from cold; otherwise bring it to the front (launching it if needed). */
export async function openDevicectlAppSession(
    apps: SessionApps,
    udid: string,
    bundleId: string,
    { launch, terminateOnClose = launch }: AppSessionOptions,
): Promise<DevicectlAppSession> {
    if (launch) await apps.launchApp(bundleId);
    else await apps.activateApp(bundleId);
    return new DevicectlAppSession(apps, udid, bundleId, terminateOnClose);
}
