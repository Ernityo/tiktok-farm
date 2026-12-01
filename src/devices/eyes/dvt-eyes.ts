// Eyes over Apple's developer services (no WDA): every image is a lossless PNG
// from one DVT helper process (dvt-capture.ts). The helper starts on the first
// grab and is restarted once when a grab fails.
//
// `service` picks the channel: 'dvt' (Instruments screenshot, the default) or
// 'coredevice' (CoreDevice screen capture: the one that always draws the BLE
// pointer).

import { DvtScreenCapture, type DvtCaptureHandle, type DvtCaptureOptions } from '../dvt-capture.js';
import type { Eyes } from '../phone.js';

export interface DvtEyesOptions extends DvtCaptureOptions {
    /** Longest wait for one grab (default: the helper's own, 6 s). */
    grabTimeoutMs?: number;
    /** Tests: starts the helper another way (default DvtScreenCapture.start). */
    start?: (options: DvtCaptureOptions) => Promise<DvtCaptureHandle>;
}

export class DvtEyes implements Eyes {
    private handle: DvtCaptureHandle | undefined;
    private starting: Promise<DvtCaptureHandle> | undefined;
    private closed = false;
    private readonly startImpl: (options: DvtCaptureOptions) => Promise<DvtCaptureHandle>;

    constructor(private readonly options: DvtEyesOptions) {
        this.startImpl = options.start ?? ((captureOptions) => DvtScreenCapture.start(captureOptions));
    }

    frame(): Promise<Buffer> {
        return this.grab();
    }

    lossless(): Promise<Buffer> {
        return this.grab();
    }

    /** Stops the helper. Later grabs fail. */
    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        const handle = this.handle;
        this.handle = undefined;
        this.starting = undefined;
        handle?.close();
    }

    private async grab(): Promise<Buffer> {
        if (this.closed) throw new Error('DVT eyes are closed');
        const handle = await this.ensureHandle();
        try {
            return await handle.grab(this.options.grabTimeoutMs);
        } catch (firstError) {
            if (this.closed) throw firstError;
            this.resetHandle(handle);
            const restarted = await this.ensureHandle();
            return restarted.grab(this.options.grabTimeoutMs);
        }
    }

    private ensureHandle(): Promise<DvtCaptureHandle> {
        if (this.handle) return Promise.resolve(this.handle);
        if (!this.starting) {
            const { grabTimeoutMs: _grabTimeoutMs, start: _start, ...captureOptions } = this.options;
            const pending = this.startImpl(captureOptions).then((started) => {
                if (this.closed) {
                    started.close();
                    throw new Error('DVT eyes are closed');
                }
                this.handle = started;
                this.starting = undefined;
                return started;
            }, (error) => {
                if (this.starting === pending) this.starting = undefined;
                throw error;
            });
            this.starting = pending;
        }
        return this.starting;
    }

    private resetHandle(handle: DvtCaptureHandle): void {
        if (this.handle === handle) this.handle = undefined;
        try {
            handle.close();
        } catch { /* best effort */ }
    }
}
