// The Node link of the one device helper (helper/device_helper.py, under
// pymobiledevice3's interpreter): screenshots, touches, hardware buttons, lock
// state and the DVT kill of an app, over Apple's developer services, without
// WebDriverAgent.
//
// One helper process serves one phone over one tunnel. It opens a service on
// the phone only when a command needs it (see the table in device_helper.py),
// so eyes that only ask for screenshots never open the HID touch service. It
// never opens a media stream (that would set UIScreen.isCaptured on the phone).
//
// Requests are JSON lines; one command is sent at a time (a queue here). A
// reply is a JSON line matched by `id`; a screenshot reply is followed by the
// raw PNG bytes (no base64).
//
// PYMOBILEDEVICE3_PYTHON overrides the interpreter
// (default ~/.local/share/uv/tools/pymobiledevice3/bin/python, the `uv tool install` location).
//
// Processes share one helper per phone through helper/shared-helper.ts.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

/** A service the helper holds open on the phone (device_helper.py lists what each one is). */
export type HelperChannel = 'touch' | 'buttons' | 'lockstate' | 'dvt' | 'capture';

/**
 * Which screenshot: 'dvt' (Instruments `takeScreenshot`, the default) or 'coredevice' (CoreDevice
 * screen capture: the one that always draws the BLE pointer; needs the Developer Disk Image).
 */
export type ScreenshotService = 'dvt' | 'coredevice';

export interface HelperDeviceInfo {
    udid: string;
    productVersion: string;
    productType: string;
    buildVersion: string;
    /** null until the touch service is open. */
    touchServiceId: number | null;
    display: HidDisplayInfo | null;
    /** The channels open on the phone right now. */
    open: HelperChannel[];
}

export interface KillResult {
    /** The process that was running, 0 when there was none. */
    pid: number;
    killed: boolean;
}

/** Where the time of the last screenshot went (ms). */
export interface ScreenshotTiming {
    service: ScreenshotService;
    /** The call to the phone, inside the helper: the phone renders and encodes the PNG, then sends it over the cable. */
    deviceMs: number;
    /** The whole command as Node saw it: request written to PNG in hand. */
    totalMs: number;
    bytes: number;
}

/** What callers need from a link; fake it in tests. */
export interface DeviceHelperHandle {
    touch(frames: HidFrame[]): Promise<HidTouchResult>;
    button(name: HidButtonName, action?: HidButtonAction, holdMs?: number): Promise<void>;
    /** One PNG of the screen as it is now. */
    screenshot(service?: ScreenshotService): Promise<Buffer>;
    lockState(): Promise<{ locked: boolean }>;
    info(): Promise<HelperDeviceInfo>;
    ping(): Promise<void>;
    /** Kills a running app over DVT process control. Rejects when it is still running afterwards. */
    kill(bundleId: string): Promise<KillResult>;
    /** Closes the named services on the phone, inside the live helper. Resolves with the channels still open. */
    release(channels: readonly HelperChannel[]): Promise<HelperChannel[]>;
    /** Stops the helper without waiting. */
    close(): void;
    /** Stops the helper and waits until its process is gone. */
    stop(): Promise<void>;
}

export interface DeviceHelperLinkOptions {
    udid: string;
    python?: string;
    transport?: 'native' | 'userspace';
    /** Tunnel setup inside the helper. Default 25 s. */
    setupTimeoutMs?: number;
    /** Default per-command timeout, counted from when the command is sent (touch adds its timeline length). Default 10 s. */
    commandTimeoutMs?: number;
    /** Replace the whole helper command line (tests run a fake helper this way). */
    spawnCommand?: { command: string; args: string[] };
}

/** Touches and buttons over CoreDevice need this iOS (touch without a media stream is only verified there). */
export const MIN_COREDEVICE_IOS_MAJOR = 27;
const TOUCH_MARGIN_MS = 5_000;
const KILL_TIMEOUT_MS = 20_000;
const STDERR_TAIL = 20;
const NEWLINE = 0x0a;

export const helperScript = fileURLToPath(new URL('./device_helper.py', import.meta.url));

export function defaultPymobiledevice3Python(): string {
    return process.env.PYMOBILEDEVICE3_PYTHON ?? path.join(homedir(), '.local/share/uv/tools/pymobiledevice3/bin/python');
}

/** CoreDevice screen capture needs the Developer Disk Image mounted (lost on every reboot): turn the helper's
 * "does not offer com.apple.coredevice.screencaptureservice" into an error that says how to fix it. */
export function explainCaptureError(error: unknown, options: { udid: string; service?: ScreenshotService }): Error {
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

interface Reply {
    fields: Record<string, unknown>;
    data: Buffer | undefined;
}

interface Pending {
    resolve: (reply: Reply) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
}

export class DeviceHelperLink implements DeviceHelperHandle {
    readonly setupMs: number;
    /** From the helper's ready line. */
    readonly productVersion: string | undefined;
    /** Timing of the last screenshot that came back. */
    lastScreenshot: ScreenshotTiming | undefined;
    private readonly pending = new Map<number, Pending>();
    private nextId = 1;
    /** The one-command-at-a-time queue: the next command is written when this settles. */
    private tail: Promise<unknown> = Promise.resolve();
    private chunks: Buffer[] = [];
    private buffered = 0;
    /** A reply line was read and its raw bytes are still coming. */
    private body: { fields: Record<string, unknown>; bytes: number } | undefined;
    private stderrTail: string[];
    private closed = false;
    private stopping = false;
    private exited = false;
    private exitError: Error | undefined;

    private constructor(
        private readonly udid: string,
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
        this.failAll(new Error(`Device helper exited (${signal ?? code})${this.lastErrors()}`));
    }

    /** Start the helper and wait until its tunnel to the phone is up. No service is open on the phone yet. */
    static async start(options: DeviceHelperLinkOptions): Promise<DeviceHelperLink> {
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
                fail(new Error(`Device helper setup timed out after ${setupTimeoutMs} ms${tail(stderrTail)}`));
            }, setupTimeoutMs + 2_000);
            child.on('error', fail);
            child.on('close', (code, signal) => fail(new Error(`Device helper exited during setup (${signal ?? code})${tail(stderrTail)}`)));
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
        return new DeviceHelperLink(options.udid, child, ready, stderrTail, options.commandTimeoutMs ?? 10_000);
    }

    /** Play a touch timeline; resolves once the helper has sent the last frame. Refused below iOS 27. */
    async touch(frames: HidFrame[]): Promise<HidTouchResult> {
        this.requireTouchIos();
        const lengthMs = frames.length ? frames[frames.length - 1].t : 0;
        const { fields } = await this.request({ cmd: 'touch', frames }, lengthMs + TOUCH_MARGIN_MS);
        return { sentMs: fields.sentMs as number[], lateMs: fields.lateMs as number, durationMs: fields.durationMs as number };
    }

    /** Press a hardware button. Refused below iOS 27. */
    async button(name: HidButtonName, action: HidButtonAction = 'press', holdMs?: number): Promise<void> {
        this.requireTouchIos();
        const message: Record<string, unknown> = { cmd: 'button', name, action };
        if (holdMs !== undefined) message.holdMs = holdMs;
        await this.request(message, this.commandTimeoutMs + (holdMs ?? 0));
    }

    async screenshot(service: ScreenshotService = 'dvt'): Promise<Buffer> {
        const started = performance.now();
        let reply: Reply;
        try {
            reply = await this.request({ cmd: 'screenshot', service });
        } catch (error) {
            throw explainCaptureError(error, { udid: this.udid, service });
        }
        if (!reply.data?.length) throw new Error('Device helper sent no screenshot');
        this.lastScreenshot = {
            service,
            deviceMs: typeof reply.fields.deviceMs === 'number' ? reply.fields.deviceMs : Number.NaN,
            totalMs: Math.round((performance.now() - started) * 10) / 10,
            bytes: reply.data.length,
        };
        return reply.data;
    }

    async lockState(): Promise<{ locked: boolean }> {
        const { fields } = await this.request({ cmd: 'lockstate' });
        return { locked: fields.locked === true };
    }

    async info(): Promise<HelperDeviceInfo> {
        const { id: _id, ok: _ok, ...info } = (await this.request({ cmd: 'info' })).fields;
        return info as unknown as HelperDeviceInfo;
    }

    async ping(): Promise<void> {
        await this.request({ cmd: 'ping' });
    }

    async kill(bundleId: string): Promise<KillResult> {
        const { fields } = await this.request({ cmd: 'kill', bundleId }, KILL_TIMEOUT_MS);
        if (fields.running === true) throw new Error(`DVT kill: ${bundleId} is still running`);
        return { pid: typeof fields.pid === 'number' ? fields.pid : 0, killed: fields.killed === true };
    }

    /**
     * Opens services on the phone before their first use and resolves with all that are open. No command
     * needs it (each opens what it uses); it is for tools that measure what an open service shows on the phone.
     */
    async open(channels: readonly HelperChannel[]): Promise<HelperChannel[]> {
        if (channels.includes('touch') || channels.includes('buttons')) this.requireTouchIos();
        const { fields } = await this.request({ cmd: 'open', channels });
        return Array.isArray(fields.open) ? fields.open as HelperChannel[] : [];
    }

    async release(channels: readonly HelperChannel[]): Promise<HelperChannel[]> {
        const { fields } = await this.request({ cmd: 'release', channels });
        return Array.isArray(fields.open) ? fields.open as HelperChannel[] : [];
    }

    /** True until close() or the helper exits. */
    get alive(): boolean {
        return !this.closed;
    }

    /** Stop the helper (stdin EOF, then SIGKILL after 3 s); pending requests fail. */
    close(): void {
        this.failAll(new Error('Device helper link closed'));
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

    private requireTouchIos(): void {
        const major = iosMajor(this.productVersion);
        if (major === undefined || major < MIN_COREDEVICE_IOS_MAJOR) throw touchNeedsIos(this.udid, this.productVersion);
    }

    /** Queues one command: it is written when every earlier one has been answered, and its timeout starts then. */
    private request(message: Record<string, unknown>, timeoutMs = this.commandTimeoutMs): Promise<Reply> {
        const run = this.tail.then(() => this.send(message, timeoutMs));
        this.tail = run.catch(() => undefined);
        return run;
    }

    private send(message: Record<string, unknown>, timeoutMs: number): Promise<Reply> {
        if (this.closed) return Promise.reject(this.exitError ?? new Error('Device helper link is closed'));
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                // The helper is serial, so a stuck command blocks every later one: give up on this helper.
                const error = new Error(`Device helper ${String(message.cmd)} timed out after ${timeoutMs} ms${this.lastErrors()}`);
                this.pending.delete(id);
                reject(error);
                this.failAll(new Error(`Device helper abandoned: ${error.message}`));
                this.close();
            }, timeoutMs);
            this.pending.set(id, { resolve, reject, timer });
            this.child.stdin.write(`${JSON.stringify({ id, ...message })}\n`);
        });
    }

    private onStdout(chunk: Buffer): void {
        this.chunks.push(chunk);
        this.buffered += chunk.length;
        for (;;) {
            if (this.body) {
                // Raw bytes of a screenshot: wait for all of them, then join the chunks once.
                if (this.buffered < this.body.bytes) return;
                const all = this.takeBuffered();
                const { fields, bytes } = this.body;
                this.body = undefined;
                this.keep(all.subarray(bytes));
                this.deliver(fields, all.subarray(0, bytes));
                continue;
            }
            if (!this.buffered) return;
            const all = this.takeBuffered();
            const end = all.indexOf(NEWLINE);
            if (end < 0) {
                this.keep(all);
                return;
            }
            this.keep(all.subarray(end + 1));
            const fields = parseJson(all.subarray(0, end).toString());
            if (!fields) continue; // not ours (a stray print)
            const bytes = typeof fields.bytes === 'number' && fields.bytes > 0 ? fields.bytes : 0;
            if (bytes) this.body = { fields, bytes };
            else this.deliver(fields, undefined);
        }
    }

    private takeBuffered(): Buffer {
        const all = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks, this.buffered);
        this.chunks = [];
        this.buffered = 0;
        return all;
    }

    private keep(rest: Buffer): void {
        if (!rest.length) return;
        this.chunks.push(rest);
        this.buffered += rest.length;
    }

    private deliver(fields: Record<string, unknown>, data: Buffer | undefined): void {
        const pending = typeof fields.id === 'number' ? this.pending.get(fields.id) : undefined;
        if (!pending) return;
        this.pending.delete(fields.id as number);
        clearTimeout(pending.timer);
        if (fields.ok === true) pending.resolve({ fields, data });
        else pending.reject(new Error(`Device helper: ${typeof fields.error === 'string' ? fields.error : 'request failed'}`));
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

function touchNeedsIos(udid: string, version: string | undefined): Error {
    return new Error(`CoreDevice control needs iOS ${MIN_COREDEVICE_IOS_MAJOR}+, phone ${udid} runs ${version ?? 'an unknown version'}`);
}

/**
 * A link that starts its helper on first use and starts a new one when the previous helper
 * has exited (or was abandoned after a timeout). A command that fails is not retried here: a
 * touch may already have partly landed.
 */
export class RestartingHelperLink implements DeviceHelperHandle {
    private link: DeviceHelperLink | undefined;
    private starting: Promise<DeviceHelperLink> | undefined;
    private closed = false;

    constructor(
        private readonly options: DeviceHelperLinkOptions,
        private readonly startLink: (options: DeviceHelperLinkOptions) => Promise<DeviceHelperLink> = (o) => DeviceHelperLink.start(o),
    ) {}

    /** Timing of the last screenshot of the running helper. */
    get lastScreenshot(): ScreenshotTiming | undefined {
        return this.link?.lastScreenshot;
    }

    touch(frames: HidFrame[]): Promise<HidTouchResult> { return this.with((link) => link.touch(frames)); }
    button(name: HidButtonName, action?: HidButtonAction, holdMs?: number): Promise<void> { return this.with((link) => link.button(name, action, holdMs)); }
    screenshot(service?: ScreenshotService): Promise<Buffer> { return this.with((link) => link.screenshot(service)); }
    lockState(): Promise<{ locked: boolean }> { return this.with((link) => link.lockState()); }
    info(): Promise<HelperDeviceInfo> { return this.with((link) => link.info()); }
    ping(): Promise<void> { return this.with((link) => link.ping()); }
    kill(bundleId: string): Promise<KillResult> { return this.with((link) => link.kill(bundleId)); }
    open(channels: readonly HelperChannel[]): Promise<HelperChannel[]> { return this.with((link) => link.open(channels)); }

    /** Nothing to close when no helper runs (a new one starts with nothing open). */
    async release(channels: readonly HelperChannel[]): Promise<HelperChannel[]> {
        if (this.closed || !this.link?.alive) return [];
        return this.link.release(channels);
    }

    close(): void {
        this.closed = true;
        this.link?.close();
        this.link = undefined;
    }

    async stop(): Promise<void> {
        this.closed = true;
        const starting = this.starting;
        const link = this.link;
        this.link = undefined;
        if (link) await link.stop();
        // A helper still starting stops itself in current() once it is up; wait for that.
        else if (starting) await starting.then((started) => started.stop(), () => undefined);
    }

    private async with<T>(run: (link: DeviceHelperLink) => Promise<T>): Promise<T> {
        return run(await this.current());
    }

    private async current(): Promise<DeviceHelperLink> {
        if (this.closed) throw new Error('Device helper link is closed');
        if (this.link?.alive) return this.link;
        this.starting ??= this.startLink(this.options).finally(() => { this.starting = undefined; });
        const link = await this.starting;
        if (this.closed) {
            link.close();
            throw new Error('Device helper link is closed');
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
