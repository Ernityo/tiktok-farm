// Touches, hardware buttons, screenshots and lock state for an iOS 27+ iPhone over
// CoreDevice, without WebDriverAgent. One helper process per phone
// (coredevice/hid_helper.py, under pymobiledevice3's interpreter) keeps the HID
// service and a DVT screenshot channel open over the native tunnel. It never opens
// a media stream (that would set UIScreen.isCaptured on the phone).
//
// Requests and replies are JSON lines matched by `id`, one command at a time on
// the helper side. PYMOBILEDEVICE3_PYTHON overrides the interpreter.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defaultPymobiledevice3Python } from '../dvt-capture.js';

/** One finger in a touch frame. x, y are already in 0–65535 touch space (portrait). */
export interface HidContact {
    /** 0..4, stable while the finger is down. */
    id: number;
    x: number;
    y: number;
    /** false = this finger lifts here (sent once, then left out of later frames). */
    down: boolean;
}

export interface HidFrame {
    /** Milliseconds since the start of the gesture; non-decreasing. */
    t: number;
    contacts: HidContact[];
}

export interface HidTouchResult {
    /** When the helper actually sent each frame, ms from the gesture start. */
    sentMs: number[];
    /** Worst lateness of a frame against its `t`. */
    lateMs: number;
    durationMs: number;
}

export type HidButtonName = 'home' | 'lock' | 'volumeUp' | 'volumeDown';
export type HidButtonAction = 'press' | 'down' | 'up';

export interface HidDisplayInfo {
    /** Pixels, portrait. */
    nativeSize?: [number, number];
    /** Points, portrait (nativeSize / pointScale). */
    pointSize?: [number, number];
    pointScale?: number;
    currentOrientation?: string;
    [key: string]: unknown;
}

export interface HidDeviceInfo {
    udid: string;
    productVersion: string;
    productType: string;
    buildVersion: string;
    touchServiceId: number;
    display: HidDisplayInfo | null;
}

/** What callers need from a link; fake it in tests. */
export interface HidLinkHandle {
    touch(frames: HidFrame[]): Promise<HidTouchResult>;
    button(name: HidButtonName, action?: HidButtonAction, holdMs?: number): Promise<void>;
    screenshot(): Promise<Buffer>;
    lockState(): Promise<{ locked: boolean }>;
    info(): Promise<HidDeviceInfo>;
    ping(): Promise<void>;
    close(): void;
}

export interface CoreDeviceHidLinkOptions {
    udid: string;
    python?: string;
    transport?: 'native' | 'userspace';
    /** Tunnel + channel setup inside the helper. Default 25 s. */
    setupTimeoutMs?: number;
    /** Default per-command timeout (touch adds its timeline length). Default 10 s. */
    commandTimeoutMs?: number;
    /** Replace the whole helper command line (tests run a fake helper this way). */
    spawnCommand?: { command: string; args: string[] };
}

export const MIN_COREDEVICE_IOS_MAJOR = 27;
const TOUCH_MARGIN_MS = 5_000;
const STDERR_TAIL = 20;

const helperScript = fileURLToPath(new URL('./hid_helper.py', import.meta.url));

interface Pending {
    resolve: (reply: Record<string, unknown>) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
}

export class CoreDeviceHidLink implements HidLinkHandle {
    readonly setupMs: number;
    /** From the helper's ready line. */
    readonly productVersion: string | undefined;
    private readonly pending = new Map<number, Pending>();
    private nextId = 1;
    private stdoutRest = '';
    private stderrTail: string[];
    private closed = false;
    private stopping = false;
    private exited = false;
    private exitError: Error | undefined;

    private constructor(
        private readonly child: ChildProcessWithoutNullStreams,
        ready: { setupMs?: number; productVersion?: string },
        stderrTail: string[],
        private readonly commandTimeoutMs: number,
    ) {
        this.setupMs = ready.setupMs ?? 0;
        this.productVersion = ready.productVersion;
        this.stderrTail = stderrTail;
        child.stdout.on('data', (chunk: Buffer) => this.onStdout(chunk));
        child.stderr.on('data', (chunk: Buffer) => this.pushStderr(chunk.toString()));
        child.on('error', (error) => this.failAll(error instanceof Error ? error : new Error(String(error))));
        child.on('close', (code, signal) => this.onExit(code, signal));
        child.stdin.on('error', () => { /* the exit handler reports it */ });
    }

    private onExit(code: number | null, signal: NodeJS.Signals | null): void {
        this.exited = true;
        this.failAll(new Error(`CoreDevice HID helper exited (${signal ?? code})${this.lastErrors()}`));
    }

    /** Start the helper and wait until its HID and screenshot channels are open. */
    static async start(options: CoreDeviceHidLinkOptions): Promise<CoreDeviceHidLink> {
        const setupTimeoutMs = options.setupTimeoutMs ?? 25_000;
        const { command, args } = options.spawnCommand ?? {
            command: options.python ?? defaultPymobiledevice3Python(),
            args: [
                '-I', helperScript,
                '--udid', options.udid,
                '--transport', options.transport ?? 'native',
                '--setup-timeout', String(setupTimeoutMs / 1000),
            ],
        };
        const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
        const stderrTail: string[] = [];
        const ready = await new Promise<{ setupMs?: number; productVersion?: string }>((resolve, reject) => {
            let rest = '';
            const fail = (error: Error) => { clearTimeout(timer); reject(error); };
            const timer = setTimeout(() => {
                child.kill('SIGKILL');
                fail(new Error(`CoreDevice HID helper setup timed out after ${setupTimeoutMs} ms${tail(stderrTail)}`));
            }, setupTimeoutMs + 2_000);
            child.on('error', fail);
            child.on('close', (code, signal) => fail(new Error(`CoreDevice HID helper exited during setup (${signal ?? code})${tail(stderrTail)}`)));
            child.stderr.on('data', (chunk: Buffer) => {
                rest += chunk.toString();
                const lines = rest.split('\n');
                rest = lines.pop() ?? '';
                for (const line of lines) {
                    if (!line) continue;
                    stderrTail.push(line);
                    if (stderrTail.length > STDERR_TAIL) stderrTail.shift();
                    const event = parseJson(line);
                    if (event?.event === 'ready') {
                        clearTimeout(timer);
                        resolve(event as { setupMs?: number; productVersion?: string });
                    }
                }
            });
        });
        child.removeAllListeners('close');
        child.removeAllListeners('error');
        child.stderr.removeAllListeners('data');
        return new CoreDeviceHidLink(child, ready, stderrTail, options.commandTimeoutMs ?? 10_000);
    }

    /** Play a touch timeline; resolves once the helper has sent the last frame. */
    async touch(frames: HidFrame[]): Promise<HidTouchResult> {
        const lengthMs = frames.length ? frames[frames.length - 1].t : 0;
        const reply = await this.request({ cmd: 'touch', frames }, lengthMs + TOUCH_MARGIN_MS);
        return { sentMs: reply.sentMs as number[], lateMs: reply.lateMs as number, durationMs: reply.durationMs as number };
    }

    async button(name: HidButtonName, action: HidButtonAction = 'press', holdMs?: number): Promise<void> {
        const message: Record<string, unknown> = { cmd: 'button', name, action };
        if (holdMs !== undefined) message.holdMs = holdMs;
        await this.request(message, this.commandTimeoutMs + (holdMs ?? 0));
    }

    async screenshot(): Promise<Buffer> {
        const reply = await this.request({ cmd: 'screenshot' });
        if (typeof reply.png !== 'string' || !reply.png) throw new Error('CoreDevice HID helper sent no screenshot');
        return Buffer.from(reply.png, 'base64');
    }

    async lockState(): Promise<{ locked: boolean }> {
        const reply = await this.request({ cmd: 'lockstate' });
        return { locked: reply.locked === true };
    }

    async info(): Promise<HidDeviceInfo> {
        const { id: _id, ok: _ok, ...info } = await this.request({ cmd: 'info' });
        return info as unknown as HidDeviceInfo;
    }

    async ping(): Promise<void> {
        await this.request({ cmd: 'ping' });
    }

    /** True until close() or the helper exits. */
    get alive(): boolean {
        return !this.closed;
    }

    /** Stop the helper (stdin EOF, then SIGKILL after 3 s); pending requests fail. */
    close(): void {
        this.failAll(new Error('CoreDevice HID link closed'));
        if (this.stopping) return;
        this.stopping = true;
        if (this.exited) return;
        this.child.stdin.end();
        const killer = setTimeout(() => this.child.kill('SIGKILL'), 3_000);
        killer.unref();
        this.child.once('exit', () => clearTimeout(killer));
    }

    /** close(), then waits until the helper process is gone (at most the 3 s before SIGKILL, plus a little). */
    async stop(): Promise<void> {
        this.close();
        if (this.exited) return;
        await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 5_000);
            this.child.once('close', () => { clearTimeout(timer); resolve(); });
        });
    }

    private request(message: Record<string, unknown>, timeoutMs = this.commandTimeoutMs): Promise<Record<string, unknown>> {
        if (this.closed) return Promise.reject(this.exitError ?? new Error('CoreDevice HID link is closed'));
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                // Replies carry their id, so a late one is just dropped; the helper is serial, though,
                // so a stuck command blocks every later one: give up on this helper.
                const error = new Error(`CoreDevice HID ${String(message.cmd)} timed out after ${timeoutMs} ms${this.lastErrors()}`);
                this.pending.delete(id);
                reject(error);
                this.failAll(new Error(`CoreDevice HID helper abandoned: ${error.message}`));
                this.close();
            }, timeoutMs);
            this.pending.set(id, { resolve, reject, timer });
            this.child.stdin.write(`${JSON.stringify({ id, ...message })}\n`);
        });
    }

    private onStdout(chunk: Buffer): void {
        this.stdoutRest += chunk.toString();
        const lines = this.stdoutRest.split('\n');
        this.stdoutRest = lines.pop() ?? '';
        for (const line of lines) {
            if (!line.trim()) continue;
            const reply = parseJson(line);
            if (!reply) continue;
            const pending = typeof reply.id === 'number' ? this.pending.get(reply.id) : undefined;
            if (!pending) continue;
            this.pending.delete(reply.id as number);
            clearTimeout(pending.timer);
            if (reply.ok === true) pending.resolve(reply);
            else pending.reject(new Error(`CoreDevice HID: ${typeof reply.error === 'string' ? reply.error : 'request failed'}`));
        }
    }

    private pushStderr(text: string): void {
        for (const line of text.split('\n')) {
            if (!line) continue;
            this.stderrTail.push(line);
            if (this.stderrTail.length > STDERR_TAIL) this.stderrTail.shift();
        }
    }

    private failAll(error: Error): void {
        if (!this.closed) {
            this.closed = true;
            this.exitError = error;
        }
        for (const [id, pending] of this.pending) {
            this.pending.delete(id);
            clearTimeout(pending.timer);
            pending.reject(error);
        }
    }

    private lastErrors(): string {
        return tail(this.stderrTail);
    }
}

/**
 * Start a link and refuse phones below iOS 27 (touch without a media stream is only
 * verified there, and the stream would set isCaptured).
 */
export async function startCoreDeviceHidLink(options: CoreDeviceHidLinkOptions): Promise<CoreDeviceHidLink> {
    const link = await CoreDeviceHidLink.start(options);
    const major = iosMajor(link.productVersion ?? (await link.info()).productVersion);
    if (major === undefined || major < MIN_COREDEVICE_IOS_MAJOR) {
        link.close();
        throw new Error(`CoreDevice control needs iOS ${MIN_COREDEVICE_IOS_MAJOR}+, phone ${options.udid} runs ${link.productVersion ?? 'an unknown version'}`);
    }
    return link;
}

/**
 * A link that starts its helper on first use and starts a new one when the previous helper
 * has exited (or was abandoned after a timeout). A command that fails is not retried: a
 * touch may already have partly landed.
 */
export class RestartingHidLink implements HidLinkHandle {
    private link: CoreDeviceHidLink | undefined;
    private starting: Promise<CoreDeviceHidLink> | undefined;
    private closed = false;

    constructor(
        private readonly options: CoreDeviceHidLinkOptions,
        private readonly startLink: (options: CoreDeviceHidLinkOptions) => Promise<CoreDeviceHidLink> = startCoreDeviceHidLink,
    ) {}

    touch(frames: HidFrame[]): Promise<HidTouchResult> { return this.with((link) => link.touch(frames)); }
    button(name: HidButtonName, action?: HidButtonAction, holdMs?: number): Promise<void> { return this.with((link) => link.button(name, action, holdMs)); }
    screenshot(): Promise<Buffer> { return this.with((link) => link.screenshot()); }
    lockState(): Promise<{ locked: boolean }> { return this.with((link) => link.lockState()); }
    info(): Promise<HidDeviceInfo> { return this.with((link) => link.info()); }
    ping(): Promise<void> { return this.with((link) => link.ping()); }

    close(): void {
        this.closed = true;
        this.link?.close();
        this.link = undefined;
    }

    private async with<T>(run: (link: CoreDeviceHidLink) => Promise<T>): Promise<T> {
        return run(await this.current());
    }

    private async current(): Promise<CoreDeviceHidLink> {
        if (this.closed) throw new Error('CoreDevice HID link is closed');
        if (this.link?.alive) return this.link;
        this.starting ??= this.startLink(this.options).finally(() => { this.starting = undefined; });
        const link = await this.starting;
        if (this.closed) {
            link.close();
            throw new Error('CoreDevice HID link is closed');
        }
        this.link = link;
        return link;
    }
}

export function iosMajor(version: string | undefined): number | undefined {
    const major = Number.parseInt(version ?? '', 10);
    return Number.isFinite(major) ? major : undefined;
}

// ---- pure helpers for building timelines ----

export const HID_COORD_MAX = 65_535;

/** A screen point (portrait points) to 0–65535 touch space, clamped and rounded. */
export function pointToHid(
    point: { x: number; y: number },
    screen: { width: number; height: number },
): { x: number; y: number } {
    return { x: axisToHid(point.x, screen.width), y: axisToHid(point.y, screen.height) };
}

function axisToHid(value: number, size: number): number {
    if (!(size > 0)) throw new Error(`screen size must be positive, got ${size}`);
    const scaled = Math.round((value / size) * HID_COORD_MAX);
    return Math.min(HID_COORD_MAX, Math.max(0, Number.isFinite(scaled) ? scaled : 0));
}

/**
 * A single-finger timeline from path samples already in touch space: the finger is down on
 * every sample, then a release frame repeats the last point at the last sample's time.
 * Times are shifted so the first sample is at t = 0.
 */
export function singleFingerFrames(path: Array<{ x: number; y: number; t: number }>, contactId = 0): HidFrame[] {
    if (path.length === 0) throw new Error('a touch path needs at least one point');
    const start = path[0].t;
    let previous = 0;
    const frames: HidFrame[] = path.map((p) => {
        const t = Math.max(previous, Math.round(p.t - start));
        previous = t;
        return { t, contacts: [{ id: contactId, x: clampHid(p.x), y: clampHid(p.y), down: true }] };
    });
    const last = frames[frames.length - 1];
    const { x, y } = last.contacts[0];
    frames.push({ t: last.t, contacts: [{ id: contactId, x, y, down: false }] });
    return frames;
}

function clampHid(value: number): number {
    return Math.min(HID_COORD_MAX, Math.max(0, Math.round(value)));
}

function parseJson(line: string): Record<string, unknown> | undefined {
    try {
        const value = JSON.parse(line) as unknown;
        return value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
    } catch {
        return undefined; // pymobiledevice3 log line
    }
}

function tail(lines: string[]): string {
    return lines.length ? `: ${lines.slice(-3).join(' | ')}` : '';
}
