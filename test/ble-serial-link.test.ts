import assert from 'node:assert/strict';
import test from 'node:test';

import {
    BleLinkError,
    BlePressUncertainError,
    BleSerialLink,
    parsePong,
    type BleSerialLinkOptions,
    type SerialTransport,
} from '../src/devices/ble/serial-link.js';

/** What the fake firmware does with one received line: run it or not, and which lines it answers. */
type Intercept = (line: string) => { run?: boolean; as?: string; replies?: string[] } | undefined;

/** A fake ESP32 on a fake serial port, speaking the BleHid.ino protocol. */
class FakeEsp32 implements SerialTransport {
    isOpen = false;
    opens = 0;
    readonly received: string[] = [];
    connected = true;
    mouseSub = true;
    connIntervalMs = 15;
    notifyRetries = 0;
    drops = 0;
    /** Current button mask and the number of 0 -> 1 edges the phone saw (a tap each). */
    mask = 0;
    pressEdges = 0;
    moved = { dx: 0, dy: 0 };
    intercept: Intercept | null = null;
    private handlers: { onData(chunk: Buffer): void; onClose(error?: Error): void } | null = null;

    attach(handlers: { onData(chunk: Buffer): void; onClose(error?: Error): void }): void {
        this.handlers = handlers;
    }

    async open(): Promise<void> {
        this.isOpen = true;
        this.opens += 1;
    }

    async close(): Promise<void> {
        if (!this.isOpen) return;
        this.isOpen = false;
        this.handlers?.onClose();
    }

    async flushInput(): Promise<void> {}

    async write(data: string): Promise<void> {
        if (!this.isOpen) throw new Error('port closed');
        for (const line of data.split('\n').filter(Boolean)) {
            this.received.push(line);
            const custom = this.intercept?.(line);
            const run = custom?.run ?? true;
            const executed = custom?.as ?? line;
            let replies: string[];
            if (line === 'p') {
                replies = [this.pong()];
            } else {
                if (run) for (const cmd of executed.split(';')) this.execute(cmd);
                replies = [`${this.connected ? '#ok' : '#ok nc'}|${executed}`];
            }
            this.emit(custom?.replies ?? replies);
        }
    }

    /** Lines the firmware prints on its own (e.g. "#ready" after a reboot). */
    emit(lines: string[]): void {
        if (lines.length === 0) return;
        queueMicrotask(() => this.handlers?.onData(Buffer.from(lines.map((l) => `${l}\n`).join(''), 'latin1')));
    }

    reboot(): void {
        this.mask = 0;
        this.notifyRetries = 0;
        this.drops = 0;
        this.emit(['#ready adv=1 txpwr=-9(1)']);
    }

    pong(): string {
        const ready = this.connected ? 1 : 0;
        return `#pong ${ready} ${ready} 0 ${this.connected && this.mouseSub ? 1 : 0} 0 ${this.connIntervalMs} ${this.notifyRetries} ${this.drops} 1 ${ready ? 0 : 1}`;
    }

    sent(prefix: string): string[] {
        return this.received.filter((line) => line.startsWith(prefix));
    }

    execute(line: string): void {
        const [cmd, a = '0', b = '0'] = line.split(' ');
        if (cmd === 'm') {
            this.moved.dx += Number(a);
            this.moved.dy += Number(b);
        } else if (cmd === 'b') {
            const next = Number(a) & 7;
            if ((this.mask & 1) === 0 && (next & 1) === 1) this.pressEdges += 1;
            this.mask = next;
        }
    }
}

/** Instant sleeps on a fake clock, so pacing can be checked without waiting. */
function fakeTime(): { sleeps: number[]; options: Pick<BleSerialLinkOptions, 'sleep' | 'now'> } {
    let t = 0;
    const sleeps: number[] = [];
    return {
        sleeps,
        options: {
            now: () => t,
            sleep: async (ms) => {
                sleeps.push(ms);
                t += ms;
            },
        },
    };
}

async function openLink(esp = new FakeEsp32(), options: BleSerialLinkOptions = {}) {
    const time = fakeTime();
    // Reply timeout runs on real timers (a lost reply waits it out), so keep it short.
    const link = await BleSerialLink.open(esp, { replyTimeoutMs: 25, ...time.options, ...options });
    return { esp, link, time };
}

test('parsePong reads the firmware field order and derives ready', () => {
    assert.deepEqual(parsePong('#pong 0 0 0 0 0 0 0 0 1 1'), {
        connected: false, encrypted: false, kbSub: false, mouseSub: false, dgtSub: false,
        connIntervalMs: 0, notifyRetries: 0, drops: 0, bonds: 1, advertising: true, ready: false,
    });
    const up = parsePong('#pong 1 1 0 1 0 15 312 2 1 0\r');
    assert.equal(up?.ready, true);
    assert.equal(up?.connIntervalMs, 15);
    assert.equal(up?.notifyRetries, 312);
    assert.equal(up?.drops, 2);
    assert.equal(up?.advertising, false);
    assert.equal(parsePong('#pong 1 1 0 1'), null);
    assert.equal(parsePong('#pong 1 x 0 1 0 15 0 0 1 0'), null);
    assert.equal(parsePong('#ok|p'), null);
});

test('open syncs past junk lines and paces no faster than the connection interval', async () => {
    const esp = new FakeEsp32();
    let first = true;
    esp.intercept = (line) => {
        if (line === 'p' && first) {
            first = false;
            return { replies: ['\u0000ÿ garbage'] };
        }
        return undefined;
    };
    const { link } = await openLink(esp);
    assert.equal(link.ready, true);
    assert.equal(link.reportIntervalMs, 17);
    assert.equal(esp.sent('b').length, 0, 'opening must not send any HID report');
});

test('every report is echo-verified and clamped to the HID range', async () => {
    const { esp, link } = await openLink();
    await link.move(5, -3);
    await link.move(300, -300);
    await link.wheel(-2);
    assert.deepEqual(esp.received.slice(-3), ['m 5 -3', 'm 127 -127', 'w -2']);
    assert.deepEqual(esp.moved, { dx: 132, dy: -130 });
    assert.equal(link.corrupt, 0);
    assert.equal(link.faults.length, 0);
});

test('a garbled command (echo mismatch) is a fault: resync, release, and the gesture is redone', async () => {
    const { esp, link } = await openLink();
    link.markPositionKnown();
    let garble = true;
    esp.intercept = (line) => {
        if (line === 'm 24 0' && garble) {
            garble = false;
            return { as: 'm 2 0' }; // a lost '4' on the UART: the firmware ran a different move
        }
        return undefined;
    };
    await assert.rejects(link.move(24, 0), BleLinkError);
    assert.equal(link.corrupt, 1);
    assert.equal(link.faults.length, 1);
    assert.equal(link.positionLost, true);
    assert.equal(esp.received.at(-1), 'b 0', 'recovery releases the button when nothing is held');

    garble = true;
    await link.runGesture(() => link.move(24, 0));
    assert.equal(link.redo, 1);
    assert.equal(esp.received.at(-1), 'm 24 0');
});

test('an "#ok nc" reply (phone gone) is a fault that waits for the phone to come back', async () => {
    const { esp, link } = await openLink();
    esp.connected = false;
    let pings = 0;
    esp.intercept = (line) => {
        if (line === 'p' && ++pings === 3) esp.connected = true;
        return undefined;
    };
    await assert.rejects(link.move(10, 10), BleLinkError);
    assert.equal(link.ready, true);
    assert.equal(link.faults.length, 1);
});

test('a notify() retry burst throttles report pacing (capped) and fails the pre-click check', async () => {
    const { esp, link, time } = await openLink();
    assert.equal(await link.preClickCheck(), true);

    esp.notifyRetries += 100;
    const health = await link.checkHealth();
    assert.equal(health.congested, true);
    assert.equal(health.dropped, true);
    assert.equal(link.reportIntervalMs, 25.5); // max(17 * 1.5, 15 + 4)
    assert.equal(link.congestion.length, 1);

    time.sleeps.length = 0;
    await link.move(10, 0);
    await link.move(10, 0);
    assert.ok(time.sleeps.some((ms) => ms >= 25.5), `paced at the new interval: ${time.sleeps.join(',')}`);

    for (let i = 0; i < 5; i += 1) {
        esp.notifyRetries += 100;
        await link.checkHealth();
    }
    assert.equal(link.reportIntervalMs, 40);

    // A few retries (under the burst threshold) are not congestion.
    esp.notifyRetries += 10;
    assert.equal(await link.preClickCheck(), true);
});

test('a dropped report fails the pre-click check, so click never presses', async () => {
    const { esp, link } = await openLink();
    link.markPositionKnown();
    esp.drops += 1;
    await assert.rejects(link.click(), BleLinkError);
    assert.equal(esp.sent('b 1').length, 0);
    assert.equal(link.positionLost, true);
    // The next check is clean again.
    await link.click();
    assert.equal(esp.pressEdges, 1);
    assert.equal(esp.mask, 0);
});

test('click presses once and releases twice', async () => {
    const { esp, link } = await openLink();
    await link.click({ settleMs: 0, postMs: 0 });
    assert.deepEqual(esp.received.filter((l) => l.startsWith('b')), ['b 1', 'b 0', 'b 0']);
    assert.equal(esp.pressEdges, 1);
    assert.equal(link.buttonState, 'up');
});

test('a lost press ack re-asserts the press without releasing: exactly one tap', async () => {
    const { esp, link } = await openLink();
    let lose = true;
    esp.intercept = (line) => {
        if (line === 'b 1' && lose) {
            lose = false;
            return { run: true, replies: [] }; // the press ran, its "#ok" was lost
        }
        return undefined;
    };
    await link.click({ settleMs: 0, postMs: 0 });
    const buttons = esp.received.filter((l) => l.startsWith('b'));
    assert.deepEqual(buttons, ['b 1', 'b 1', 'b 0', 'b 0'], 'no release between the lost press and its re-assert');
    assert.equal(esp.pressEdges, 1, 'the phone saw one press');
    assert.equal(esp.mask, 0);
    assert.equal(link.faults.length, 1);
});

test('a lost press ack that never ran still yields exactly one tap', async () => {
    const { esp, link } = await openLink();
    let lose = true;
    esp.intercept = (line) => {
        if (line === 'b 1' && lose) {
            lose = false;
            return { run: false, replies: [] };
        }
        return undefined;
    };
    await link.click({ settleMs: 0, postMs: 0 });
    assert.equal(esp.pressEdges, 1);
    assert.equal(esp.mask, 0);
});

test('an ESP32 reboot during a press is reported as uncertain and never retried', async () => {
    const esp = new FakeEsp32();
    esp.notifyRetries = 50;
    const { link } = await openLink(esp);
    esp.intercept = (line) => {
        if (line === 'b 1') {
            esp.intercept = null;
            esp.execute('b 1');
            esp.reboot(); // the press may have reached the phone, then the ESP32 reset
            return { run: false, replies: [] };
        }
        return undefined;
    };
    await assert.rejects(link.runGesture(() => link.click({ settleMs: 0, postMs: 0 })), BlePressUncertainError);
    assert.equal(link.redo, 0);
    assert.equal(esp.sent('b 1').length, 1, 'the press is not sent again');
    assert.equal(esp.pressEdges, 1);
    assert.equal(esp.mask, 0);
    assert.equal(link.buttonState, 'up');
});

test('release is safe to repeat and survives a lost ack', async () => {
    const { esp, link } = await openLink();
    await link.buttonUp();
    await link.buttonUp();
    let lose = true;
    esp.intercept = (line) => {
        if (line === 'b 0' && lose) {
            lose = false;
            return { run: false, replies: [] };
        }
        return undefined;
    };
    await link.buttonDown();
    await link.buttonDown(); // already down: no second press
    await link.buttonUp();
    assert.equal(link.buttonState, 'up');
    assert.equal(esp.mask, 0);
    assert.equal(esp.pressEdges, 1);
    assert.equal(esp.sent('b 1').length, 1);
});

test('a lost move ack during a drag keeps holding (no release, no re-press)', async () => {
    const { esp, link } = await openLink();
    await link.buttonDown();
    let lose = true;
    esp.intercept = (line) => {
        if (line.startsWith('m') && lose) {
            lose = false;
            return { run: true, replies: [] };
        }
        return undefined;
    };
    await link.move(10, 0);
    await link.move(10, 0);
    await link.buttonUp();
    assert.deepEqual(esp.received.filter((l) => l.startsWith('b')), ['b 1', 'b 0']);
    assert.equal(esp.pressEdges, 1);
    assert.equal(link.positionLost, true);
});

test('a closed port is reopened during recovery', async () => {
    const { esp, link } = await openLink();
    await esp.close();
    await assert.rejects(link.move(4, 4), BleLinkError);
    assert.equal(esp.opens, 2);
    await link.move(4, 4);
    await link.close();
    assert.equal(esp.isOpen, false);
    assert.equal(esp.received.at(-1), 'b 0');
});

test('moveBatch sends a drag as ESP32-paced lines (echo-checked, split when long) and can end with the release', async () => {
    const { esp, link } = await openLink();
    await link.buttonDown();
    const reports = Array.from({ length: 40 }, (_, i) => ({ dx: i % 2 ? 9 : 10, dy: -20 }));
    const gaps = reports.map(() => 15);
    await link.moveBatch(reports, gaps, { releaseAfterMs: 3 });
    const lines = esp.received.filter((l) => l.startsWith('m '));
    assert.ok(lines.length >= 2, 'a 40-report drag is split into several lines');
    assert.ok(lines.every((l) => l.length <= 440), 'each line fits the firmware buffer');
    const cmds = lines.join(';').split(';');
    assert.equal(cmds.filter((c) => c.startsWith('m ')).length, 40);
    assert.equal(cmds.filter((c) => c === 't 15').length, 39, 'a gap after every report but the last');
    assert.deepEqual(cmds.slice(-2), ['t 3', 'b 0'], 'the release closes the last line');
    assert.equal(esp.mask, 0);
    assert.equal(esp.pressEdges, 1);
    assert.deepEqual(esp.moved, { dx: 380, dy: -800 });
    await link.buttonUp(); // still safe
    assert.equal(esp.pressEdges, 1);
});
