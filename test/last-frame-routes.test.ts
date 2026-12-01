import { inject } from './support.js';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import sharp from 'sharp';

import { LastFrameStore } from '../src/devices/eyes/last-frame.js';
import type { PhoneRemote } from '../src/devices/phone-pool.js';
import type { SchedulerRepository } from '../src/scheduler/repository.js';

// registry.ts resolves DEVICES_CONFIG_PATH once, at first import.
const configPath = path.join(await mkdtemp(path.join(os.tmpdir(), 'pf-frame-routes-')), 'devices.json');
process.env.DEVICES_CONFIG_PATH = configPath;
await writeFile(configPath, JSON.stringify([{ name: 'Phone', udid: 'udid-1', wdaLocalPort: 8100, mjpegLocalPort: 9100, pluginData: {} }]));
// Imported only now, after DEVICES_CONFIG_PATH is set.
const { WdaIdentityError } = await import('../src/devices/verify-wda.js');
const { PluginRegistry } = await import('../src/registry.js');

const scheduler = {
    async activeExecution() { return null; },
    async listSchedules() { return []; },
} as unknown as SchedulerRepository;

const jpeg = () => sharp({ create: { width: 30, height: 60, channels: 3, background: { r: 1, g: 2, b: 3 } } }).jpeg().toBuffer();

/** A phone that must never be reached unless a test says so. */
function stubRemote(captureScreen: PhoneRemote['captureScreen'] = async () => { throw new Error('the phone must not be touched'); }) {
    const calls = { capture: 0 };
    const unexpected = async () => { throw new Error('the phone must not be touched'); };
    const remote = {
        getScreenInfo: unexpected, getScreenshot: unexpected,
        performAction: unexpected, isLocked: unexpected, forget() {},
        captureScreen: (udid: string) => { calls.capture += 1; return captureScreen(udid); },
    } satisfies PhoneRemote;
    return { remote, calls };
}

async function appWith(remote: ReturnType<typeof stubRemote>['remote'], lastFrames: LastFrameStore) {
    const { createApp } = await import('../src/api/app.js');
    return createApp({ plugins: new PluginRegistry([]), scheduler, remote, lastFrames });
}

test('GET last-frame serves the stored frame with its capture time, 404 when there is none', async (context) => {
    const lastFrames = new LastFrameStore({ directory: await mkdtemp(path.join(os.tmpdir(), 'pf-frames-')) });
    const { remote, calls } = stubRemote();
    const app = await appWith(remote, lastFrames);
    context.after(() => app.close());

    const none = await inject(app, { method: 'GET', url: '/api/devices/udid-1/last-frame' });
    assert.equal(none.statusCode, 404);
    assert.match(none.json().error, /No frame/);

    const image = await jpeg();
    await lastFrames.record('udid-1', image, 1_700_000_000_000);
    const served = await inject(app, { method: 'GET', url: '/api/devices/udid-1/last-frame' });
    assert.equal(served.statusCode, 200);
    assert.equal(served.headers['content-type'], 'image/jpeg');
    assert.equal(served.headers['x-captured-at'], '1700000000000');
    assert.equal(served.headers['cache-control'], 'no-store');
    assert.deepEqual(served.rawPayload, image);
    assert.equal(calls.capture, 0, 'reading the last frame never asks the phone');
});

test('POST frame takes one frame through captureScreen and returns it', async (context) => {
    const lastFrames = new LastFrameStore({ directory: await mkdtemp(path.join(os.tmpdir(), 'pf-frames-')) });
    const image = await jpeg();
    const { remote, calls } = stubRemote(async () => image);
    const app = await appWith(remote, lastFrames);
    context.after(() => app.close());

    const taken = await inject(app, { method: 'POST', url: '/api/devices/udid-1/frame' });
    assert.equal(taken.statusCode, 200);
    assert.equal(taken.headers['content-type'], 'image/jpeg');
    assert.ok(Number(taken.headers['x-captured-at']) > 0);
    assert.deepEqual(taken.rawPayload, image);
    assert.equal(calls.capture, 1);

    const unknown = await inject(app, { method: 'POST', url: '/api/devices/someone-else/frame' });
    assert.equal(unknown.statusCode, 404);
    assert.equal(calls.capture, 1);
});

test('POST frame is refused with a clear error when the WDA is not verified', async (context) => {
    const lastFrames = new LastFrameStore({ directory: await mkdtemp(path.join(os.tmpdir(), 'pf-frames-')) });
    const { remote } = stubRemote(async () => {
        throw new WdaIdentityError('WDA for udid-1 is not ready (connecting): Waiting for WDA');
    });
    const app = await appWith(remote, lastFrames);
    context.after(() => app.close());

    const refused = await inject(app, { method: 'POST', url: '/api/devices/udid-1/frame' });
    assert.equal(refused.statusCode, 503);
    assert.match(refused.json().error, /Could not take a frame: WDA for udid-1 is not ready/);
});

test('the dashboard\'s phone remote refuses a frame before anything reaches the phone when verification fails', async () => {
    const { PhonePool, phoneRemote } = await import('../src/devices/phone-pool.js');
    const requests: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string) => { requests.push(String(url)); throw new Error('the phone must not be touched'); }) as typeof fetch;
    try {
        // The real openPhone on the devices.json entry: only the identity check is replaced.
        const remote = phoneRemote(new PhonePool({ verify: async () => { throw new WdaIdentityError('not verified'); } }));
        await assert.rejects(remote.captureScreen('udid-1'), (error: unknown) => error instanceof WdaIdentityError);
        assert.deepEqual(requests, []);
    } finally {
        globalThis.fetch = original;
    }
});

test('the live stream, screenshot polling, remote action and touch feed routes are gone', async (context) => {
    const lastFrames = new LastFrameStore({ directory: await mkdtemp(path.join(os.tmpdir(), 'pf-frames-')) });
    const { remote, calls } = stubRemote();
    const app = await appWith(remote, lastFrames);
    context.after(() => app.close());

    for (const [method, url] of [
        ['GET', '/api/devices/udid-1/remote/stream'],
        ['GET', '/api/devices/udid-1/remote/screenshot'],
        ['POST', '/api/devices/udid-1/remote/action'],
        ['GET', '/api/devices/udid-1/remote/touches'],
    ] as const) {
        const response = await inject(app, { method, url, ...(method === 'POST' ? { payload: { type: 'home' } } : {}) });
        assert.equal(response.statusCode, 404, `${method} ${url}`);
    }
    assert.equal(calls.capture, 0);
});
