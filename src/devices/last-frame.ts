// The last image any process got from each phone, so the dashboard can show
// it without asking the phone for another one. Every phone's eyes are wrapped
// by withLastFrame (eyes/with-last-frame.ts), which records every image they
// return, in whatever process it runs (agent runner, MCP server,
// worker, plugin child processes, web); the web server only reads.
//
// One file per device, `<dir>/<udid>.jpg` or `.png` (captures can be either),
// written to a temp file and renamed into place so a reader never sees half
// an image. The file's modification time is set to the capture time before
// the rename, so image and time always travel together.
//
// Recording is fire-and-forget: it never blocks or fails a capture, and it is
// throttled per device (at most one write per `minIntervalMs`).

import { mkdir, rename, stat, readFile, unlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const LAST_FRAME_MIN_INTERVAL_MS = 500;

export interface LastFrame {
    image: Buffer;
    contentType: 'image/jpeg' | 'image/png';
    /** Epoch milliseconds. */
    capturedAt: number;
}

export interface LastFrameStoreOptions {
    directory: string;
    minIntervalMs?: number;
    now?: () => number;
}

const EXTENSIONS = ['jpg', 'png'] as const;
let tempCounter = 0;

/** A UDID is a file name here: keep it to characters a UDID has. */
function safeUdid(udid: string): string | undefined {
    return /^[A-Za-z0-9-]{1,100}$/.test(udid) ? udid : undefined;
}

export class LastFrameStore {
    readonly directory: string;
    private readonly minIntervalMs: number;
    private readonly now: () => number;
    private readonly lastRecordedAt = new Map<string, number>();
    /** Writes for one device run one after another, so the newest frame lands last. */
    private readonly queues = new Map<string, Promise<void>>();

    constructor(options: LastFrameStoreOptions) {
        this.directory = options.directory;
        this.minIntervalMs = options.minIntervalMs ?? LAST_FRAME_MIN_INTERVAL_MS;
        this.now = options.now ?? Date.now;
    }

    /**
     * Keep `image` as the last frame of `udid`, in the background. Returns at
     * once; the promise (for tests) settles when the write is done and never
     * rejects. Skipped when the device recorded a frame less than
     * `minIntervalMs` ago.
     */
    record(udid: string, image: Buffer, capturedAt = this.now()): Promise<void> {
        const name = safeUdid(udid);
        if (!name || !image.length) return Promise.resolve();
        const previous = this.lastRecordedAt.get(name);
        if (previous !== undefined && capturedAt - previous < this.minIntervalMs) return Promise.resolve();
        this.lastRecordedAt.set(name, capturedAt);
        const write = (this.queues.get(name) ?? Promise.resolve())
            .then(() => this.write(name, image, capturedAt))
            .catch(() => undefined);
        this.queues.set(name, write);
        void write.then(() => { if (this.queues.get(name) === write) this.queues.delete(name); });
        return write;
    }

    private async write(name: string, image: Buffer, capturedAt: number): Promise<void> {
        await mkdir(this.directory, { recursive: true });
        const extension = image[0] === 0xff && image[1] === 0xd8 ? 'jpg' : 'png';
        const target = path.join(this.directory, `${name}.${extension}`);
        const temp = path.join(this.directory, `.${name}.${process.pid}.${tempCounter += 1}.tmp`);
        try {
            await writeFile(temp, image);
            const time = new Date(capturedAt);
            await utimes(temp, time, time);
            await rename(temp, target);
        } catch (error) {
            await unlink(temp).catch(() => undefined);
            throw error;
        }
        // A frame in the other format is now older; drop it so it can't win.
        const other = extension === 'jpg' ? 'png' : 'jpg';
        await unlink(path.join(this.directory, `${name}.${other}`)).catch(() => undefined);
    }

    /** The last frame recorded for `udid` by any process, or undefined when there is none. */
    async read(udid: string): Promise<LastFrame | undefined> {
        const name = safeUdid(udid);
        if (!name) return;
        const found = await Promise.all(EXTENSIONS.map(async (extension) => {
            const file = path.join(this.directory, `${name}.${extension}`);
            const info = await stat(file).catch(() => undefined);
            return info ? { file, extension, capturedAt: info.mtimeMs } : undefined;
        }));
        const newest = found.filter((entry) => entry !== undefined).sort((a, b) => b.capturedAt - a.capturedAt)[0];
        if (!newest) return;
        const image = await readFile(newest.file).catch(() => undefined);
        if (!image) return;
        return {
            image,
            contentType: newest.extension === 'jpg' ? 'image/jpeg' : 'image/png',
            capturedAt: Math.round(newest.capturedAt),
        };
    }

    /** When the last frame of `udid` was captured (epoch ms), without reading it. */
    async capturedAt(udid: string): Promise<number | undefined> {
        const name = safeUdid(udid);
        if (!name) return;
        const times = await Promise.all(EXTENSIONS.map((extension) =>
            stat(path.join(this.directory, `${name}.${extension}`)).then((info) => info.mtimeMs, () => undefined)));
        const valid = times.filter((time) => time !== undefined);
        return valid.length ? Math.round(Math.max(...valid)) : undefined;
    }
}

/**
 * The store every process shares: `.wda/last-frame/` under the working
 * directory, or LAST_FRAME_DIR. LAST_FRAME_DIR=off turns recording off (the
 * test suite does this so fake captures never land next to real ones).
 */
export function lastFrameDirectory(env: NodeJS.ProcessEnv = process.env): string | undefined {
    const configured = env.LAST_FRAME_DIR;
    if (configured === 'off') return;
    return path.resolve(configured || '.wda/last-frame');
}

let shared: LastFrameStore | null | undefined;

/** The process-wide store, or null when recording is off. */
export function sharedLastFrameStore(): LastFrameStore | null {
    if (shared === undefined) {
        const directory = lastFrameDirectory();
        shared = directory ? new LastFrameStore({ directory }) : null;
    }
    return shared;
}
