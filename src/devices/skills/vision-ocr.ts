// Apple Vision OCR (the Live Text engine), the default OCR engine on macOS.
// Much better than Tesseract on text drawn over video, and about 100 ms for a
// whole screen (compared on 775 recorded frames, 2026-12-05).
//
// vision-ocr.swift is compiled with swiftc on first use, into
// ~/Library/Caches/phone-farm/ under a hash of its source, then warmed up in
// the background: macOS spends 20-45 s on the first text request of each new
// binary (see the .swift file), and calls use Tesseract until the warm-up has
// written its marker. Then one long-lived process reads one image at a time.
// Vision can hang forever on a request (seen once in 1,800), so every request
// has a timeout: on a timeout or a crash the process is killed, the waiting
// calls get `undefined` (src/devices/skills/ocr.ts then uses Tesseract), and
// the next call starts a new process. `undefined` also means Vision is
// unavailable (not macOS, no swiftc, OCR_ENGINE=tesseract) or not warm yet.

import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { mkdir, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
// The real timers: a test's fast clock (test/fake-farm-bench.ts) replaces the global setTimeout, which
// would fire these timeouts at once.
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import type { OcrWord } from './ocr.js';

const SOURCE = fileURLToPath(new URL('./vision-ocr.swift', import.meta.url));
/** A request that takes longer is treated as hung. Normal: 20-250 ms. */
const REQUEST_TIMEOUT_MS = 10_000;
/** The first request of a process on a warm binary: about 300 ms. */
const FIRST_REQUEST_TIMEOUT_MS = 30_000;

interface Reply { id: string; ms: number; words: { text: string; confidence: number; box: [number, number, number, number] }[]; error?: string }
interface Request { id: string; image: Buffer; resolve: (words: OcrWord[] | undefined) => void }
interface Helper {
    process: ChildProcessWithoutNullStreams;
    /** Waiting their turn: the helper gets one image at a time, so a timeout only times that image's own work. */
    queue: Request[];
    current?: { request: Request; timer: NodeJS.Timeout };
    answered: boolean;
}

let files: { binary: string; marker: string } | undefined;
let preparing = false;
let gaveUp = false;
let helper: Helper | undefined;
let nextId = 0;

export function visionEnabled(): boolean {
    return process.platform === 'darwin' && process.env.OCR_ENGINE !== 'tesseract';
}

function paths(): { binary: string; marker: string } {
    if (!files) {
        const hash = createHash('sha256').update(readFileSync(SOURCE)).digest('hex').slice(0, 12);
        const binary = path.join(homedir(), 'Library', 'Caches', 'phone-farm', `vision-ocr-${hash}`);
        files = { binary, marker: `${binary}.warm` };
    }
    return files;
}

/** Compiles the helper if needed and warms it up, in a detached process that finishes even if this one exits. */
async function prepare({ binary, marker }: { binary: string; marker: string }): Promise<void> {
    if (!existsSync(binary)) {
        await mkdir(path.dirname(binary), { recursive: true });
        // Built under a temporary name, then renamed: two processes may compile at once.
        // (Renaming is fine here: it comes before the warm-up, which is tied to the final path.)
        const temporary = `${binary}.${process.pid}.tmp`;
        await promisify(execFile)('swiftc', ['-O', SOURCE, '-o', temporary], { timeout: 300_000 });
        await rename(temporary, binary);
    }
    console.log('Vision OCR: warming up (once per build, 20-45 s); Tesseract until then');
    await new Promise<void>((resolve) => {
        const child = spawn(binary, ['--warm', marker], { detached: true, stdio: 'ignore' });
        child.on('exit', () => resolve());
        child.on('error', () => resolve());
        child.unref();
    });
    if (!existsSync(marker)) throw new Error('the warm-up ended without reading its test word');
    console.log('Vision OCR: ready');
}

/** The helper binary when it is compiled and warm; otherwise starts preparing it and returns undefined. */
function ready(): string | undefined {
    if (gaveUp) return undefined;
    const current = paths();
    if (existsSync(current.marker)) return current.binary;
    if (!preparing) {
        preparing = true;
        prepare(current)
            .catch((error: unknown) => {
                gaveUp = true;
                console.warn(`Vision OCR: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}; using Tesseract`);
            })
            .finally(() => { preparing = false; });
    }
    return undefined;
}

function stop(reason: string): void {
    const current = helper;
    if (!current) return;
    helper = undefined;
    current.process.kill('SIGKILL');
    const waiting = [...(current.current ? [current.current.request] : []), ...current.queue];
    if (current.current) clearTimeout(current.current.timer);
    current.current = undefined;
    current.queue = [];
    for (const request of waiting) request.resolve(undefined);
    if (waiting.length) console.warn(`Vision OCR: ${reason}; ${waiting.length} request(s) fall back to Tesseract`);
}

type Refable = { ref?: () => void; unref?: () => void };
const unrefStream = (stream: unknown) => (stream as Refable).unref?.();
const refStream = (stream: unknown) => (stream as Refable).ref?.();

/** Sends the next queued image, if the helper is free. Keeps Node running while there is work, not when idle. */
function pump(current: Helper): void {
    if (!current.current) {
        const request = current.queue.shift();
        if (request) {
            const first = !current.answered;
            const timeout = first ? FIRST_REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
            const timer = setTimeout(() => {
                if (helper !== current) return;
                // A slow first answer means the binary went cold again (a macOS update?): warm it up again.
                if (first) rmSync(paths().marker, { force: true });
                stop(`no answer in ${timeout / 1000} s`);
            }, timeout);
            timer.unref();
            current.current = { request, timer };
            current.process.stdin.write(`${JSON.stringify({ id: request.id, image: request.image.toString('base64') })}\n`);
        }
    }
    if (current.current) { current.process.ref(); refStream(current.process.stdout); }
    else { current.process.unref(); unrefStream(current.process.stdout); }
}

function start(file: string): Helper {
    const child = spawn(file, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    const current: Helper = { process: child, queue: [], answered: false };
    createInterface({ input: child.stdout }).on('line', (line) => {
        let reply: Reply;
        try { reply = JSON.parse(line) as Reply; } catch { return; }
        const working = current.current;
        if (!working || working.request.id !== reply.id) return;
        current.answered = true;
        clearTimeout(working.timer);
        current.current = undefined;
        working.request.resolve(reply.error ? undefined : reply.words.map((word) => ({
            text: word.text,
            x: word.box[0], y: word.box[1], width: word.box[2], height: word.box[3],
            // Tesseract's 0-100 scale, so the callers' thresholds still apply: 1 → 100, 0.5 → 50, 0.3 → 30.
            confidence: Math.round(word.confidence * 100),
        })));
        pump(current);
    });
    child.stderr.resume();
    child.stdin.on('error', () => undefined);
    child.on('exit', () => { if (helper === current) stop('the helper exited'); });
    // An idle helper doesn't keep Node running; one at work does (see pump).
    child.unref();
    for (const stream of [child.stdin, child.stdout, child.stderr]) unrefStream(stream);
    return current;
}

/** The words of an encoded image (PNG/JPEG), all of them, or undefined when Vision is unavailable or failed. */
export async function recognizeWithVision(image: Buffer): Promise<OcrWord[] | undefined> {
    if (!visionEnabled()) return undefined;
    const file = ready();
    if (!file) return undefined;
    helper ??= start(file);
    const current = helper;
    return new Promise((resolve) => {
        current.queue.push({ id: String(nextId++), image, resolve });
        pump(current);
    });
}

/** Stops the helper (tests, shutdown). The next call starts a new one. */
export function stopVisionOcr(): void {
    stop('stopped');
}
