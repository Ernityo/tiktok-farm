import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { humanSwipe, humanTap, type PointerAction } from '../src/devices/humanize.js';
import { isWdaConnectionLost } from '../src/devices/wda/connection-lost.js';
import { WdaHands } from '../src/devices/hands/wda-hands.js';
import { RemoteDeviceError, type PhoneTouch } from '../src/devices/phone.js';
import { WdaClient } from '../src/devices/wda/wda-client.js';
import { performSwipe, swipeCoordinates, tapCoordinate } from '../src/tiktok/actions.js';

interface SentRequest { url: string; method?: string; body: unknown }

/** The touch screen flows get (touchOf in src/tiktok/actions.ts), on WDA hands. */
function touchOn(fetchImpl: typeof fetch, udid = 'udid-1'): PhoneTouch {
    const hands = new WdaHands(new WdaClient({ wdaUrl: 'http://127.0.0.1:8123/', mjpegUrl: 'http://127.0.0.1:9123', fetchImpl }), udid);
    return { udid, perform: (actions) => hands.perform(actions) };
}

function recordingTouch(): { touch: PhoneTouch; sent: SentRequest[] } {
    const sent: SentRequest[] = [];
    const touch = touchOn((async (url: string, init?: RequestInit) => {
        sent.push({ url, method: init?.method, body: JSON.parse(String(init?.body)) });
        return new Response(JSON.stringify({ value: null }), { status: 200 });
    }) as typeof fetch);
    return { touch, sent };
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
    const { touch, sent } = recordingTouch();
    t.mock.method(Math, 'random', sequence());
    await tapCoordinate(touch, 120, 640, 'Like', { radius: 4 });

    const expected = humanTap({ x: 120, y: 640 }, { radius: 4 }, sequence());
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.url, 'http://127.0.0.1:8123/wda/absolute-actions');
    assert.equal(sent[0]!.method, 'POST');
    assert.deepEqual(sent[0]!.body, wdaBody(expected.actions));
});

test('swipeCoordinates and performSwipe send the planned swipe unchanged', async (t) => {
    const { touch, sent } = recordingTouch();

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

test('a closed WDA port forward during a tap counts as WDA lost', async () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8123'), { code: 'ECONNREFUSED' });
    const touch = touchOn((async () => { throw new TypeError('fetch failed', { cause: refused }); }) as typeof fetch);
    const error = await tapCoordinate(touch, 10, 10, 'x').then(() => undefined, (caught: unknown) => caught);
    assert.ok(error instanceof RemoteDeviceError);
    assert.equal(isWdaConnectionLost(error), true);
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
