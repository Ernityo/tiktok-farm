// Open phones for a process that works with several of them over a long time:
// the dashboard and the MCP tools. One Phone per udid, opened on first use
// with openPhone and kept until forget() or close().
//
// - A WDA phone's URL comes from its devices.json ports, never from WDA_URL
//   (that variable names one phone; this process has several).
// - The WDA identity check (verify-wda.ts) runs when the phone is opened and
//   again at most once a minute while it stays cached.
// - The passcode is the entry's `passcode`, else IOS_PASSCODE.

import { openPhone, wdaUrlsFor, type OpenPhoneOptions } from './open-phone.js';
import { RemoteDeviceError, type Phone, type RemoteAction, type ScreenInfo } from './phone.js';
import { controlBackendOf, loadRegisteredDevices, type RegisteredDevice } from './registry.js';
import { performAction } from './skills/actions.js';
import { verifyWdaTarget } from './verify-wda.js';

/** How long a WDA identity check stays good for a cached phone (the dashboard keeps phones for hours). */
export const REVERIFY_AFTER_MS = 60_000;

export interface PhonePoolOptions {
    /** devices.json stand-in (tests). */
    loadDevices?: () => Promise<RegisteredDevice[]>;
    /** The WDA identity check. Default: verifyWdaTarget. */
    verify?: (udid: string, wdaUrl: string) => Promise<void>;
    now?: () => number;
    /** Builds the phone. Default: openPhone. Tests pass a fake. */
    open?: (device: RegisteredDevice, options: OpenPhoneOptions) => Promise<Phone>;
    /** Default: process.env. WDA_URL and MJPEG_URL in it are ignored. */
    env?: NodeJS.ProcessEnv;
}

interface PoolEntry {
    opening: Promise<Phone>;
    /** Set for a WDA phone: where its WDA answers, and when it was last confirmed to be this phone's. */
    wdaUrl?: string;
    verifiedAt?: number;
}

export class PhonePool {
    private readonly entries = new Map<string, PoolEntry>();
    private readonly loadDevices: () => Promise<RegisteredDevice[]>;
    private readonly verify: (udid: string, wdaUrl: string) => Promise<void>;
    private readonly now: () => number;
    private readonly open: (device: RegisteredDevice, options: OpenPhoneOptions) => Promise<Phone>;
    private readonly env: NodeJS.ProcessEnv;

    constructor(options: PhonePoolOptions = {}) {
        this.loadDevices = options.loadDevices ?? (() => loadRegisteredDevices());
        this.verify = options.verify ?? ((udid, wdaUrl) => verifyWdaTarget(udid, wdaUrl));
        this.now = options.now ?? Date.now;
        this.open = options.open ?? openPhone;
        // Several phones in one process: each one's own ports, never the single WDA_URL.
        const { WDA_URL: _wda, MJPEG_URL: _mjpeg, ...env } = options.env ?? process.env;
        this.env = env;
    }

    /** The open phone for `udid` (opened on first use). Throws for a phone that is not in devices.json. */
    async phone(udid: string): Promise<Phone> {
        let entry = this.entries.get(udid);
        if (!entry) {
            entry = this.openEntry(udid);
            this.entries.set(udid, entry);
            const created = entry;
            // A failed open is not kept: the next call tries again.
            entry.opening.catch(() => { if (this.entries.get(udid) === created) this.entries.delete(udid); });
        }
        const phone = await entry.opening;
        if (entry.wdaUrl !== undefined && (entry.verifiedAt === undefined || this.now() - entry.verifiedAt >= REVERIFY_AFTER_MS)) {
            await this.verify(udid, entry.wdaUrl);
            entry.verifiedAt = this.now();
        }
        return phone;
    }

    private openEntry(udid: string): PoolEntry {
        const entry: PoolEntry = { opening: undefined as unknown as Promise<Phone> };
        entry.opening = (async () => {
            const device = (await this.loadDevices()).find((candidate) => candidate.udid === udid);
            if (!device) throw new RemoteDeviceError('Remote control is not configured for this device');
            if (controlBackendOf(device) === 'wda') entry.wdaUrl = wdaUrlsFor(device, this.env).wdaUrl;
            return this.open(device, {
                env: this.env,
                wda: {
                    // No app session is opened here, so the stream settings are left alone.
                    stream: 'off',
                    verify: async (target, wdaUrl) => {
                        await this.verify(target, wdaUrl);
                        entry.verifiedAt = this.now();
                    },
                },
            });
        })();
        return entry;
    }

    /** Closes the cached phone so the next use opens it again from devices.json (passcode, ports, hands). */
    forget(udid: string): void {
        const entry = this.entries.get(udid);
        this.entries.delete(udid);
        void entry?.opening.then((phone) => phone.close()).catch(() => undefined);
    }

    /** Closes every phone. */
    async close(): Promise<void> {
        const entries = [...this.entries.values()];
        this.entries.clear();
        await Promise.all(entries.map((entry) => entry.opening.then((phone) => phone.close()).catch(() => undefined)));
    }
}

/**
 * The small, stable phone access plugins get in their routes (PluginRouteContext.remote) and the
 * dashboard uses. Every method takes the phone's udid. Built on a PhonePool; nothing here names a backend.
 */
export interface PhoneRemote {
    getScreenInfo(udid: string): Promise<ScreenInfo>;
    /** A lossless PNG of the screen. */
    getScreenshot(udid: string): Promise<Buffer>;
    /** The screen now, full resolution, as fast as the phone allows (may be JPEG). */
    captureScreen(udid: string): Promise<Buffer>;
    performAction(udid: string, action: RemoteAction): Promise<void>;
    isLocked(udid: string): Promise<boolean>;
    /** Drops the cached phone so its next use reads devices.json again. */
    forget(udid: string): void;
}

export function phoneRemote(pool: PhonePool): PhoneRemote {
    return {
        getScreenInfo: async (udid) => (await pool.phone(udid)).screen,
        getScreenshot: async (udid) => (await pool.phone(udid)).eyes.lossless(),
        captureScreen: async (udid) => (await pool.phone(udid)).eyes.frame(),
        performAction: async (udid, action) => performAction(await pool.phone(udid), action),
        isLocked: async (udid) => (await pool.phone(udid)).hands.isLocked(),
        forget: (udid) => pool.forget(udid),
    };
}
