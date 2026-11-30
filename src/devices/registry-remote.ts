import { BleRemoteControl } from './ble/ble-remote.js';
import { coordinatesForProfile } from './coordinates.js';
import { controlBackend, loadRegisteredDevices, type ControlBackend, type RegisteredDevice } from './registry.js';
import type { TypingReport } from './typing.js';
import { WdaRemoteControl, type PhoneTouch, type RemoteAction, type RemoteControl, type ScreenInfo } from './wda-remote.js';
import { passcodeForDevice } from './secrets.js';
import { verifyWdaTarget } from './verify-wda.js';

/** How long a WDA identity check stays good for a cached client (the dashboard keeps them for hours). */
const REVERIFY_AFTER_MS = 60_000;

export class RegistryWdaRemoteControl implements RemoteControl {
    private readonly controls = new Map<string, WdaRemoteControl>();
    private readonly verifiedAt = new Map<string, number>();
    private readonly verify: (udid: string, wdaUrl: string) => Promise<void>;
    private readonly now: () => number;

    constructor(options: { verify?: (udid: string, wdaUrl: string) => Promise<void>; now?: () => number } = {}) {
        this.verify = options.verify ?? ((udid, wdaUrl) => verifyWdaTarget(udid, wdaUrl));
        this.now = options.now ?? Date.now;
    }

    /** Forget the cached client so the next call rebuilds it from devices.json (passcode, ports, profile). */
    forget(udid: string): void {
        this.controls.get(udid)?.close();
        this.controls.delete(udid);
        this.verifiedAt.delete(udid);
    }

    /**
     * The client for `udid`, once its WDA is confirmed to be the one
     * wda-service launched on that phone (verify-wda.ts). The check is
     * repeated at most once a minute, not per call.
     */
    async control(udid: string): Promise<WdaRemoteControl> {
        const control = await this.client(udid);
        if (control.deviceUdid !== udid) return control; // unregistered: every call fails assertTarget
        const verifiedAt = this.verifiedAt.get(udid);
        if (verifiedAt === undefined || this.now() - verifiedAt >= REVERIFY_AFTER_MS) {
            await this.verify(udid, control.wdaUrl);
            this.verifiedAt.set(udid, this.now());
        }
        return control;
    }

    private async client(udid: string): Promise<WdaRemoteControl> {
        const cached = this.controls.get(udid);
        if (cached) return cached;
        const device = (await loadRegisteredDevices()).find((candidate) => candidate.udid === udid);
        if (!device) return new WdaRemoteControl();
        const control = new WdaRemoteControl({
            deviceUdid: udid,
            passcode: device.passcode ?? await passcodeForDevice(udid),
            passcodeKeypadLayout: coordinatesForProfile(device.coordinateProfile).passcodeKeypad,
            captureSource: device.captureSource,
            wdaUrl: `http://127.0.0.1:${device.wdaLocalPort ?? Number(process.env.WDA_LOCAL_PORT ?? 8100)}`,
            mjpegUrl: `http://127.0.0.1:${device.mjpegLocalPort ?? Number(process.env.MJPEG_LOCAL_PORT ?? 9100)}`,
        });
        this.controls.set(udid, control);
        return control;
    }

    async getScreenInfo(udid: string): Promise<ScreenInfo> { return (await this.control(udid)).getScreenInfo(udid); }
    async getScreenshot(udid: string): Promise<Buffer> { return (await this.control(udid)).getScreenshot(udid); }
    async captureScreen(udid: string): Promise<Buffer> { return (await this.control(udid)).captureScreen(udid); }
    async getMjpegStream(udid: string, signal?: AbortSignal): Promise<Response> { return (await this.control(udid)).getMjpegStream(udid, signal); }
    async performAction(udid: string, action: RemoteAction): Promise<void> { return (await this.control(udid)).performAction(udid, action); }
    async isLocked(udid: string): Promise<boolean> { return (await this.control(udid)).isLocked(udid); }
}

/** A phone's control client: WDA (default) or the BLE HID mouse (devices.json controlBackend "ble"). */
export type DeviceControl = WdaRemoteControl | BleRemoteControl;

/** Builds the BLE client for a registered BLE phone (devices.json bleSerialPort / bleCalibration / blePointer). */
export function bleControlForDevice(device: RegisteredDevice): BleRemoteControl {
    return new BleRemoteControl({
        udid: device.udid,
        serialPort: device.bleSerialPort,
        calibration: device.bleCalibration,
        pointer: device.blePointer,
    });
}

/**
 * The farm's RemoteControl: dispatches per udid on devices.json controlBackend. WDA phones go through
 * RegistryWdaRemoteControl exactly as before (identity check, cached client); BLE phones get a cached
 * BleRemoteControl (no WDA at all).
 */
export class RegistryRemoteControl implements RemoteControl {
    readonly wda: RegistryWdaRemoteControl;
    private readonly ble = new Map<string, BleRemoteControl>();
    private readonly backends = new Map<string, ControlBackend>();
    private readonly loadDevices: () => Promise<RegisteredDevice[]>;
    private readonly createBle: (device: RegisteredDevice) => BleRemoteControl;

    constructor(options: {
        verify?: (udid: string, wdaUrl: string) => Promise<void>;
        now?: () => number;
        wda?: RegistryWdaRemoteControl;
        loadDevices?: () => Promise<RegisteredDevice[]>;
        createBle?: (device: RegisteredDevice) => BleRemoteControl;
    } = {}) {
        this.wda = options.wda ?? new RegistryWdaRemoteControl({ verify: options.verify, now: options.now });
        this.loadDevices = options.loadDevices ?? (() => loadRegisteredDevices());
        this.createBle = options.createBle ?? bleControlForDevice;
    }

    /** 'ble' or 'wda' for this phone (unregistered phones count as WDA, whose client then refuses every call). */
    async backend(udid: string): Promise<ControlBackend> {
        const cached = this.backends.get(udid);
        if (cached) return cached;
        const device = (await this.loadDevices()).find((candidate) => candidate.udid === udid);
        const backend = device ? controlBackend(device) : 'wda';
        this.backends.set(udid, backend);
        if (backend === 'ble' && device && !this.ble.has(udid)) this.ble.set(udid, this.createBle(device));
        return backend;
    }

    async control(udid: string): Promise<DeviceControl> {
        if (await this.backend(udid) === 'ble') return this.ble.get(udid)!;
        return this.wda.control(udid);
    }

    forget(udid: string): void {
        this.wda.forget(udid);
        this.backends.delete(udid);
        const ble = this.ble.get(udid);
        this.ble.delete(udid);
        if (ble) void ble.close();
    }

    async getScreenInfo(udid: string): Promise<ScreenInfo> { return (await this.control(udid)).getScreenInfo(udid); }
    async getScreenshot(udid: string): Promise<Buffer> { return (await this.control(udid)).getScreenshot(udid); }
    async captureScreen(udid: string): Promise<Buffer> { return (await this.control(udid)).captureScreen(udid); }
    async getMjpegStream(udid: string, signal?: AbortSignal): Promise<Response> { return (await this.control(udid)).getMjpegStream(udid, signal); }
    async performAction(udid: string, action: RemoteAction): Promise<void> { return (await this.control(udid)).performAction(udid, action); }
    async isLocked(udid: string): Promise<boolean> { return (await this.control(udid)).isLocked(udid); }

    /** On-screen-keyboard typing on either backend. */
    async typeText(udid: string, text: string, options: { field?: { x: number; y: number }; wpm?: number; typoRate?: number } = {}): Promise<TypingReport> {
        return (await this.control(udid)).typeText(udid, text, options);
    }

    /** The phone's touch screen for flows that plan their own gestures. */
    async touch(udid: string): Promise<PhoneTouch> {
        return (await this.control(udid)).touch(udid);
    }
}
