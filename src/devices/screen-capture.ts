// The one way automation captures the phone screen:
//   - By default ('auto'): a single frame off WDA's MJPEG server (a full-res
//     JPEG, ~40-70 ms), falling back to a lossless PNG (CoreDevice/DVT when
//     configured, else WDA /screenshot) when the stream fails or its frames
//     are not full resolution. Everything that reads pixels (OCR crops,
//     templates, pixel checks) works in screenshot pixels, so a stream frame
//     is only used when it has exactly the size of a lossless screenshot.
//   - With source: 'dvt' (or ScreenCapture.fromDvt): every capture is a
//     full-resolution lossless PNG over Apple's CoreDevice/DVT developer
//     services (no WDA required).
//
// For the on-screen keyboard (or any caller needing lossless pixels), use
// grabLossless() so it routes through DVT when configured instead of WDA
// /screenshot.
//
// Every frame it returns is also kept as the phone's last frame
// (last-frame.ts), in the background, for the dashboard.

import sharp from 'sharp';

import {
    DvtScreenCapture,
    type DvtCaptureHandle,
    type DvtCaptureOptions,
} from './dvt-capture.js';
import { sharedLastFrameStore, type LastFrameStore } from './last-frame.js';

/** What a ScreenCapture grabs from (e.g. WdaRemoteControl or DvtFrameSource). */
export interface FrameSources {
    getStreamFrame?(udid: string, timeoutMs?: number): Promise<Buffer>;
    getScreenshot(udid: string): Promise<Buffer>;
}

/** Longest wait for one MJPEG frame before falling back to a lossless screenshot. */
export const STREAM_FRAME_TIMEOUT_MS = 2000;
/** After the stream failed or sent a smaller frame, use lossless screenshots only for this long before trying the stream again. */
export const STREAM_RETRY_AFTER_MS = 10_000;

export type ScreenCaptureSource = 'auto' | 'dvt';

export interface DvtFrameSourceOptions extends DvtCaptureOptions {
    /** Per-grab timeout passed to DvtCaptureHandle.grab(). */
    grabTimeoutMs?: number;
    /** Injectable starter for tests (defaults to DvtScreenCapture.start). */
    start?: (options: DvtCaptureOptions) => Promise<DvtCaptureHandle>;
}

/**
 * Lazy, self-restarting FrameSources backed by CoreDevice / DVT (no WDA).
 * Keeps one persistent helper process open and restarts it once if a grab fails.
 */
export class DvtFrameSource implements FrameSources {
    private handle: DvtCaptureHandle | undefined;
    private starting: Promise<DvtCaptureHandle> | undefined;
    private closed = false;
    private readonly startImpl: (options: DvtCaptureOptions) => Promise<DvtCaptureHandle>;

    constructor(private readonly options: DvtFrameSourceOptions) {
        this.startImpl = options.start ?? ((opts) => DvtScreenCapture.start(opts));
    }

    async getScreenshot(udid?: string): Promise<Buffer> {
        if (this.closed) throw new Error('DVT frame source is closed');
        if (udid && udid !== this.options.udid) {
            throw new Error(`DvtFrameSource is bound to ${this.options.udid}, not ${udid}`);
        }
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

    close(): void {
        if (this.closed) return;
        this.closed = true;
        const handle = this.handle;
        this.handle = undefined;
        this.starting = undefined;
        handle?.close();
    }

    private async ensureHandle(): Promise<DvtCaptureHandle> {
        if (this.handle) return this.handle;
        if (!this.starting) {
            const { grabTimeoutMs: _grabTimeoutMs, start: _start, ...captureOptions } = this.options;
            const pending = this.startImpl(captureOptions).then((started) => {
                if (this.closed) {
                    started.close();
                    throw new Error('DVT frame source is closed');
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

export type DvtOption = DvtCaptureHandle | Omit<DvtFrameSourceOptions, 'udid'>;

function isDvtCaptureHandle(value: DvtOption): value is DvtCaptureHandle {
    return typeof (value as DvtCaptureHandle).grab === 'function'
        && typeof (value as DvtCaptureHandle).close === 'function';
}

export interface ScreenCaptureOptions {
    timeoutMs?: number;
    retryAfterMs?: number;
    now?: () => number;
    /** Called once, on the first fallback. */
    warn?: (message: string) => void;
    /** Where every captured frame is kept for the dashboard; null keeps none. Default: the shared store. */
    lastFrames?: LastFrameStore | null;
    /**
     * Optional CoreDevice / DVT lossless screenshot provider (no WDA required).
     * Pass an existing DvtCaptureHandle (caller owns its lifecycle) or DVT options
     * (ScreenCapture lazily starts and owns the helper; call close() when done).
     */
    dvt?: DvtOption;
    /**
     * 'auto' (default): MJPEG stream when available, falling back to lossless screenshot
     * (DVT if configured, else FrameSources.getScreenshot).
     * 'dvt': always capture via DVT, skipping MJPEG completely.
     */
    source?: ScreenCaptureSource;
}

interface Size { width: number; height: number }

export class ScreenCapture {
    /** Pixel size of the last lossless screenshot: what a stream frame must match. */
    private screenshotSize: Size | undefined;
    private streamOffUntil = 0;
    private warned = false;
    private readonly timeoutMs: number;
    private readonly retryAfterMs: number;
    private readonly now: () => number;
    private readonly warn: (message: string) => void;
    private readonly lastFrames: LastFrameStore | null;
    private readonly source: ScreenCaptureSource;
    private readonly dvtExternal: DvtCaptureHandle | undefined;
    private readonly dvtOwned: DvtFrameSource | undefined;

    constructor(private readonly sources: FrameSources | undefined, private readonly udid: string, options: ScreenCaptureOptions = {}) {
        this.timeoutMs = options.timeoutMs ?? STREAM_FRAME_TIMEOUT_MS;
        this.retryAfterMs = options.retryAfterMs ?? STREAM_RETRY_AFTER_MS;
        this.now = options.now ?? Date.now;
        this.warn = options.warn ?? ((message) => console.warn(`[capture] ${message}`));
        this.lastFrames = options.lastFrames === undefined ? sharedLastFrameStore() : options.lastFrames;
        this.source = options.source ?? 'auto';
        if (options.dvt) {
            if (isDvtCaptureHandle(options.dvt)) {
                this.dvtExternal = options.dvt;
            } else {
                this.dvtOwned = new DvtFrameSource({ udid, ...options.dvt });
            }
        } else if (this.source === 'dvt') {
            this.dvtOwned = new DvtFrameSource({ udid });
        }
        if (!this.sources && !this.dvtExternal && !this.dvtOwned) {
            throw new Error('ScreenCapture requires FrameSources or a DVT capture source');
        }
    }

    /** Create a WDA-free ScreenCapture backed exclusively by CoreDevice / DVT. */
    static fromDvt(udid: string, options: Omit<ScreenCaptureOptions, 'source'> = {}): ScreenCapture {
        return new ScreenCapture(undefined, udid, { ...options, source: 'dvt' });
    }

    /**
     * The screen now, full resolution: in 'auto' mode a JPEG stream frame (or
     * lossless PNG on the first grab / stream fallback); in 'dvt' mode always
     * a lossless PNG from CoreDevice / DVT.
     */
    async grab(): Promise<Buffer> {
        const image = await this.capture();
        this.recordLastFrame(image);
        return image;
    }

    /**
     * Always capture a full-resolution lossless PNG (from DVT when configured,
     * otherwise FrameSources.getScreenshot) and record it as the last frame.
     */
    async grabLossless(): Promise<Buffer> {
        const png = await this.screenshot();
        this.recordLastFrame(png);
        return png;
    }

    /** Stop any DVT helper process owned by this ScreenCapture. */
    close(): void {
        this.dvtOwned?.close();
    }

    private recordLastFrame(image: Buffer): void {
        try {
            void this.lastFrames?.record(this.udid, image);
        } catch { /* keeping the last frame must never fail a capture */ }
    }

    private async capture(): Promise<Buffer> {
        const getStreamFrame = this.source === 'dvt' ? undefined : this.sources?.getStreamFrame?.bind(this.sources);
        if (!getStreamFrame || !this.screenshotSize || this.now() < this.streamOffUntil) {
            return this.screenshot();
        }
        let frame: Buffer;
        try {
            frame = await getStreamFrame(this.udid, this.timeoutMs);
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
            const target = this.dvtExternal || this.dvtOwned ? 'DVT screenshot' : '/screenshot';
            this.warn(`${reason}; using ${target} (trying the stream again every ${Math.round(this.retryAfterMs / 1000)} s)`);
        }
        return this.screenshot();
    }

    private async screenshot(): Promise<Buffer> {
        const png = this.dvtExternal
            ? await this.dvtExternal.grab()
            : this.dvtOwned
                ? await this.dvtOwned.getScreenshot(this.udid)
                : await this.sources!.getScreenshot(this.udid);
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
