import { loadRegisteredDevices, saveRegisteredDevices, PASSCODE_PATTERN } from './registry.js';

let warnedLegacyEnv = false;

/**
 * A device's unlock passcode, from `devices.json`. `IOS_PASSCODE` in the
 * environment is still read as a fallback (with a one-time warning), the same
 * order as passcodeFor in open-phone.ts. The old per-phone variable
 * `IOS_PASSCODE_<UDID>` is no longer read anywhere.
 */
export async function passcodeForDevice(
    udid: string,
    { allowLegacyFallback = true }: { allowLegacyFallback?: boolean } = {},
): Promise<string | undefined> {
    const device = (await loadRegisteredDevices()).find((entry) => entry.udid === udid);
    if (device?.passcode) return device.passcode;
    if (!allowLegacyFallback) return undefined;

    const legacy = process.env.IOS_PASSCODE;
    if (legacy && !warnedLegacyEnv) {
        warnedLegacyEnv = true;
        console.warn('[secrets] reading a device passcode from the environment is deprecated — '
            + 'move it into devices.json as "passcode" on the device entry.');
    }
    return legacy || undefined;
}

/** Set (or replace) a registered device's passcode in `devices.json`. */
export async function setDevicePasscode(udid: string, passcode: string): Promise<void> {
    if (!PASSCODE_PATTERN.test(passcode)) throw new Error('Device passcode must contain at least four digits');
    const devices = await loadRegisteredDevices();
    const device = devices.find((entry) => entry.udid === udid);
    if (!device) throw new Error(`Device ${udid} is not registered`);
    device.passcode = passcode;
    await saveRegisteredDevices(devices);
}
