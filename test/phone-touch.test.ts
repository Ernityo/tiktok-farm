import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { touchKeepingAppiumAlive } from '../src/devices/appium-keepalive.js';
import { humanSwipe, humanTap, type PointerAction } from '../src/devices/humanize.js';
import { TouchEventHub, type TouchEventMessage } from '../src/devices/touch-events.js';
import { isWdaConnectionLost } from '../src/devices/wda/connection-lost.js';
import { RemoteDeviceError, WdaRemoteControl } from '../src/devices/wda-remote.js';
import { performSwipe, swipeCoordinates, tapCoordinate } from '../src/tiktok/actions.js';

interface SentRequest { url: string; method?: string; body: unknown }

function recordingRemote(udid = 'udid-1'): { remote: WdaRemoteControl; sent: SentRequest[] } {
    const sent: SentRequest[] = [];
    const remote = new WdaRemoteControl({
        deviceUdid: udid,
        wdaUrl: 'http://127.0.0.1:8123/',
        fetchImpl: (async (url: string, init?: RequestInit) => {
            sent.push({ url, method: init?.method, body: JSON.parse(String(init?.body)) });
            return new Response(JSON.stringify({ value: null }), { status: 200 });
        }) as typeof fetch,
    });
    return { remote, sent };
}

/** What WDA receives for `actions`: one touch finger, every move in viewport coordinates. */
function wdaBody(actions: readonly PointerAction[]): unknown {
    return {
        actions: [{
            type: 'pointer',
            id: 'finger1',
            parameters: { pointerType: 'touch' },
            actions: actions.map((item) => item.type === 'pointerMove' ? { ...item, origin: 'viewport' } : item),
        }],
    };
}

/** A fixed random sequence, so a tap or swipe can be planned twice identically. */
function sequence(): () => number {
    let n = 0;
    return () => {
        n += 1;
        return (Math.sin(n) + 1) / 2;
    };
}

test('tapCoordinate plays the same humanTap actions on /wda/absolute-actions', async (t) => {
    const { remote, sent } = recordingRemote();
    t.mock.method(Math, 'random', sequence());
    await tapCoordinate(remote.touch('udid-1'), 120, 640, 'Like', { radius: 4 });

    const expected = humanTap({ x: 120, y: 640 }, { radius: 4 }, sequence());
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.url, 'http://127.0.0.1:8123/wda/absolute-actions');
    assert.equal(sent[0]!.method, 'POST');
    assert.deepEqual(sent[0]!.body, wdaBody(expected.actions));
});

test('swipeCoordinates and performSwipe send the planned swipe unchanged', async (t) => {
    const { remote, sent } = recordingRemote();
    const touch = remote.touch('udid-1');

    const planned = humanSwipe({ x: 200, y: 700 }, { x: 200, y: 200 }, 300, {}, sequence());
    const returned = await performSwipe(touch, planned);
    assert.equal(returned, planned);
    assert.deepEqual(sent[0]!.body, wdaBody(planned.actions));

    t.mock.method(Math, 'random', sequence());
    const swipe = await swipeCoordinates(touch, { x: 200, y: 700 }, { x: 200, y: 200 }, 300, { startRadius: { x: 18, y: 6 } });
    const expected = humanSwipe({ x: 200, y: 700 }, { x: 200, y: 200 }, 300, { startRadius: { x: 18, y: 6 } }, sequence());
    assert.deepEqual(swipe, expected);
    assert.deepEqual(sent[1]!.body, wdaBody(expected.actions));
    assert.equal(sent.length, 2);
});

test('automation taps and swipes reach the touch overlay once, tagged with the touched device', async () => {
    const port = 40000 + Math.floor(Math.random() * 10000);
    process.env.TOUCH_EVENTS_PORT = String(port);
    const hub = new TouchEventHub();
    await hub.start(port);
    try {
        const messages: TouchEventMessage[] = [];
        const two = new Promise<void>((resolve) => {
            hub.subscribe('udid-7', (message) => {
                messages.push(message);
                if (messages.length === 2) resolve();
            });
        });
        const { remote } = recordingRemote('udid-7');
        const touch = remote.touch('udid-7');
        await tapCoordinate(touch, 50, 60, 'tab', { radius: 0 });
        await swipeCoordinates(touch, { x: 100, y: 500 }, { x: 100, y: 100 }, 250);
        await two;
        await new Promise((resolve) => setTimeout(resolve, 50)); // no stray duplicates
        assert.equal(messages.length, 2);
        assert.deepEqual(messages[0]!.touch, { type: 'tap', x: 50, y: 60 });
        assert.equal(messages[0]!.source, 'automation');
        assert.equal(messages[1]!.touch.type, 'swipe');
    } finally {
        await hub.close();
        delete process.env.TOUCH_EVENTS_PORT;
    }
});

test('touch() only hands out the device the remote control is for', () => {
    const { remote } = recordingRemote('udid-1');
    assert.throws(() => remote.touch('someone-else'), RemoteDeviceError);
});

test('a closed WDA port forward during a tap counts as WDA lost', async () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8123'), { code: 'ECONNREFUSED' });
    const remote = new WdaRemoteControl({
        deviceUdid: 'udid-1',
        fetchImpl: (async () => { throw new TypeError('fetch failed', { cause: refused }); }) as typeof fetch,
    });
    const error = await tapCoordinate(remote.touch('udid-1'), 10, 10, 'x').then(() => undefined, (caught: unknown) => caught);
    assert.ok(error instanceof RemoteDeviceError);
    assert.equal(isWdaConnectionLost(error), true);
});

test('touchKeepingAppiumAlive pings Appium after each touch and never fails one over it', async () => {
    const { remote, sent } = recordingRemote();
    const order: string[] = [];
    let pings = 0;
    const driver = {
        getTimeouts: async () => {
            pings += 1;
            order.push(`ping after ${sent.length} touch(es)`);
            throw new Error('session gone');
        },
    };
    const touch = touchKeepingAppiumAlive(remote.touch('udid-1'), driver as never);
    assert.equal(touch.udid, 'udid-1');
    await tapCoordinate(touch, 10, 20, 'a');
    await swipeCoordinates(touch, { x: 100, y: 500 }, { x: 100, y: 100 }, 250);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sent.length, 2);
    assert.equal(pings, 2);
    assert.deepEqual(order, ['ping after 1 touch(es)', 'ping after 2 touch(es)']);
});

test('nothing in src/ taps or swipes through an Appium session', async () => {
    const SRC = fileURLToPath(new URL('../src/', import.meta.url));
    async function files(directory: string): Promise<string[]> {
        const entries = await readdir(directory, { withFileTypes: true });
        const nested = await Promise.all(entries.map((entry) => {
            const full = path.join(directory, entry.name);
            if (entry.isDirectory()) return files(full);
            return Promise.resolve(entry.name.endsWith('.ts') ? [full] : []);
        }));
        return nested.flat();
    }
    const offenders: string[] = [];
    for (const file of await files(SRC)) {
        const lines = (await readFile(file, 'utf8')).split('\n');
        lines.forEach((line, index) => {
            if (/^\s*(\/\/|\*)/.test(line)) return;
            if (/\b(performActions|releaseActions|touchPerform|touchAction)\b/.test(line)) {
                offenders.push(`${path.relative(SRC, file)}:${index + 1}: ${line.trim()}`);
            }
        });
    }
    assert.deepEqual(offenders, []);
});
