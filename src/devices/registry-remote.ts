import { coordinatesForProfile } from './coordinates.js';
import type { PhoneTouch, RemoteAction, ScreenInfo } from './phone.js';
import type { PhoneControl } from './phone-control.js';
import { bleControlForDevice, phoneControlForDevice, type PhoneControlOptions } from './phone-control-factory.js';
import { controlBackendOf, loadRegisteredDevices, type ControlBackend, type RegisteredDevice } from './registry.js';
import type { TypingReport } from './typing.js';
import { WdaRemoteControl, type RemoteControl } from './wda-remote.js';
import { passcodeForDevice } from './secrets.js';
import { verifyWdaTarget } from './verify-wda.js';

/** How long a WDA identity check stays good for a cached client (the dashboard keeps them for hours). */
const REVERIFY_AFTER_MS = 60_000;

/**
 * The dashboard's and MCP tools' multi-phone controls: each registered phone
 * gets the backend devices.json names (phone-control-factory.ts); a CoreDevice
 * or BLE phone never goes near WDA here. (Was RegistryWdaRemoteControl; that name still works.)
 */
export class RegistryRemoteControl implements RemoteControl {
    private readonly controls = new Map<string, PhoneControl>();
    private readonly verifiedAt = new Map<string, number>();
    private readonly verify: (udid: string, wdaUrl: string) => Promise<void>;
    private readonly now: () => number;

    private readonly factoryOptions: Pick<PhoneControlOptions, 'createCoreDevice' | 'createBle'>;
    private readonly loadDevices: () => Promise<RegisteredDevice[]>;

    constructor(options: {
        verify?: (udid: string, wdaUrl: string) => Promise<void>;
        now?: () => number;
        /** Tests: build CoreDevice controls on a fake helper. */
        createCoreDevice?: PhoneControlOptions['createCoreDevice'];
        /** Tests: build BLE controls on a fake link. */
        createBle?: PhoneControlOptions['createBle'];
        /** Tests: devices.json stand-in. */
        loadDevices?: () => Promise<RegisteredDevice[]>;
    } = {}) {
        this.factoryOptions = {
            ...(options.createCoreDevice ? { createCoreDevice: options.createCoreDevice } : {}),
            ...(options.createBle ? { createBle: options.createBle } : {}),
        };
        this.loadDevices = options.loadDevices ?? (() => loadRegisteredDevices());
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
     * The controls for `udid`. A WDA phone's are handed out once its WDA is
     * confirmed to be the one wda-service launched on that phone
     * (verify-wda.ts); the check is repeated at most once a minute, not per call.
     */
    async control(udid: string): Promise<PhoneControl> {
        const control = await this.client(udid);
        if (!(control instanceof WdaRemoteControl)) return control;
        if (control.deviceUdid !== udid) return control; // unregistered: every call fails assertTarget
        const verifiedAt = this.verifiedAt.get(udid);
        if (verifiedAt === undefined || this.now() - verifiedAt >= REVERIFY_AFTER_MS) {
            await this.verify(udid, control.wdaUrl);
            this.verifiedAt.set(udid, this.now());
        }
        return control;
    }

    /**
     * Builds (and caches) the controls for a registered phone, on the backend
     * its RegisteredDevice.controlBackend names: WDA (verified in control()),
     * CoreDevice or BLE (no WDA at all).
     */
    private async client(udid: string): Promise<PhoneControl> {
        const cached = this.controls.get(udid);
        if (cached) return cached;
        const device = (await this.loadDevices()).find((candidate) => candidate.udid === udid);
        if (!device) return new WdaRemoteControl();
        const control = phoneControlForDevice(device, udid, {
            ...this.factoryOptions,
            wda: {
                passcode: device.passcode ?? await passcodeForDevice(udid),
                passcodeKeypadLayout: coordinatesForProfile(device.coordinateProfile).passcodeKeypad,
                captureSource: device.captureSource,
                wdaUrl: `http://127.0.0.1:${device.wdaLocalPort ?? Number(process.env.WDA_LOCAL_PORT ?? 8100)}`,
                mjpegUrl: `http://127.0.0.1:${device.mjpegLocalPort ?? Number(process.env.MJPEG_LOCAL_PORT ?? 9100)}`,
            },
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

    /** The phone's backend in devices.json ('wda' for an unregistered phone). */
    async backend(udid: string): Promise<ControlBackend> {
        const device = (await this.loadDevices()).find((candidate) => candidate.udid === udid);
        return device ? controlBackendOf(device) : 'wda';
    }

    /** On-screen-keyboard typing on any backend. */
    async typeText(udid: string, text: string, options: { field?: { x: number; y: number }; wpm?: number; typoRate?: number } = {}): Promise<TypingReport> {
        return (await this.control(udid)).typeText(udid, text, options);
    }

    /** The phone's touch screen for flows that plan their own gestures. */
    async touch(udid: string): Promise<PhoneTouch> {
        return (await this.control(udid)).touch(udid);
    }
}

/** Builds the BLE client for a registered BLE phone (moved to phone-control-factory.ts). */
export { bleControlForDevice };

/** The old name, kept for existing imports. */
export const RegistryWdaRemoteControl = RegistryRemoteControl;
export type RegistryWdaRemoteControl = RegistryRemoteControl;
