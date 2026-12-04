// Every screenshot a run takes, kept in the run folder: whatever asked for it
// (a video decision, an OCR read, an account check, a comment flow, unlock,
// typing, a progress-bar reading), so any decision can be looked at afterwards
// on the exact image it was made from.
//
// Every phone's eyes are wrapped by withCaptureLog (through withLastFrame,
// eyes/with-last-frame.ts). While a capture log is started for a phone
// (startCaptureLog, by the agent session once its run folder exists), each
// image those eyes return is written to that folder:
//
//   cap-000001.jpg ...  the images, numbered in capture order
//   captures.jsonl      one line per capture: when, after which video, frame or
//                       lossless, and the code that asked for it
//
// Stream frames (JPEG) are kept as captured. Lossless PNGs (CoreDevice, DVT,
// WDA's fallback) are kept as JPEG quality 90: a PNG is ~1 MB and a session
// takes a capture about every second. An image identical to the previous one
// is not written again (its line points at the earlier file).
//
// Captures taken while no log runs (unlock, opening the app, the feed) are
// held in memory, the last EARLY_CAPTURES of them, and written first when the
// log starts, marked `beforeStart`.
//
// Writing never blocks or fails a capture. CAPTURE_LOG=off turns it off (the
// test suite does this).

import { createHash } from 'node:crypto';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';

import type { Eyes } from '../phone.js';

export const CAPTURE_INDEX = 'captures.jsonl';
export const EARLY_CAPTURES = 40;
/** Held captures older than this are dropped: they belong to an earlier run. */
const EARLY_MAX_AGE_MS = 10 * 60_000;
const PNG_AS_JPEG_QUALITY = 90;

export interface CaptureEntry {
    /** Capture number in this run (1, 2, ...). */
    n: number;
    /** The image in the run folder; for a repeat, the earlier capture's file. */
    file: string;
    /** The image was identical to capture `sameAs`: no new file was written. */
    sameAs?: number;
    at: string;
    /** 'frame' (eyes.frame(): the fast capture) or 'lossless' (eyes.lossless()). */
    kind: 'frame' | 'lossless';
    /** What the eyes returned; a PNG is stored as JPEG. */
    format: 'jpeg' | 'png';
    grabMs: number;
    /** Videos the session had seen when it was taken (0: none yet). The frame a video is judged on comes just before that video's number goes up. */
    afterVideo?: number;
    /** Taken before the log started (unlock, opening the app). */
    beforeStart?: true;
    /** The code that asked for it, innermost first: "tiktok/account.ts:136 verifyAccount". */
    where: string[];
}

interface PendingCapture {
    image: Buffer;
    at: number;
    kind: CaptureEntry['kind'];
    grabMs: number;
    where: string[];
}

export class CaptureLog {
    readonly udid: string;
    readonly directory: string;
    private count = 0;
    private video: number | undefined;
    private last: { hash: string; n: number; file: string } | undefined;
    private queue: Promise<void> = Promise.resolve();
    private stopped = false;

    constructor(udid: string, directory: string) {
        this.udid = udid;
        this.directory = directory;
    }

    /** Videos the session has seen so far; later captures are tagged with it. */
    setVideo(video: number): void {
        this.video = video;
    }

    get captures(): number {
        return this.count;
    }

    /** Queues one capture's write. Never throws. */
    add(capture: PendingCapture, extra: { beforeStart?: true } = {}): void {
        if (this.stopped) return;
        this.count += 1;
        const n = this.count;
        const video = this.video;
        this.queue = this.queue
            .then(() => this.write(n, video, capture, extra))
            .catch(() => undefined);
    }

    private async write(n: number, video: number | undefined, capture: PendingCapture, extra: { beforeStart?: true }): Promise<void> {
        const format = capture.image[0] === 0xff && capture.image[1] === 0xd8 ? 'jpeg' : 'png';
        const hash = createHash('sha1').update(capture.image).digest('hex');
        const repeat = this.last && this.last.hash === hash ? this.last : undefined;
        let file: string;
        if (repeat) {
            file = repeat.file;
        } else {
            file = `cap-${String(n).padStart(6, '0')}.jpg`;
            const bytes = format === 'jpeg' ? capture.image : await sharp(capture.image).jpeg({ quality: PNG_AS_JPEG_QUALITY }).toBuffer();
            await mkdir(this.directory, { recursive: true });
            await writeFile(path.join(this.directory, file), bytes);
            this.last = { hash, n, file };
        }
        const entry: CaptureEntry = {
            n, file, ...(repeat ? { sameAs: repeat.n } : {}),
            at: new Date(capture.at).toISOString(), kind: capture.kind, format, grabMs: capture.grabMs,
            ...(video !== undefined ? { afterVideo: video } : {}), ...extra, where: capture.where,
        };
        await appendFile(path.join(this.directory, CAPTURE_INDEX), `${JSON.stringify(entry)}\n`);
    }

    /** Waits for the queued writes; later captures are not recorded. */
    async stop(): Promise<void> {
        this.stopped = true;
        await this.queue;
    }
}

const active = new Map<string, CaptureLog>();
const early = new Map<string, PendingCapture[]>();

/**
 * Starts recording every capture of `udid` into `directory` (replacing a log
 * already running for it), after the captures held since the last log.
 */
export function startCaptureLog(udid: string, directory: string): CaptureLog {
    const previous = active.get(udid);
    if (previous) void previous.stop();
    const log = new CaptureLog(udid, directory);
    active.set(udid, log);
    const held = early.get(udid) ?? [];
    early.delete(udid);
    const since = Date.now() - EARLY_MAX_AGE_MS;
    for (const capture of held) if (capture.at >= since) log.add(capture, { beforeStart: true });
    return log;
}

/** The log recording `udid` now, if any. */
export function captureLogFor(udid: string): CaptureLog | undefined {
    return active.get(udid);
}

/** Stops `udid`'s log (only `log`, when given) and waits for its writes. */
export async function stopCaptureLog(udid: string, log?: CaptureLog): Promise<void> {
    const current = active.get(udid);
    if (!current || (log && current !== log)) return;
    active.delete(udid);
    await current.stop();
}

function record(udid: string, capture: PendingCapture): void {
    const log = active.get(udid);
    if (log) {
        log.add(capture);
        return;
    }
    const held = early.get(udid) ?? [];
    held.push(capture);
    if (held.length > EARLY_CAPTURES) held.splice(0, held.length - EARLY_CAPTURES);
    early.set(udid, held);
}

/** Frames of these files are the capture plumbing, not the code that asked. */
const PLUMBING = /[\\/]src[\\/]devices[\\/]eyes[\\/]|node:internal|node_modules/;

/**
 * The code that asked for a capture, from a stack taken when it was asked:
 * up to `depth` frames past the eyes, as "folder/file.ts:line function".
 */
export function captureCaller(stack: string | undefined, depth = 4): string[] {
    const frames: string[] = [];
    for (const line of (stack ?? '').split('\n').slice(1)) {
        if (PLUMBING.test(line)) continue;
        const match = /at (?:async )?(?:(.+?) \()?(?:file:\/\/)?([^()]+?):(\d+):\d+\)?\s*$/.exec(line.trim());
        if (!match) continue;
        const [, fn, file, lineNumber] = match;
        const relative = /[\\/]src[\\/](.+)$/.exec(file!)?.[1] ?? path.basename(file!);
        const name = fn?.replace(/^(?:Object\.|async )/, '');
        frames.push(`${relative.replace(/\\/g, '/')}:${lineNumber}${name && name !== '<anonymous>' ? ` ${name}` : ''}`);
        if (frames.length >= depth) break;
    }
    return frames;
}

/**
 * `eyes`, with every image they return recorded in `udid`'s capture log (or
 * held until one starts). Off when CAPTURE_LOG=off: the eyes come back as they are.
 */
export function withCaptureLog(eyes: Eyes, udid: string, enabled = process.env.CAPTURE_LOG !== 'off'): Eyes {
    if (!enabled) return eyes;
    const wrap = (kind: CaptureEntry['kind'], grab: () => Promise<Buffer>) => async (): Promise<Buffer> => {
        // Taken before the await: after it, the caller's frames are gone from the stack.
        const { stack } = new Error();
        const startedAt = Date.now();
        const image = await grab();
        try {
            const at = Date.now();
            if (image.length) record(udid, { image, at, kind, grabMs: at - startedAt, where: captureCaller(stack) });
        } catch { /* recording must never fail a capture */ }
        return image;
    };
    return {
        frame: wrap('frame', () => eyes.frame()),
        lossless: wrap('lossless', () => eyes.lossless()),
        close: () => eyes.close(),
    };
}
