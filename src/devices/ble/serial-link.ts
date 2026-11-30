// Serial link to the ESP32 BLE HID mouse (firmware/ble-hid/BleHid.ino), hardened against UART and BLE
// hiccups. Ported from iphone-research/control/red/ble/ble_hid.py (the transport half; path planning,
// cursor tracking and the RemoteControl live in later files under src/devices/ble/).
//
// What this layer guarantees:
// - Every command is checked against the firmware's "#ok|<line>" echo. A lost or garbled UART byte would
//   otherwise run a different move ("m 24 0" -> "m 2 0") and still answer #ok. A mismatch is a fault:
//   the link is resynced and the gesture in flight is reported for redo (BleLinkError), never ignored.
// - Health via "#pong": report drops or a notify() retry burst mark the pointer position as lost; a burst
//   also slows report pacing (backpressure). A down link is recovered (waits for the phone to resubscribe)
//   instead of aborting.
// - Press/release are idempotent state reports ("b 1" / "b 0" set the button mask). A hiccup during a hold
//   re-asserts the same level instead of releasing and redoing, which would be a double tap. If the ESP32
//   rebooted or the phone disconnected mid-hold, the press may already have landed: BlePressUncertainError,
//   which runGesture() never retries.
//
// Opening the port: DTR asserted and RTS deasserted, then flush input. Any other combination resets the
// ESP32 (auto-reset circuit) or leaves the line full of junk bytes. See NodeSerialTransport.open().

import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

export const BLE_BAUD_RATE = 460_800;

/** A byte stream to the ESP32 (the real serial port, or a fake in tests). */
export interface SerialTransport {
    readonly isOpen: boolean;
    /** Open the port. Must leave DTR asserted, RTS deasserted, and the input buffer flushed. */
    open(): Promise<void>;
    write(data: string): Promise<void>;
    /** Discard bytes received but not read yet. */
    flushInput(): Promise<void>;
    close(): Promise<void>;
    /** Register the receive/close callbacks (called once by the link). */
    attach(handlers: { onData(chunk: Buffer): void; onClose(error?: Error): void }): void;
}

/** "#pong <connected> <encrypted> <kb_sub> <mouse_sub> <dgt_sub> <conn_interval_ms> <notify_retries> <drops> <bonds> <advertising>" */
export interface BlePong {
    connected: boolean;
    encrypted: boolean;
    kbSub: boolean;
    mouseSub: boolean;
    /** Always false (the firmware has no digitizer); kept for field positions. */
    dgtSub: boolean;
    connIntervalMs: number;
    /** Cumulative notify() retries since boot (backpressure). */
    notifyRetries: number;
    /** Cumulative reports dropped since boot (pointer position unknown when it goes up). */
    drops: number;
    bonds: number;
    advertising: boolean;
    /** iOS will accept mouse input: link up and the mouse report subscribed. */
    ready: boolean;
}

export function parsePong(line: string): BlePong | null {
    const parts = line.trim().split(/\s+/);
    if (parts[0] !== '#pong' || parts.length < 9) return null;
    const f = parts.slice(1).map((x) => Number.parseInt(x, 10));
    if (f.slice(0, 8).some((x) => !Number.isFinite(x))) return null;
    const n = (i: number) => (Number.isFinite(f[i]) ? f[i]! : 0);
    const pong: BlePong = {
        connected: n(0) !== 0,
        encrypted: n(1) !== 0,
        kbSub: n(2) !== 0,
        mouseSub: n(3) !== 0,
        dgtSub: n(4) !== 0,
        connIntervalMs: n(5),
        notifyRetries: n(6),
        drops: n(7),
        bonds: n(8),
        advertising: n(9) !== 0,
        ready: false,
    };
    pong.ready = pong.connected && pong.mouseSub;
    return pong;
}

/** The link hiccupped and was recovered. Nothing is held; the pointer position is unknown; redo the gesture. */
export class BleLinkError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'BleLinkError';
    }
}

/** The ESP32 rebooted or the phone disconnected while the button was down: the press may have landed.
 * The button was released; do not redo the gesture blindly (it could double tap). */
export class BlePressUncertainError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'BlePressUncertainError';
    }
}

/** The link did not come back within the recovery deadline. */
export class BleLinkDownError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'BleLinkDownError';
    }
}

export interface BleLinkFault { at: number; why: string; recoverMs: number }
export interface BleCongestion { at: number; retries: number; connIntervalMs: number; reportIntervalMs: number }

export interface BleHealth {
    pong: BlePong | null;
    /** A report was dropped, the link went down, the ESP32 rebooted, or reports backed up since the last check. */
    dropped: boolean;
    /** notify() retry burst since the last check (pacing was slowed). */
    congested: boolean;
    /** The link had to be recovered during the check. */
    recovered: boolean;
}

export interface BleSerialLinkOptions {
    /** Reply timeout per command. The firmware blocks up to ~400 ms per report on backpressure. */
    replyTimeoutMs?: number;
    /** Minimum time between two HID reports (m/b/w). Raised to conn interval + 2 ms after sync. */
    reportIntervalMs?: number;
    /** Ceiling for backpressure throttling. */
    maxReportIntervalMs?: number;
    /** notify() retries between two health checks that count as a backpressure burst. */
    retryBurst?: number;
    /** How long recover() waits for the ESP32 + phone to come back. */
    recoverDeadlineMs?: number;
    /** Ping attempts per sync. */
    syncAttempts?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    log?: (message: string) => void;
}

export interface ClickOptions {
    /** Rest before the press so the pointer is at a full stop. */
    settleMs?: number;
    holdMs?: number;
    /** Rest after the release before the next move. */
    postMs?: number;
    /** Run preClickCheck() first; a failed check throws BleLinkError before anything is pressed. */
    check?: boolean;
}

export type ButtonState = 'up' | 'down';

class LineReader {
    private partial = '';
    private readonly lines: string[] = [];
    private waiter: { resolve(line: string | null): void; timer: NodeJS.Timeout } | null = null;
    private closedError: Error | null = null;

    push(chunk: Buffer): void {
        this.partial += chunk.toString('latin1');
        let index = this.partial.search(/[\r\n]/);
        while (index >= 0) {
            const line = this.partial.slice(0, index);
            this.partial = this.partial.slice(index + 1);
            if (line.length > 0) this.deliver(line);
            index = this.partial.search(/[\r\n]/);
        }
    }

    fail(error: Error): void {
        this.closedError = error;
        const waiter = this.waiter;
        if (waiter) {
            this.waiter = null;
            clearTimeout(waiter.timer);
            waiter.resolve(null);
        }
    }

    reopen(): void {
        this.closedError = null;
        this.clear();
    }

    clear(): void {
        this.partial = '';
        this.lines.length = 0;
    }

    /** Next complete line, or null on timeout / closed port. */
    read(timeoutMs: number): Promise<string | null> {
        const line = this.lines.shift();
        if (line !== undefined) return Promise.resolve(line);
        if (this.closedError) return Promise.resolve(null);
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                this.waiter = null;
                resolve(null);
            }, timeoutMs);
            this.waiter = { resolve, timer };
        });
    }

    private deliver(line: string): void {
        const waiter = this.waiter;
        if (waiter) {
            this.waiter = null;
            clearTimeout(waiter.timer);
            waiter.resolve(line);
        } else {
            this.lines.push(line);
        }
    }
}

/** A command failed: no/garbled/mismatched reply, or the port errored. */
class CommandFault extends Error {
    constructor(message: string, readonly corrupt = false) {
        super(message);
    }
}

/** Not reentrant: one caller drives the link at a time (commands are strictly request/reply). */
export class BleSerialLink {
    /** Last parsed #pong. */
    link: BlePong | null = null;
    /** Recovered hiccups (for session logs). */
    readonly faults: BleLinkFault[] = [];
    readonly congestion: BleCongestion[] = [];
    /** Round trip per command, ms (last 500). */
    readonly rttMs: number[] = [];
    /** Commands whose echo did not match (reached the firmware garbled, or a stale reply). */
    corrupt = 0;
    /** Gestures redone by runGesture(). */
    redo = 0;
    /** Set when the pointer position can no longer be trusted (drop, recovery, garbled move).
     * The cursor layer clears it with markPositionKnown() after re-homing / visual sync. */
    positionLost = true;
    /** Bumped whenever the ESP32 rebooted or the phone disconnected (a held press is then gone). */
    epoch = 0;

    private readonly reader = new LineReader();
    private readonly replyTimeoutMs: number;
    private reportInterval: number;
    private readonly maxReportIntervalMs: number;
    private readonly retryBurst: number;
    private readonly recoverDeadlineMs: number;
    private readonly syncAttempts: number;
    private readonly sleep: (ms: number) => Promise<void>;
    private readonly now: () => number;
    private readonly log: (message: string) => void;
    private button: ButtonState = 'up';
    private holding = false;
    private lastReportAt = -Infinity;
    private dropsSeen = 0;
    private retriesSeen = 0;
    private closed = false;

    private constructor(private readonly transport: SerialTransport, options: BleSerialLinkOptions) {
        this.replyTimeoutMs = options.replyTimeoutMs ?? 600;
        this.reportInterval = options.reportIntervalMs ?? 12;
        this.maxReportIntervalMs = options.maxReportIntervalMs ?? 40;
        this.retryBurst = options.retryBurst ?? 30;
        this.recoverDeadlineMs = options.recoverDeadlineMs ?? 45_000;
        this.syncAttempts = options.syncAttempts ?? 20;
        this.sleep = options.sleep ?? ((ms) => delay(ms).then(() => undefined));
        this.now = options.now ?? (() => performance.now());
        this.log = options.log ?? (() => undefined);
        transport.attach({
            onData: (chunk) => this.reader.push(chunk),
            onClose: (error) => this.reader.fail(error ?? new Error('serial port closed')),
        });
    }

    /** Open the transport and sync with a clean #pong. Does not require the phone to be connected. */
    static async open(transport: SerialTransport, options: BleSerialLinkOptions = {}): Promise<BleSerialLink> {
        const link = new BleSerialLink(transport, options);
        if (!transport.isOpen) await transport.open();
        link.reader.reopen();
        await link.sync();
        // Never pace faster than the connection interval (iOS negotiates ~15 ms): otherwise every report waits
        // for the next connection event and notify() retries hundreds of times per run.
        const pong = link.link!;
        if (pong.connIntervalMs > 0) link.reportInterval = Math.max(link.reportInterval, pong.connIntervalMs + 2);
        link.dropsSeen = pong.drops;
        link.retriesSeen = pong.notifyRetries;
        return link;
    }

    get reportIntervalMs(): number {
        return this.reportInterval;
    }

    /** Set the minimum time between HID reports (the planner may also add its own jitter on top). */
    setReportIntervalMs(ms: number): void {
        this.reportInterval = Math.max(0, ms);
    }

    get buttonState(): ButtonState {
        return this.button;
    }

    get ready(): boolean {
        return this.link?.ready ?? false;
    }

    markPositionKnown(): void {
        this.positionLost = false;
    }

    // ---- primitives

    /** One relative move report, dx/dy in HID units [-127, 127]. */
    async move(dx: number, dy: number): Promise<void> {
        await this.report(`m ${clampUnit(dx)} ${clampUnit(dy)}`);
    }

    /**
     * Several move reports in one serial line ("m a b;t g;m c d;..."), paced by the ESP32 itself with `t` gaps,
     * so USB round trips and host timer jitter never stretch a drag. gapsMs[i] is the wait after report i
     * (the last one is not sent). Lines are split at ~MAX_BATCH_CHARS; each part is echo-checked like a report.
     * `releaseAfterMs` set: the line ends with "t <ms>;b 0" (or just "b 0" at 0), so a flick's release reaches the
     * phone in the same connection event as its last move instead of a USB round trip later (iOS then sees the
     * release at full speed). buttonUp() afterwards is still safe (idempotent).
     */
    async moveBatch(reports: ReadonlyArray<{ dx: number; dy: number }>, gapsMs: ReadonlyArray<number>, options: { releaseAfterMs?: number } = {}): Promise<void> {
        let parts: string[] = [];
        let length = 0;
        let sum = 0;
        const flush = async () => {
            if (parts.length === 0) return;
            await this.report(parts.join(';'), sum);
            parts = [];
            length = 0;
            sum = 0;
        };
        for (const [i, r] of reports.entries()) {
            const cmds = [`m ${clampUnit(r.dx)} ${clampUnit(r.dy)}`];
            const gap = i < reports.length - 1 ? Math.max(0, Math.round(gapsMs[i] ?? 0)) : 0;
            if (gap > 0) cmds.push(`t ${Math.min(gap, 5000)}`);
            const text = cmds.join(';');
            if (length + text.length + 1 > MAX_BATCH_CHARS) await flush();
            parts.push(text);
            length += text.length + 1;
            sum += gap;
        }
        if (options.releaseAfterMs !== undefined && this.button === 'down') {
            const t = Math.max(0, Math.min(5000, Math.round(options.releaseAfterMs)));
            const text = t > 0 ? `t ${t};b 0` : 'b 0';
            if (length + text.length + 1 > MAX_BATCH_CHARS) await flush();
            parts.push(text);
            sum += t;
        }
        await flush();
    }

    /** One wheel report [-127, 127]. */
    async wheel(n: number): Promise<void> {
        await this.report(`w ${clampUnit(n)}`);
    }

    /** Press the left button. A no-op if it is already down (never a second press). */
    async buttonDown(): Promise<void> {
        if (this.button === 'down') return;
        this.holding = true;
        const epoch = this.epoch;
        try {
            await this.report('b 1');
        } catch (error) {
            this.holding = false;
            throw error;
        }
        if (this.epoch !== epoch) {
            // Recovered across a reboot/disconnect while asserting the press: we cannot know whether iOS saw it.
            await this.forceRelease('press across reconnect');
            throw new BlePressUncertainError('ESP32 rebooted or phone reconnected during a press');
        }
        this.button = 'down';
    }

    /** Release the left button. Always safe to repeat ("b 0" when already up changes nothing on the phone). */
    async buttonUp(): Promise<void> {
        this.holding = false;
        try {
            await this.report('b 0');
        } catch (error) {
            // A hiccup on the release: recover() already re-sent "b 0" once the link was back, so the button is up.
            if (!(error instanceof BleLinkError)) throw error;
        } finally {
            this.button = 'up';
        }
    }

    /** Press + release at the current position, no movement in between, then a second (idempotent)
     * release so a press can never outlive the tap. */
    async click(options: ClickOptions = {}): Promise<void> {
        const { settleMs = 90, holdMs = 60, postMs = 60, check = true } = options;
        if (check && !(await this.preClickCheck())) {
            throw new BleLinkError('link health check failed before the press (pointer position unknown)');
        }
        if (settleMs > 0) await this.sleep(settleMs);
        await this.buttonDown();
        try {
            await this.sleep(holdMs);
        } finally {
            await this.buttonUp();
            await this.sleep(15);
            await this.buttonUp();
        }
        if (postMs > 0) await this.sleep(postMs);
    }

    /** Raw ping (no recovery). */
    async ping(): Promise<BlePong> {
        await this.transport.flushInput();
        this.reader.clear();
        await this.transport.write('p\n');
        const deadline = this.now() + this.replyTimeoutMs;
        for (;;) {
            const left = deadline - this.now();
            const line = left > 0 ? await this.reader.read(left) : null;
            if (line === null) throw new CommandFault('no #pong reply');
            const pong = parsePong(line);
            if (pong) {
                this.link = pong;
                return pong;
            }
            this.noteEvent(line);
        }
    }

    /** Ping and compare with the previous check: drops, reboot, link down, backpressure. Recovers a down link
     * and slows pacing on a retry burst instead of failing. */
    async checkHealth(): Promise<BleHealth> {
        let pong: BlePong;
        try {
            pong = await this.ping();
        } catch (error) {
            await this.recover(`ping: ${errorMessage(error)}`, { release: !this.holding });
            return { pong: this.link, dropped: true, congested: false, recovered: true };
        }
        let dropped = pong.drops !== this.dropsSeen || !pong.ready;
        if (pong.drops < this.dropsSeen || pong.notifyRetries < this.retriesSeen) {
            // Counters went backwards: the ESP32 rebooted since the last check.
            this.epoch += 1;
            dropped = true;
            this.retriesSeen = 0;
        }
        this.dropsSeen = pong.drops;
        const burst = pong.notifyRetries - this.retriesSeen;
        const congested = burst > this.retryBurst;
        if (congested) {
            // Reports queued faster than the link drained: they can arrive bunched or be dropped later, so treat
            // it like a drop and pace slower from now on (the pointer gain does not depend on the rate).
            dropped = true;
            this.reportInterval = Math.min(
                this.maxReportIntervalMs,
                Math.max(this.reportInterval * 1.5, pong.connIntervalMs + 4),
            );
            this.congestion.push({ at: Date.now(), retries: burst, connIntervalMs: pong.connIntervalMs, reportIntervalMs: this.reportInterval });
            this.log(`ble: ${burst} notify retries -> report interval ${this.reportInterval.toFixed(1)} ms`);
        }
        this.retriesSeen = pong.notifyRetries;
        let recovered = false;
        if (!pong.ready) {
            await this.recover('link down at ping', { release: !this.holding });
            recovered = true;
        }
        if (dropped) this.positionLost = true;
        return { pong: this.link, dropped, congested, recovered };
    }

    /** True when it is safe to press: nothing dropped or backed up since the last check and the link is up. */
    async preClickCheck(): Promise<boolean> {
        return !(await this.checkHealth()).dropped;
    }

    /** Run a gesture; on BleLinkError (recovered hiccup, nothing pressed) redo it, up to `tries` times.
     * BlePressUncertainError is never retried. */
    async runGesture<T>(fn: () => Promise<T>, tries = 4): Promise<T> {
        for (let attempt = 1; ; attempt += 1) {
            try {
                return await fn();
            } catch (error) {
                if (!(error instanceof BleLinkError) || attempt >= tries) throw error;
                this.redo += 1;
                await this.sleep(200);
            }
        }
    }

    /** Wait for the ESP32 and the phone (mouse subscribed) to come back. By default also releases the button
     * (a held button + the next move = a drag). */
    async recover(why: string, options: { release?: boolean } = {}): Promise<void> {
        const release = options.release ?? true;
        const started = this.now();
        this.positionLost = true;
        this.log(`ble: recovering (${why})`);
        while (!this.closed && this.now() - started < this.recoverDeadlineMs) {
            try {
                if (!this.transport.isOpen) {
                    await this.transport.open();
                    this.reader.reopen();
                    this.epoch += 1;
                }
                const before = this.link;
                await this.sync();
                const pong = this.link!;
                if (before && (pong.drops < before.drops || pong.notifyRetries < before.notifyRetries)) this.epoch += 1;
                if (pong.ready) {
                    if (release) {
                        await this.sendVerified('b 0');
                        this.button = 'up';
                        this.holding = false;
                        await this.sleep(300);
                    }
                    this.dropsSeen = pong.drops;
                    this.retriesSeen = pong.notifyRetries;
                    this.faults.push({ at: Date.now(), why: why.slice(0, 160), recoverMs: Math.round(this.now() - started) });
                    return;
                }
            } catch (error) {
                this.log(`ble: recovery attempt failed: ${errorMessage(error)}`);
                if (error instanceof SerialOpenError) {
                    await this.transport.close().catch(() => undefined);
                }
            }
            await this.sleep(500);
        }
        throw new BleLinkDownError(`BLE link did not come back within ${Math.round(this.recoverDeadlineMs / 1000)} s (${why})`);
    }

    /** Release the button (best effort, unless `release: false`) and close the port. */
    async close(options: { release?: boolean } = {}): Promise<void> {
        if (this.closed) return;
        try {
            if ((options.release ?? true) && this.transport.isOpen && this.link?.mouseSub) {
                await this.sendVerified('b 0').catch(() => undefined);
                this.button = 'up';
            }
        } finally {
            this.closed = true;
            await this.transport.close();
        }
    }

    // ---- transport internals

    /** Drain until a clean #pong (the macOS CP210x driver can replay junk once after a flash/open). */
    private async sync(): Promise<void> {
        let lastError: unknown;
        for (let attempt = 0; attempt < this.syncAttempts; attempt += 1) {
            try {
                await this.ping();
                await this.sleep(50);
                await this.transport.flushInput();
                this.reader.clear();
                return;
            } catch (error) {
                lastError = error;
                if (!this.transport.isOpen) throw new SerialOpenError(errorMessage(error));
            }
            await this.sleep(100);
        }
        throw new CommandFault(`ESP32 not responding on serial (${errorMessage(lastError)})`);
    }

    /** One HID report, host-paced, echo-verified, with the hold-aware recovery policy. */
    private async report(line: string, extraTimeoutMs = 0): Promise<void> {
        const wait = this.lastReportAt + this.reportInterval - this.now();
        if (wait > 0) await this.sleep(wait);
        const epoch = this.epoch;
        try {
            await this.sendVerified(line, extraTimeoutMs);
            this.lastReportAt = this.now();
            return;
        } catch (error) {
            this.lastReportAt = this.now();
            if (!(error instanceof CommandFault)) throw error;
            if (error.corrupt) this.corrupt += 1;
            await this.handleFault(line, error, epoch);
        }
    }

    /** - No button held: release, then BleLinkError so the caller redoes its gesture (a lost move leaves the
     *    position unknown, but nothing on screen happened).
     *  - Button held: keep holding. Button commands are level reports, so they are re-sent; a lost drag leg costs
     *    at most one report of path error. Releasing and re-pressing would be a double tap. */
    private async handleFault(line: string, error: Error, epoch: number): Promise<void> {
        const why = `${JSON.stringify(line)}: ${error.message}`;
        this.positionLost = true;
        if (!this.holding) {
            await this.recover(why, { release: true });
            throw new BleLinkError(why);
        }
        await this.recover(why, { release: false });
        if (this.epoch !== epoch) {
            await this.forceRelease(why);
            throw new BlePressUncertainError(`link reset while the button was held (${why})`);
        }
        if (line.startsWith('b ')) {
            // Idempotent: the mask is a level, so re-asserting it never adds a press or a release edge.
            await this.sendVerified(line).catch(async (retryError: unknown) => {
                await this.forceRelease(why);
                throw new BlePressUncertainError(`could not re-assert ${line} (${errorMessage(retryError)})`);
            });
        }
    }

    /** Release without the hold policy (used once a press is already uncertain). */
    private async forceRelease(why: string): Promise<void> {
        this.holding = false;
        this.button = 'up';
        try {
            await this.sendVerified('b 0');
        } catch {
            await this.recover(`release after: ${why}`, { release: true });
        }
    }

    /** Send one line and require "#ok|<line>" back. */
    private async sendVerified(line: string, extraTimeoutMs = 0): Promise<string> {
        const started = this.now();
        await this.transport.write(`${line}\n`).catch((error: unknown) => {
            throw new CommandFault(`write failed: ${errorMessage(error)}`);
        });
        const deadline = started + this.replyTimeoutMs + extraTimeoutMs;
        let reply: string | null = null;
        for (let strays = 0; strays <= 3; strays += 1) {
            const left = deadline - this.now();
            reply = left > 0 ? await this.reader.read(left) : null;
            if (reply === null || reply.startsWith('#ok')) break;
            if (reply.startsWith('#err')) throw new CommandFault(`firmware rejected ${JSON.stringify(line)} (#err)`, true);
            this.noteEvent(reply); // "#disc", "#adv", "#ready", driver junk: skip
        }
        this.rttMs.push(this.now() - started);
        if (this.rttMs.length > 500) this.rttMs.shift();
        if (reply === null || !reply.startsWith('#ok')) {
            throw new CommandFault(`no #ok reply to ${JSON.stringify(line)}${reply === null ? '' : ` (got ${JSON.stringify(reply)})`}`);
        }
        const bar = reply.indexOf('|');
        const head = bar >= 0 ? reply.slice(0, bar) : reply;
        const echo = bar >= 0 ? reply.slice(bar + 1) : null;
        if (echo !== line) {
            throw new CommandFault(`corrupted command: sent ${JSON.stringify(line)}, firmware parsed ${JSON.stringify(reply)}`, true);
        }
        if (head === '#ok nc') {
            // Executed with no central connected: the report went nowhere. Treat as a link fault.
            if (this.link) this.link = { ...this.link, connected: false, ready: false };
            throw new CommandFault(`phone not connected (${JSON.stringify(line)} answered "#ok nc")`);
        }
        return reply;
    }

    private noteEvent(line: string): void {
        if (line.startsWith('#disc') || line.startsWith('#ready')) {
            this.epoch += 1;
            this.positionLost = true;
            this.log(`ble: ${line}`);
        }
    }
}

/** Longest batched line (the firmware's line buffer is 512 bytes; keep room for the echo prefix). */
const MAX_BATCH_CHARS = 440;

class SerialOpenError extends Error {}

function clampUnit(n: number): number {
    if (!Number.isFinite(n)) throw new TypeError(`HID delta must be finite, got ${n}`);
    return Math.max(-127, Math.min(127, Math.round(n)));
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** Real serial port via the `serialport` package. */
export class NodeSerialTransport implements SerialTransport {
    private port: import('serialport').SerialPort | null = null;
    private handlers: { onData(chunk: Buffer): void; onClose(error?: Error): void } | null = null;

    constructor(readonly path: string, readonly baudRate = BLE_BAUD_RATE) {}

    get isOpen(): boolean {
        return this.port?.isOpen ?? false;
    }

    attach(handlers: { onData(chunk: Buffer): void; onClose(error?: Error): void }): void {
        this.handlers = handlers;
    }

    /** POSIX open() raises both DTR and RTS, which does not reset the ESP32 (the auto-reset circuit only fires
     * on RTS asserted + DTR deasserted). Right after open, one TIOCMSET ioctl switches to DTR on / RTS off (the
     * state pyserial's `dtr=True, rts=False` produces), never passing through the reset combination. Then the
     * input is flushed, since the CP210x can replay junk bytes. Closing drops DTR (HUPCL): DTR off + RTS off,
     * no reset either. */
    async open(): Promise<void> {
        const { SerialPort } = await import('serialport');
        const port = new SerialPort({ path: this.path, baudRate: this.baudRate, autoOpen: false, lock: true });
        await new Promise<void>((resolve, reject) => port.open((error) => (error ? reject(error) : resolve())));
        try {
            await port.set({ dtr: true, rts: false });
            await new Promise<void>((resolve, reject) => port.flush((error) => (error ? reject(error) : resolve())));
        } catch (error) {
            await new Promise<void>((resolve) => port.close(() => resolve()));
            throw error;
        }
        port.on('data', (chunk: Buffer) => this.handlers?.onData(chunk));
        port.on('close', (error?: Error | null) => this.handlers?.onClose(error ?? undefined));
        port.on('error', () => undefined); // surfaced through write failures / reply timeouts
        this.port = port;
    }

    async write(data: string): Promise<void> {
        const port = this.port;
        if (!port?.isOpen) throw new Error('serial port is not open');
        await new Promise<void>((resolve, reject) => {
            port.write(data, 'latin1', (error) => (error ? reject(error) : undefined));
            port.drain((error) => (error ? reject(error) : resolve()));
        });
    }

    async flushInput(): Promise<void> {
        const port = this.port;
        if (!port?.isOpen) throw new Error('serial port is not open');
        // tcflush(TCIOFLUSH); nothing is ever left unsent here because write() drains.
        await new Promise<void>((resolve, reject) => port.flush((error) => (error ? reject(error) : resolve())));
    }

    async close(): Promise<void> {
        const port = this.port;
        this.port = null;
        if (!port?.isOpen) return;
        await new Promise<void>((resolve) => port.close(() => resolve()));
    }
}

/** Open the ESP32 on `path` (default env BLE_SERIAL_PORT) and sync. */
export async function openBleSerialLink(path = process.env.BLE_SERIAL_PORT, options: BleSerialLinkOptions = {}): Promise<BleSerialLink> {
    if (!path) throw new Error('no BLE serial port: pass a path or set BLE_SERIAL_PORT (e.g. /dev/cu.usbserial-0001)');
    const transport = new NodeSerialTransport(path);
    try {
        return await BleSerialLink.open(transport, options);
    } catch (error) {
        await transport.close().catch(() => undefined);
        throw error;
    }
}
