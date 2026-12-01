// The OLD factory: which PhoneControl drives a phone. The new one is openPhone
// (open-phone.ts), which returns a Phone; this file stays until the flows have
// moved to it (step 7 of docs/hands-eyes-brain-plan.md) and is deleted in step 8.
// Do not add callers here.
//
// It reads the phone's backend (`hands` in devices.json, old name
// `controlBackend`: controlBackendOf in registry.ts) and builds the matching
// control. Flows, the scheduler, the agent, the MCP tools and the dashboard
// still get their controls here, so a phone with "hands": "coredevice"
// in devices.json is never driven, verified or contacted through WDA.
//
// - 'wda' (the default): a new WdaRemoteControl per call, exactly as the flows
//   built it before (the caller passes its WDA URL and MJPEG URL; its eyes come
//   from the devices.json entry unless the caller names them).
// - 'coredevice': one CoreDeviceRemoteControl per phone and process, shared
//   (one HID helper serves touches, screenshots and live view one command at a
//   time). Each caller gets a lease: its close() releases the lease, and the
//   helper stops once the last lease is closed.
// - 'ble': a BleRemoteControl (ESP32 mouse + AssistiveTouch; frames and apps
//   over CoreDevice) built from the devices.json BLE fields, one per call like
//   WDA. The mouse cannot work the lock screen: unlock, lock and the lock
//   state go through a CoreDevice helper that is open only for that
//   (coredevice/lock-screen-helper.ts).

import { BleRemoteControl } from './ble/ble-remote.js';
import { coordinatesForProfile } from './coordinates.js';
import { CoreDeviceRemoteControl, type CoreDeviceRemoteOptions } from './coredevice/coredevice-remote.js';
import type { PasscodeKeypadLayout } from './phone.js';
import type { ControlBackend, PhoneControl } from './phone-control.js';
import { controlBackendOf, eyesOf, loadRegisteredDevices, type RegisteredDevice } from './registry.js';
import { WdaRemoteControl } from './wda-remote.js';

/** What a WDA control is built with (WdaRemoteControl's constructor, minus the udid). */
export type WdaControlOptions = Omit<NonNullable<ConstructorParameters<typeof WdaRemoteControl>[0]>, 'deviceUdid'>;

export interface PhoneControlOptions {
    /** Used as given for a WDA phone; a CoreDevice phone only takes passcode and passcodeKeypadLayout from here. */
    wda?: WdaControlOptions;
    /** Tests: build the CoreDevice control another way (a fake helper link). */
    createCoreDevice?: (options: CoreDeviceRemoteOptions) => CoreDeviceRemoteControl;
    /** Tests: build the BLE control another way (a fake serial link). */
    createBle?: (device: RegisteredDevice) => BleRemoteControl;
}

/** Builds the BLE client for a registered BLE phone (devices.json bleSerialPort / bleCalibration / blePointer). */
export function bleControlForDevice(device: RegisteredDevice): BleRemoteControl {
    return new BleRemoteControl({
        udid: device.udid,
        serialPort: device.bleSerialPort,
        calibration: device.bleCalibration,
        pointer: device.blePointer,
        passcode: device.passcode ?? process.env.IOS_PASSCODE,
        ...(device.coordinateProfile ? { passcodeKeypadLayout: coordinatesForProfile(device.coordinateProfile).passcodeKeypad } : {}),
    });
}

export class UnsupportedControlBackendError extends Error {
    readonly statusCode = 501;
}

/** The backend of `udid` in devices.json; 'wda' for a phone that isn't registered. */
export function backendOfDevice(device: Pick<RegisteredDevice, 'hands' | 'controlBackend'> | undefined): ControlBackend {
    return device ? controlBackendOf(device) : 'wda';
}

/** Throws unless the phone is driven through WDA: for tools that only make sense on WDA (frame-check, WDA media import). */
export function requireWdaBackend(device: Pick<RegisteredDevice, 'hands' | 'controlBackend' | 'udid'> | undefined, what: string): void {
    const backend = backendOfDevice(device);
    if (backend === 'wda') return;
    throw new UnsupportedControlBackendError(
        `${what} needs WebDriverAgent, but ${device?.udid ?? 'this phone'} is driven over ${backend === 'coredevice' ? 'CoreDevice' : backend.toUpperCase()} `
        + `("hands": "${backend}" in devices.json)`,
    );
}

interface SharedCoreDevice {
    control: CoreDeviceRemoteControl;
    leases: number;
    /** What the control was built with; a request with other values gets a new control. */
    signature: string;
}

const sharedCoreDevice = new Map<string, SharedCoreDevice>();

/**
 * The controls for one phone, picked by its controlBackend. `device` is its
 * devices.json entry (undefined for an unregistered phone: WDA, as before).
 */
export function phoneControlForDevice(device: RegisteredDevice | undefined, udid: string, options: PhoneControlOptions = {}): PhoneControl {
    const backend = backendOfDevice(device);
    if (backend === 'wda') return new WdaRemoteControl({ ...(device ? { eyes: eyesOf(device) } : {}), ...options.wda, deviceUdid: udid });
    if (backend === 'ble') return (options.createBle ?? bleControlForDevice)(device!);
    const passcode = options.wda?.passcode ?? device?.passcode ?? process.env.IOS_PASSCODE;
    const passcodeKeypadLayout = options.wda?.passcodeKeypadLayout ?? coordinatesForProfile(device?.coordinateProfile).passcodeKeypad;
    return leaseCoreDevice(udid, { deviceUdid: udid, passcode, passcodeKeypadLayout }, options.createCoreDevice);
}

/** phoneControlForDevice after looking the phone up in devices.json. */
export async function phoneControlFor(udid: string, options: PhoneControlOptions = {}): Promise<PhoneControl> {
    const device = (await loadRegisteredDevices()).find((entry) => entry.udid === udid);
    return phoneControlForDevice(device, udid, options);
}

function signatureOf(passcode: string | undefined, layout: PasscodeKeypadLayout): string {
    return JSON.stringify([passcode ?? null, layout]);
}

function leaseCoreDevice(
    udid: string,
    options: CoreDeviceRemoteOptions,
    create: (options: CoreDeviceRemoteOptions) => CoreDeviceRemoteControl = (value) => new CoreDeviceRemoteControl(value),
): PhoneControl {
    const signature = signatureOf(options.passcode, options.passcodeKeypadLayout!);
    let shared = sharedCoreDevice.get(udid);
    if (!shared || shared.signature !== signature) {
        // A new passcode or keypad: new leases get a new control; the old one
        // stops when its last lease closes.
        shared = { control: create(options), leases: 0, signature };
        sharedCoreDevice.set(udid, shared);
    }
    const entry = shared;
    entry.leases += 1;
    let released = false;
    const release = () => {
        if (released) return;
        released = true;
        entry.leases -= 1;
        if (entry.leases > 0) return;
        entry.control.close();
        if (sharedCoreDevice.get(udid) === entry) sharedCoreDevice.delete(udid);
    };
    // The lease is the control itself (instanceof CoreDeviceRemoteControl still
    // holds) except that close() only releases this lease.
    return new Proxy(entry.control, {
        get(target, property) {
            if (property === 'close') return release;
            const value = Reflect.get(target, property, target) as unknown;
            return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
    });
}

/** Tests: how many leases the shared CoreDevice control of `udid` has (0 when there is none). */
export function coreDeviceLeases(udid: string): number {
    return sharedCoreDevice.get(udid)?.leases ?? 0;
}
