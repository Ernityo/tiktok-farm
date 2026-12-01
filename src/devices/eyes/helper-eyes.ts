// Eyes over Apple's developer services (no WDA): every image is a lossless PNG
// from the phone's device helper (helper/device_helper.py).
//
// `service` picks the screenshot: 'dvt' (Instruments screenshot, the default)
// or 'coredevice' (CoreDevice screen capture: the one that always draws the
// BLE pointer).
//
// The helper process belongs to the phone, not to these eyes: they hold a
// lease on it (helper/shared-helper.ts), taken at the first grab and given
// back by close(). Hands, pointer eyes and other eyes of the same phone in
// this process use the same helper. These eyes only ever send `screenshot`,
// so they never open the HID touch service on the phone.

import type { DeviceHelperHandle, ScreenshotService } from '../helper/device-helper-link.js';
import { leaseDeviceHelper, type HelperLease } from '../helper/shared-helper.js';
import type { Eyes } from '../phone.js';

/** The part of the helper link the eyes use. */
export type ScreenshotLink = Pick<DeviceHelperHandle, 'screenshot'>;

export interface HelperEyesOptions {
    udid: string;
    service?: ScreenshotService;
    /** A link someone else owns (the CoreDevice phone's, a fake in tests): used as it is, and close() leaves it alone. */
    link?: ScreenshotLink;
    /** Tests: how the lease is taken. Default: leaseDeviceHelper(udid). */
    lease?: (udid: string) => HelperLease;
}

export class HelperEyes implements Eyes {
    readonly service: ScreenshotService;
    private readonly udid: string;
    private readonly givenLink: ScreenshotLink | undefined;
    private readonly takeLease: (udid: string) => HelperLease;
    private held: HelperLease | undefined;
    private closed = false;

    constructor(options: HelperEyesOptions) {
        this.udid = options.udid;
        this.service = options.service ?? 'dvt';
        this.givenLink = options.link;
        this.takeLease = options.lease ?? ((udid) => leaseDeviceHelper(udid));
    }

    /** There is no faster path than the PNG. */
    frame(): Promise<Buffer> {
        return this.grab();
    }

    lossless(): Promise<Buffer> {
        return this.grab();
    }

    /** Gives the lease back (the helper stops when nothing else of this phone uses it). Later grabs fail. */
    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        const held = this.held;
        this.held = undefined;
        await held?.release();
    }

    /** One screenshot. A failed one is asked for once more (a helper that died is started again by its link). */
    private async grab(): Promise<Buffer> {
        if (this.closed) throw new Error('The helper eyes are closed');
        const link = this.link();
        try {
            return await link.screenshot(this.service);
        } catch (firstError) {
            if (this.closed) throw firstError;
            return link.screenshot(this.service);
        }
    }

    private link(): ScreenshotLink {
        if (this.givenLink) return this.givenLink;
        this.held ??= this.takeLease(this.udid);
        return this.held.link;
    }
}
