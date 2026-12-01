import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { coordinatesForProfile, validateCoordinateOverrides, type DeviceCoordinateOverrides, type DeviceProfileName } from './coordinates.js';
import { resolveCalibration, type BleCalibration } from './ble/pointer-planner.js';
import type { ControlBackend } from './phone-control.js';
import type { JsonObject } from '../types.js';

export type { ControlBackend } from './phone-control.js';

/**
 * How the AssistiveTouch pointer looks on a BLE phone (Accessibility > Pointer Control), so the cursor
 * tracker can find it in CoreDevice frames. Same meaning as ble:cursor-check's --radius / --border /
 * --border-width.
 */
export interface BlePointerStyle {
    /** Outer radius of the pointer, points (stock pointer ~9.7; the 11 Pro Max's red ring is 36.7). */
    radiusPt: number;
    /** Coloured border set on the phone (Color + Border Width); enables the fast ring detector. */
    border?: {
        /** sRGB 0..255, e.g. [175, 34, 14]. */
        color: [number, number, number];
        /** Border width, points. */
        widthPt?: number;
        /** Max RGB distance still counted as the border colour (default 70). */
        tolerance?: number;
    };
}

export interface RegisteredDevice {
    name: string;
    udid: string;
    coordinateProfile?: DeviceProfileName;
    wdaLocalPort?: number;
    mjpegLocalPort?: number;
    /** Port WDA listens on inside the phone (USE_PORT); defaults to WDA_REMOTE_PORT or 8100. */
    wdaRemotePort?: number;
    /** MJPEG port inside the phone (MJPEG_SERVER_PORT); defaults to MJPEG_REMOTE_PORT or 9100. */
    mjpegRemotePort?: number;
    /**
     * Where screen images come from: 'wda' (MJPEG frame + lossless PNG) or 'dvt' (DVT PNG only, no MJPEG).
     * Default: 'wda' for a WDA phone, 'dvt' for a coredevice or ble phone (their only valid value). See eyesOf.
     */
    eyes?: EyesKind;
    /** Old name of `eyes`: 'dvt' = eyes 'dvt', 'auto' = eyes 'wda'. Still read; `eyes` wins. */
    captureSource?: 'auto' | 'dvt';
    /**
     * What drives the phone (open-phone.ts): 'wda' (the default when absent), 'coredevice' (USB HID, iOS 27+)
     * or 'ble' (ESP32 mouse). See controlBackendOf.
     */
    hands?: ControlBackend;
    /** Old name of `hands`. Still read; when both are set they must be the same. */
    controlBackend?: ControlBackend;
    /** Device unlock passcode. Lives here (devices.json is 0600 and git-ignored), never in an API response. */
    passcode?: string;
    /** Per-device single-tap coordinate overrides, hand-edited in devices.json; merged over the profile by resolveDeviceCoordinates. */
    coordinates?: DeviceCoordinateOverrides;
    /** When true the farm keeps the entry but stops supervising it — no WDA, no worker, no discovery polling. */
    disabled?: boolean;
    /** BLE phones: the ESP32's serial port on the Mac (e.g. /dev/cu.usbserial-0001); else env BLE_SERIAL_PORT. */
    bleSerialPort?: string;
    /** BLE phones: pointer calibration written by npm run ble:calibrate (default: the iPhone 11 Pro Max's). */
    bleCalibration?: BleCalibration;
    /** BLE phones: how the AssistiveTouch pointer looks (default: the stock pointer). */
    blePointer?: BlePointerStyle;
    pluginData: Record<string, JsonObject>;
}

export type EyesKind = 'wda' | 'dvt';

export const CONTROL_BACKENDS: readonly ControlBackend[] = ['wda', 'coredevice', 'ble'];
export const EYES_KINDS: readonly EyesKind[] = ['wda', 'dvt'];

/**
 * What drives the phone: the `hands` field, else the old `controlBackend`, else 'wda'. `hands` wins when
 * both are set (a devices.json where they differ is refused, see validateHandsSetting).
 */
export function controlBackendOf(device: Pick<RegisteredDevice, 'hands' | 'controlBackend'>): ControlBackend {
    return device.hands ?? device.controlBackend ?? 'wda';
}

/** The new name of controlBackendOf. */
export const handsOf = controlBackendOf;

/** Throws unless `hands` is a known value and says the same as `controlBackend` when both are set. */
export function validateHandsSetting(device: RegisteredDevice): void {
    const who = device.name || device.udid;
    if (device.hands !== undefined && !CONTROL_BACKENDS.includes(device.hands)) {
        throw new Error(`${who}: hands must be one of ${CONTROL_BACKENDS.join(', ')} (got ${JSON.stringify(device.hands)})`);
    }
    if (device.hands !== undefined && device.controlBackend !== undefined && device.hands !== device.controlBackend) {
        throw new Error(`${who}: hands is "${device.hands}" but controlBackend is "${device.controlBackend}"; keep only "hands"`);
    }
}

/** The phone's eyes: the `eyes` field, else the old `captureSource`, else 'wda' on a WDA phone and 'dvt' on the others. */
export function eyesOf(device: Pick<RegisteredDevice, 'eyes' | 'captureSource' | 'hands' | 'controlBackend'>): EyesKind {
    if (device.eyes) return device.eyes;
    if (controlBackendOf(device) !== 'wda') return 'dvt';
    return device.captureSource === 'dvt' ? 'dvt' : 'wda';
}

/** Throws unless `eyes` is a known value that fits the phone's control backend. */
export function validateEyesSetting(device: RegisteredDevice): void {
    if (device.eyes === undefined) return;
    const who = device.name || device.udid;
    if (!EYES_KINDS.includes(device.eyes)) {
        throw new Error(`${who}: eyes must be one of ${EYES_KINDS.join(', ')} (got ${JSON.stringify(device.eyes)})`);
    }
    const backend = controlBackendOf(device);
    if (backend !== 'wda' && device.eyes !== 'dvt') {
        throw new Error(`${who}: eyes must be "dvt" on a ${backend} phone (it has no WDA)`);
    }
}

/** The old name of controlBackendOf. */
export const controlBackend = controlBackendOf;

/** Active devices that run WebDriverAgent (CoreDevice and BLE phones have none: wda-service must leave them alone). */
export function wdaDevices(devices: readonly RegisteredDevice[]): RegisteredDevice[] {
    return activeDevices(devices).filter((device) => controlBackend(device) === 'wda');
}

const isRgb = (value: unknown): value is [number, number, number] => Array.isArray(value) && value.length === 3
    && value.every((channel) => Number.isInteger(channel) && channel >= 0 && channel <= 255);
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

/** Throws unless the BLE fields (controlBackend, bleSerialPort, bleCalibration, blePointer) are well formed. */
export function validateBleSettings(device: RegisteredDevice): void {
    const who = device.name || device.udid;
    if (device.controlBackend !== undefined && !CONTROL_BACKENDS.includes(device.controlBackend)) {
        throw new Error(`${who}: controlBackend must be one of ${CONTROL_BACKENDS.join(', ')} (got ${JSON.stringify(device.controlBackend)})`);
    }
    if (device.bleSerialPort !== undefined && (typeof device.bleSerialPort !== 'string' || !device.bleSerialPort.trim())) {
        throw new Error(`${who}: bleSerialPort must be a serial device path such as /dev/cu.usbserial-0001`);
    }
    if (device.bleCalibration !== undefined) {
        try {
            resolveCalibration(device.bleCalibration);
        } catch {
            throw new Error(`${who}: bleCalibration ${JSON.stringify(device.bleCalibration)} is invalid (needs offsetPt >= 0, gainPerUnit 0.5..2, integer minStep < maxStep <= 127, gainPerUnit * minStep > offsetPt, numeric homeX/homeY, gainModel "vector" or "axis"); re-run npm run ble:calibrate`);
        }
    }
    const pointer = device.blePointer;
    if (pointer !== undefined) {
        if (typeof pointer !== 'object' || pointer === null || !positive(pointer.radiusPt)) {
            throw new Error(`${who}: blePointer.radiusPt must be a positive number of points`);
        }
        const border = pointer.border;
        if (border !== undefined) {
            if (typeof border !== 'object' || border === null || !isRgb(border.color)) {
                throw new Error(`${who}: blePointer.border.color must be [r, g, b] with whole numbers 0..255`);
            }
            if (border.widthPt !== undefined && !positive(border.widthPt)) throw new Error(`${who}: blePointer.border.widthPt must be a positive number`);
            if (border.tolerance !== undefined && !positive(border.tolerance)) throw new Error(`${who}: blePointer.border.tolerance must be a positive number`);
        }
    }
}

/** Devices the farm should actively supervise (everything except the disabled ones). */
export function activeDevices(devices: readonly RegisteredDevice[]): RegisteredDevice[] {
    return devices.filter((device) => !device.disabled);
}

export const PASSCODE_PATTERN = /^\d{4,}$/;

/** Range new phones draw their in-phone WDA/MJPEG ports from: no well-known services live here. */
export const PHONE_PORT_RANGE = { min: 20000, max: 31999 } as const;

/** The ports WDA and its MJPEG stream listen on inside the phone, after env/default fallbacks. */
export function phonePorts(device: Pick<RegisteredDevice, 'wdaRemotePort' | 'mjpegRemotePort'>): { wda: number; mjpeg: number } {
    return {
        wda: device.wdaRemotePort ?? Number(process.env.WDA_REMOTE_PORT ?? 8100),
        mjpeg: device.mjpegRemotePort ?? Number(process.env.MJPEG_REMOTE_PORT ?? 9100),
    };
}

/**
 * Throws unless every device's in-phone ports are valid and no two devices share one.
 * Mac-side (local) ports are deliberately not checked here.
 */
export function validatePhonePorts(devices: readonly RegisteredDevice[]): void {
    const owners = new Map<number, string>();
    for (const device of devices) {
        // CoreDevice and BLE phones run no WDA, so their (unused) in-phone ports can't clash with anything.
        if (controlBackend(device) !== 'wda') continue;
        const { wda, mjpeg } = phonePorts(device);
        for (const port of [wda, mjpeg]) {
            if (!Number.isInteger(port) || port < 1024 || port > 65535) {
                throw new Error(`${device.name || device.udid}: in-phone port ${port} must be a whole number from 1024 to 65535`);
            }
        }
        if (wda === mjpeg) throw new Error(`${device.name || device.udid}: the WDA and video ports inside the phone must differ`);
        for (const port of [wda, mjpeg]) {
            const owner = owners.get(port);
            if (owner) {
                throw new Error(`In-phone port ${port} is used by both ${owner} and ${device.name || device.udid}; give each phone its own ports (device page → Ports)`);
            }
            owners.set(port, device.name || device.udid);
        }
    }
}

/** Picks an adjacent WDA/MJPEG pair in PHONE_PORT_RANGE that no listed device (or reservation) uses. */
export function allocatePhonePorts(
    devices: readonly RegisteredDevice[],
    reserved: ReadonlyArray<{ wdaRemotePort?: number; mjpegRemotePort?: number }> = [],
    random: () => number = Math.random,
): { wdaRemotePort: number; mjpegRemotePort: number } {
    const used = new Set<number>();
    for (const device of devices) {
        const { wda, mjpeg } = phonePorts(device);
        used.add(wda).add(mjpeg);
    }
    for (const pair of reserved) {
        if (pair.wdaRemotePort !== undefined) used.add(pair.wdaRemotePort);
        if (pair.mjpegRemotePort !== undefined) used.add(pair.mjpegRemotePort);
    }
    const span = PHONE_PORT_RANGE.max - PHONE_PORT_RANGE.min; // last start leaves room for +1
    for (let attempt = 0; attempt < 1_000; attempt += 1) {
        const wdaRemotePort = PHONE_PORT_RANGE.min + Math.floor(random() * span);
        if (!used.has(wdaRemotePort) && !used.has(wdaRemotePort + 1)) {
            return { wdaRemotePort, mjpegRemotePort: wdaRemotePort + 1 };
        }
    }
    throw new Error('No free in-phone port pair is available');
}

/** A device with its passcode removed and a boolean marker in its place — safe to serialize. */
export function redactDevice<T extends { passcode?: string }>(device: T): Omit<T, 'passcode'> & { hasPasscode: boolean } {
    const { passcode, ...rest } = device;
    return { ...rest, hasPasscode: Boolean(passcode) };
}

const defaultRegistryPath = path.resolve(process.env.DEVICES_CONFIG_PATH ?? 'devices.json');

export async function loadRegisteredDevices(registryPath = defaultRegistryPath): Promise<RegisteredDevice[]> {
    let raw: string;
    try {
        raw = await readFile(registryPath, 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
    }
    let devices: RegisteredDevice[];
    try {
        devices = JSON.parse(raw) as RegisteredDevice[];
    } catch (error) {
        throw new Error(`${registryPath} contains invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    for (const device of devices) {
        coordinatesForProfile(device.coordinateProfile);
        validateBleSettings(device);
        validateHandsSetting(device);
        validateEyesSetting(device);
        // Code that still reads the old controlBackend field itself (wda/target-device.ts, the dashboard) sees what `hands` says.
        if (device.hands !== undefined) device.controlBackend = device.hands;
        // Code that still reads the old captureSource (the flows, until step 7) sees what `eyes` says.
        if (device.eyes !== undefined && controlBackendOf(device) === 'wda') device.captureSource = device.eyes === 'dvt' ? 'dvt' : 'auto';
        device.pluginData ??= {};
    }
    return devices;
}

export async function saveRegisteredDevices(devices: RegisteredDevice[], registryPath = defaultRegistryPath): Promise<void> {
    const unique = new Set<string>();
    for (const device of devices) {
        coordinatesForProfile(device.coordinateProfile);
        validateBleSettings(device);
        validateHandsSetting(device);
        validateEyesSetting(device);
        if (device.passcode !== undefined && !PASSCODE_PATTERN.test(device.passcode)) {
            throw new Error(`Device ${device.udid} passcode must contain at least four digits`);
        }
        if (device.coordinates !== undefined) {
            device.coordinates = validateCoordinateOverrides(device.coordinates, device.coordinateProfile);
            if (Object.keys(device.coordinates).length === 0) delete device.coordinates;
        }
        if (device.disabled !== true) delete device.disabled;
        validateBleSettings(device);
        if (unique.has(device.udid)) throw new Error(`Device ${device.udid} is already registered`);
        unique.add(device.udid);
    }
    validatePhonePorts(devices);
    await mkdir(path.dirname(registryPath), { recursive: true });
    const temporaryPath = `${registryPath}.${process.pid}.tmp`;
    // `controlBackend` is only written for an entry that has no `hands` (loading copies `hands` into it in memory).
    const written = devices.map((device) => {
        if (device.hands === undefined || device.controlBackend === undefined) return device;
        const { controlBackend: _oldName, ...rest } = device;
        return rest;
    });
    await writeFile(temporaryPath, `${JSON.stringify(written, null, 2)}\n`, { mode: 0o600 });
    await rename(temporaryPath, registryPath);
}

// Every load-modify-save of devices.json in one process must go through here,
// or two overlapping mutations (a passcode save racing a disable toggle) each
// read the same file and the second write clobbers the first.
let registryMutation: Promise<unknown> = Promise.resolve();

export function mutateRegisteredDevices<T>(
    mutate: (devices: RegisteredDevice[]) => T | Promise<T>,
    registryPath = defaultRegistryPath,
): Promise<T> {
    const run = registryMutation.then(async () => {
        const devices = await loadRegisteredDevices(registryPath);
        const result = await mutate(devices);
        await saveRegisteredDevices(devices, registryPath);
        return result;
    });
    registryMutation = run.catch(() => undefined);
    return run;
}
