// Eyes of a WDA phone.
//
// frame(): one JPEG frame off WDA's MJPEG server (~40-70 ms) when it has
// exactly the pixel size of a lossless screenshot, else the lossless source.
// Everything that reads pixels (OCR crops, templates, pixel checks) works in
// screenshot pixels, so a smaller stream frame is never returned. After a
// failed or wrong-size frame the stream is left alone for 10 s (warned once).
//
// lossless(): WDA /screenshot (a PNG), the default. With `dvt` it is a DVT
// PNG from the phone's device helper (eyes/helper-eyes.ts) instead; if a DVT
// grab fails, that call falls back to WDA /screenshot. WDA /screenshot is the
// default because it is the faster of the two on the XR (measured, see "Step 3
// notes" in docs/hands-eyes-brain-plan.md) and needs no second connection to
// the phone.

import sharp from 'sharp';

import type { Eyes } from '../phone.js';
import type { WdaClient } from '../wda/wda-client.js';
import { HelperEyes, type HelperEyesOptions } from './helper-eyes.js';

/** What WdaEyes reads from (wdaFrameSources builds it on a WdaClient). */
export interface WdaFrameSources {
    /** One JPEG off the MJPEG server. */
    getStreamFrame(udid: string, timeoutMs?: number): Promise<Buffer>;
    /** WDA /screenshot (PNG). */
    getScreenshot(udid: string): Promise<Buffer>;
}

/** The two WDA sources of a WdaClient (wda/wda-client.ts): its MJPEG frame and its /screenshot. */
export function wdaFrameSources(client: Pick<WdaClient, 'streamFrame' | 'screenshot'>): WdaFrameSources {
    return { getStreamFrame: (_udid, timeoutMs) => client.streamFrame(timeoutMs), getScreenshot: () => client.screenshot() };
}

/** Longest wait for one MJPEG frame before falling back to a lossless screenshot. */
export const STREAM_FRAME_TIMEOUT_MS = 2000;
/** After the stream failed or sent a smaller frame, use lossless screenshots only for this long before trying the stream again. */
export const STREAM_RETRY_AFTER_MS = 10_000;

/** A ready lossless source (tests pass a fake). WdaEyes closes it. */
export type LosslessSource = Pick<Eyes, 'lossless' | 'close'>;
/** How to build the DVT eyes on the device helper (the udid comes from WdaEyes). */
export type DvtSettings = Omit<HelperEyesOptions, 'udid'>;

export interface WdaEyesOptions {
    udid: string;
    sources: WdaFrameSources;
    /**
     * Lossless screenshots over DVT: true or settings use the phone's device
     * helper, false or not given uses WDA /screenshot.
     */
    dvt?: boolean | DvtSettings | LosslessSource;
    timeoutMs?: number;
    retryAfterMs?: number;
    now?: () => number;
    /** Called once per kind of fallback. */
    warn?: (message: string) => void;
}

interface Size { width: number; height: number }

function isLosslessSource(value: DvtSettings | LosslessSource): value is LosslessSource {
    return typeof (value as LosslessSource).lossless === 'function';
}

export class WdaEyes implements Eyes {
    /** Pixel size of the last lossless screenshot: what a stream frame must match. */
    private screenshotSize: Size | undefined;
    private streamOffUntil = 0;
    private warnedStream = false;
    private warnedDvt = false;
    private readonly udid: string;
    private readonly sources: WdaFrameSources;
    private readonly dvt: LosslessSource | undefined;
    private readonly timeoutMs: number;
    private readonly retryAfterMs: number;
    private readonly now: () => number;
    private readonly warn: (message: string) => void;

    constructor(options: WdaEyesOptions) {
        this.udid = options.udid;
        this.sources = options.sources;
        this.timeoutMs = options.timeoutMs ?? STREAM_FRAME_TIMEOUT_MS;
        this.retryAfterMs = options.retryAfterMs ?? STREAM_RETRY_AFTER_MS;
        this.now = options.now ?? Date.now;
        this.warn = options.warn ?? ((message) => console.warn(`[capture] ${message}`));
        const dvt = options.dvt ?? false;
        if (dvt === true) this.dvt = new HelperEyes({ udid: options.udid });
        else if (dvt) this.dvt = isLosslessSource(dvt) ? dvt : new HelperEyes({ udid: options.udid, ...dvt });
    }

    /** True when lossless screenshots go through DVT first. */
    get usesDvt(): boolean {
        return this.dvt !== undefined;
    }

    async frame(): Promise<Buffer> {
        if (!this.screenshotSize || this.now() < this.streamOffUntil) return this.lossless();
        let frame: Buffer;
        try {
            frame = await this.sources.getStreamFrame(this.udid, this.timeoutMs);
        } catch (error) {
            return this.fallBack(`MJPEG frame failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        const size = await imageSize(frame).catch(() => undefined);
        const want = this.screenshotSize;
        if (!size || size.width !== want.width || size.height !== want.height) {
            return this.fallBack(`MJPEG frame is ${size ? `${size.width}x${size.height}` : 'unreadable'}, /screenshot is ${want.width}x${want.height} (mjpegScalingFactor below 100?)`);
        }
        return frame;
    }

    async lossless(): Promise<Buffer> {
        const png = await this.screenshot();
        const size = await imageSize(png).catch(() => undefined);
        if (size) this.screenshotSize = size;
        return png;
    }

    /** Gives the DVT eyes' helper back, if any. */
    async close(): Promise<void> {
        await this.dvt?.close();
    }

    private async screenshot(): Promise<Buffer> {
        if (!this.dvt) return this.sources.getScreenshot(this.udid);
        try {
            return await this.dvt.lossless();
        } catch (error) {
            if (!this.warnedDvt) {
                this.warnedDvt = true;
                this.warn(`DVT screenshot failed: ${error instanceof Error ? error.message : String(error)}; using /screenshot for this capture`);
            }
            return this.sources.getScreenshot(this.udid);
        }
    }

    private fallBack(reason: string): Promise<Buffer> {
        this.streamOffUntil = this.now() + this.retryAfterMs;
        if (!this.warnedStream) {
            this.warnedStream = true;
            this.warn(`${reason}; using ${this.dvt ? 'DVT screenshot' : '/screenshot'} (trying the stream again every ${Math.round(this.retryAfterMs / 1000)} s)`);
        }
        return this.lossless();
    }
}

async function imageSize(image: Buffer): Promise<Size> {
    const { width, height } = await sharp(image).metadata();
    if (!width || !height) throw new Error('no image size');
    return { width, height };
}
