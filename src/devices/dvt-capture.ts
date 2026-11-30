// Screenshots through Apple's developer services (Instruments DVT `takeScreenshot`
// or the CoreDevice screen-capture service), without WebDriverAgent. One helper
// process (dvt/dvt_screenshot.py, under pymobiledevice3's interpreter) keeps the
// session open, so each grab costs only the screenshot itself.
//
// PYMOBILEDEVICE3_PYTHON overrides the interpreter
// (default ~/.local/share/uv/tools/pymobiledevice3/bin/python, the `uv tool install` location).

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type DvtService = 'dvt' | 'coredevice';
export type DvtTransport = 'native' | 'userspace';

export interface DvtCaptureOptions {
    udid: string;
    service?: DvtService;
    transport?: DvtTransport;
    python?: string;
    /** Tunnel + service setup. */
    setupTimeoutMs?: number;
}

/** Minimal handle for a persistent DVT screenshot session (allows fakes in tests). */
export interface DvtCaptureHandle {
    grab(timeoutMs?: number): Promise<Buffer>;
    close(): void;
}

const helperScript = fileURLToPath(new URL('./dvt/dvt_screenshot.py', import.meta.url));

export function defaultPymobiledevice3Python(): string {
    return process.env.PYMOBILEDEVICE3_PYTHON ?? path.join(homedir(), '.local/share/uv/tools/pymobiledevice3/bin/python');
}

/** CoreDevice screen capture needs the Developer Disk Image mounted (lost on every reboot): turn the helper's
 * "does not offer com.apple.coredevice.screencaptureservice" into an error that says how to fix it. */
export function explainCaptureError(error: unknown, options: Pick<DvtCaptureOptions, 'udid' | 'service'>): Error {
    const err = error instanceof Error ? error : new Error(String(error));
    if ((options.service ?? 'dvt') === 'coredevice' && /does not offer|screencaptureservice/i.test(err.message)) {
        return new Error(
            `CoreDevice screen capture is not available on ${options.udid}: the Developer Disk Image is probably not ` +
                `mounted (it is lost after every reboot). Run: pymobiledevice3 mounter auto-mount --udid ${options.udid}` +
                ` (then retry). Helper said: ${err.message}`,
        );
    }
    return err;
}

interface Pending {
    resolve: (png: Buffer) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
}

export class DvtScreenCapture implements DvtCaptureHandle {
    /** Time the helper took to open the tunnel and the service channel. */
    readonly setupMs: number;
    private buffer = Buffer.alloc(0);
    private readonly queue: Pending[] = [];
    private stderrTail: string[] = [];
    private closed = false;

    private constructor(private readonly child: ChildProcessWithoutNullStreams, setupMs: number) {
        this.setupMs = setupMs;
        child.stdout.on('data', (chunk: Buffer) => this.onData(chunk));
        child.on('error', (error) => this.failAll(error instanceof Error ? error : new Error(String(error))));
        child.on('exit', (code, signal) => this.failAll(new Error(`DVT helper exited (${signal ?? code})${this.lastError()}`)));
    }

    static async start(options: DvtCaptureOptions): Promise<DvtScreenCapture> {
        try {
            return await DvtScreenCapture.startHelper(options);
        } catch (error) {
            throw explainCaptureError(error, options);
        }
    }

    private static async startHelper(options: DvtCaptureOptions): Promise<DvtScreenCapture> {
        const service = options.service ?? 'dvt';
        const transport = options.transport ?? 'native';
        const setupTimeoutMs = options.setupTimeoutMs ?? 25_000;
        const child = spawn(options.python ?? defaultPymobiledevice3Python(), [
            '-I', helperScript,
            '--udid', options.udid,
            '--service', service,
            '--transport', transport,
            '--setup-timeout', String(setupTimeoutMs / 1000),
        ], { stdio: ['pipe', 'pipe', 'pipe'] });

        const stderrTail: string[] = [];
        const setupMs = await new Promise<number>((resolve, reject) => {
            let pending = '';
            const timer = setTimeout(() => {
                child.kill('SIGKILL');
                reject(new Error(`DVT ${service}/${transport} setup timed out after ${setupTimeoutMs} ms`));
            }, setupTimeoutMs + 2_000);
            child.on('error', (error) => { clearTimeout(timer); reject(error); });
            child.on('exit', (code) => {
                clearTimeout(timer);
                reject(new Error(`DVT ${service}/${transport} helper exited during setup (${code}): ${stderrTail.slice(-3).join(' | ')}`));
            });
            child.stderr.on('data', (chunk: Buffer) => {
                pending += chunk.toString();
                const lines = pending.split('\n');
                pending = lines.pop() ?? '';
                for (const line of lines) {
                    stderrTail.push(line);
                    if (stderrTail.length > 20) stderrTail.shift();
                    try {
                        const event = JSON.parse(line) as { event?: string; setupMs?: number };
                        if (event.event === 'ready') {
                            clearTimeout(timer);
                            resolve(event.setupMs ?? 0);
                        }
                    } catch {
                        // pymobiledevice3 log line
                    }
                }
            });
        });
        child.removeAllListeners('exit');
        child.removeAllListeners('error');
        child.stderr.removeAllListeners('data');
        const capture = new DvtScreenCapture(child, setupMs);
        capture.stderrTail = stderrTail;
        child.stderr.on('data', (chunk: Buffer) => {
            for (const line of chunk.toString().split('\n').filter(Boolean)) {
                capture.stderrTail.push(line);
                if (capture.stderrTail.length > 20) capture.stderrTail.shift();
            }
        });
        return capture;
    }

    /** One PNG of the screen as it is now. */
    grab(timeoutMs = 6_000): Promise<Buffer> {
        if (this.closed) return Promise.reject(new Error('DVT capture is closed'));
        return new Promise<Buffer>((resolve, reject) => {
            const timer = setTimeout(() => {
                // Replies are matched by order, so a late reply would shift every later one: give up on the helper.
                this.failAll(new Error(`DVT grab timed out after ${timeoutMs} ms`));
                this.close();
            }, timeoutMs);
            this.queue.push({ resolve, reject, timer });
            this.child.stdin.write('grab\n');
        });
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.child.stdin.end();
        const killer = setTimeout(() => this.child.kill('SIGKILL'), 3_000);
        killer.unref();
        this.child.once('exit', () => clearTimeout(killer));
    }

    private onData(chunk: Buffer): void {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        while (this.buffer.length >= 4) {
            const length = this.buffer.readUInt32BE(0);
            if (this.buffer.length < 4 + length) return;
            const png = this.buffer.subarray(4, 4 + length);
            this.buffer = this.buffer.subarray(4 + length);
            const next = this.queue.shift();
            if (!next) continue;
            clearTimeout(next.timer);
            if (length === 0) next.reject(new Error(`DVT grab failed${this.lastError()}`));
            else next.resolve(Buffer.from(png));
        }
    }

    private failAll(error: Error): void {
        this.closed = true;
        for (const pending of this.queue.splice(0)) {
            clearTimeout(pending.timer);
            pending.reject(error);
        }
    }

    private lastError(): string {
        const line = this.stderrTail.at(-1);
        return line ? `: ${line}` : '';
    }
}
