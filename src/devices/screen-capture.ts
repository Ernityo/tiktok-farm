// The one way automation captures the phone screen: a single frame off
// WDA's MJPEG server (a full-res JPEG, ~40-70 ms), falling back to WDA
// /screenshot (a PNG, ~400 ms) when the stream fails or its frames are not
// full resolution. Everything that reads pixels (OCR crops, templates,
// pixel checks) works in screenshot pixels, so a frame is only used when it
// has exactly the size of a /screenshot. The MJPEG settings (scaling,
// quality, frame rate) are global in WDA and anything can change them, so
// the size is checked on every frame rather than trusted.
//
// Not for the on-screen keyboard: it is compared key by key with PNG
// references and stays on /screenshot (see WdaRemoteControl.typeText).
//
// Every frame it returns is also kept as the phone's last frame
// (last-frame.ts), in the background, for the dashboard.

import sharp from 'sharp';

import { sharedLastFrameStore, type LastFrameStore } from './last-frame.js';

/** What a ScreenCapture grabs from (WdaRemoteControl). */
export interface FrameSources {
    getStreamFrame(udid: string, timeoutMs?: number): Promise<Buffer>;
    getScreenshot(udid: string): Promise<Buffer>;
}

/** Longest wait for one MJPEG frame before falling back to /screenshot. */
export const STREAM_FRAME_TIMEOUT_MS = 2000;
/** After the stream failed or sent a smaller frame, /screenshot only for this long before trying it again. */
export const STREAM_RETRY_AFTER_MS = 10_000;

export interface ScreenCaptureOptions {
    timeoutMs?: number;
    retryAfterMs?: number;
    now?: () => number;
    /** Called once, on the first fallback. */
    warn?: (message: string) => void;
    /** Where every captured frame is kept for the dashboard; null keeps none. Default: the shared store. */
    lastFrames?: LastFrameStore | null;
}

interface Size { width: number; height: number }

export class ScreenCapture {
    /** Pixel size of the last /screenshot: what a frame must match. */
    private screenshotSize: Size | undefined;
    private streamOffUntil = 0;
    private warned = false;
    private readonly timeoutMs: number;
    private readonly retryAfterMs: number;
    private readonly now: () => number;
    private readonly warn: (message: string) => void;
    private readonly lastFrames: LastFrameStore | null;

    constructor(private readonly sources: FrameSources, private readonly udid: string, options: ScreenCaptureOptions = {}) {
        this.timeoutMs = options.timeoutMs ?? STREAM_FRAME_TIMEOUT_MS;
        this.retryAfterMs = options.retryAfterMs ?? STREAM_RETRY_AFTER_MS;
        this.now = options.now ?? Date.now;
        this.warn = options.warn ?? ((message) => console.warn(`[capture] ${message}`));
        this.lastFrames = options.lastFrames === undefined ? sharedLastFrameStore() : options.lastFrames;
    }

    /**
     * The screen now, full resolution: a JPEG frame, or a PNG from
     * /screenshot. The very first grab is a /screenshot, which gives the size
     * every frame after it is checked against.
     */
    async grab(): Promise<Buffer> {
        const image = await this.capture();
        try {
            void this.lastFrames?.record(this.udid, image);
        } catch { /* keeping the last frame must never fail a capture */ }
        return image;
    }

    private async capture(): Promise<Buffer> {
        if (!this.screenshotSize || this.now() < this.streamOffUntil) return this.screenshot();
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

    private async fallBack(reason: string): Promise<Buffer> {
        this.streamOffUntil = this.now() + this.retryAfterMs;
        if (!this.warned) {
            this.warned = true;
            this.warn(`${reason}; using /screenshot (trying the stream again every ${Math.round(this.retryAfterMs / 1000)} s)`);
        }
        return this.screenshot();
    }

    private async screenshot(): Promise<Buffer> {
        const png = await this.sources.getScreenshot(this.udid);
        const size = await imageSize(png).catch(() => undefined);
        if (size) this.screenshotSize = size;
        return png;
    }
}

async function imageSize(image: Buffer): Promise<Size> {
    const { width, height } = await sharp(image).metadata();
    if (!width || !height) throw new Error('no image size');
    return { width, height };
}

/** 'jpg' or 'png', from the bytes: captures can be either. */
export function imageExtension(image: Buffer): 'jpg' | 'png' {
    return image[0] === 0xff && image[1] === 0xd8 ? 'jpg' : 'png';
}

export function imageMimeType(image: Buffer): 'image/jpeg' | 'image/png' {
    return imageExtension(image) === 'jpg' ? 'image/jpeg' : 'image/png';
}
