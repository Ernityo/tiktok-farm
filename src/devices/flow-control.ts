// One phone's control for the automation scripts (TikTok / Instagram / Facebook doomscroll, TikTok post, the agent
// session), picked per phone from devices.json controlBackend, like RegistryRemoteControl does for the dashboard:
// - "wda" (default): the WdaRemoteControl the script asked for, built from exactly the options it passes, an unlock
//   through WDA, and a WDA app session (openAppSession). Nothing changes for WDA phones.
// - "ble": BleRemoteControl (ESP32 mouse + AssistiveTouch, no WDA at all). The app is launched / brought to the
//   front / closed over CoreDevice (devicectl). There is no unlock (a mouse can't press the side button or read
//   the lock state): the phone must be unlocked by hand.

import { bleControlForDevice } from './registry-remote.js';
import { BleRemoteControl } from './ble/ble-remote.js';
import { controlBackend, type RegisteredDevice } from './registry.js';
import type { TypingReport } from './typing.js';
import { openAppSession, type AppSessionOptions } from './wda-app-session.js';
import { WdaRemoteControl, type PhoneTouch, type RemoteControl } from './wda-remote.js';

type WdaOptions = ConstructorParameters<typeof WdaRemoteControl>[0];

/** What the scripts use of a phone's control, on either backend. */
export interface FlowRemote extends RemoteControl {
    touch(udid: string): PhoneTouch;
    typeText(udid: string, text: string, options?: { field?: { x: number; y: number }; wpm?: number; typoRate?: number }): Promise<TypingReport>;
    close(): void | Promise<void>;
}

/** The app a script works in: a WDA app session, or (BLE) the app opened over CoreDevice. */
export interface FlowApp {
    readonly bundleId: string;
    /** False once the session is gone (WDA: replaced or restarted; BLE: closed). */
    isAlive(): Promise<boolean>;
    /** Brings the app back to the front (launching it if it was closed). */
    activate(): Promise<void>;
    /** Ends the session (once); closes the app when it was opened with terminateOnClose. */
    close(): Promise<void>;
}

export interface FlowControlFactories {
    createWda?: (options: WdaOptions) => WdaRemoteControl;
    createBle?: (device: RegisteredDevice) => BleRemoteControl;
}

/**
 * The phone's control for a script. `device` is its devices.json entry (undefined for an unregistered phone, which
 * keeps the WDA path); `wdaOptions` are what the script passed to `new WdaRemoteControl(...)` before, used as is.
 */
export function openFlowRemote(device: RegisteredDevice | undefined, wdaOptions: WdaOptions, factories: FlowControlFactories = {}): WdaRemoteControl | BleRemoteControl {
    if (device && controlBackend(device) === 'ble') return (factories.createBle ?? bleControlForDevice)(device);
    return (factories.createWda ?? ((options) => new WdaRemoteControl(options)))(wdaOptions);
}

export function isBleRemote(remote: unknown): remote is BleRemoteControl {
    return remote instanceof BleRemoteControl;
}

/** WDA: unlock (wake + passcode) as before. BLE: nothing can unlock it; logs that the phone must be unlocked by hand. */
export async function unlockPhone(remote: WdaRemoteControl | BleRemoteControl, udid: string, log: (message: string) => void = console.log): Promise<void> {
    if (isBleRemote(remote)) {
        remote.assertTarget(udid);
        log('BLE phone: no unlock over a mouse; it must already be unlocked (by hand)');
        return;
    }
    await remote.unlock(udid);
}

/** The app opened over CoreDevice on a BLE phone (the WdaAppSession counterpart). */
export class DevicectlAppSession implements FlowApp {
    private closed = false;

    constructor(
        readonly remote: BleRemoteControl,
        readonly udid: string,
        readonly bundleId: string,
        private readonly terminateOnClose: boolean,
    ) {}

    async isAlive(): Promise<boolean> {
        return !this.closed;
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

/**
 * Opens the app as openAppSession does: `launch` = cold relaunch, else attach (launch if not running, bring to the
 * front). WDA phones get openAppSession itself.
 */
export async function openFlowApp(remote: WdaRemoteControl | BleRemoteControl, udid: string, bundleId: string, options: AppSessionOptions): Promise<FlowApp> {
    if (!isBleRemote(remote)) return openAppSession(remote, udid, bundleId, options);
    remote.assertTarget(udid);
    if (options.launch) await remote.launchApp(udid, bundleId);
    else await remote.activateApp(udid, bundleId);
    return new DevicectlAppSession(remote, udid, bundleId, options.terminateOnClose ?? options.launch);
}
