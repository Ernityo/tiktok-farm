import assert from 'node:assert/strict';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import sharp from 'sharp';

import { LastFrameStore, lastFrameDirectory } from '../src/devices/last-frame.js';
import { ScreenCapture } from '../src/devices/screen-capture.js';

const tempDir = () => mkdtemp(path.join(os.tmpdir(), 'pf-last-frame-'));
const blank = () => sharp({ create: { width: 30, height: 60, channels: 3, background: { r: 20, g: 30, b: 40 } } });
const png = () => blank().png().toBuffer();
const jpeg = () => blank().jpeg().toBuffer();

test('a recorded frame reads back with its type and capture time', async () => {
    const store = new LastFrameStore({ directory: await tempDir() });
    assert.equal(await store.read('udid-1'), undefined);
    assert.equal(await store.capturedAt('udid-1'), undefined);

    const image = await jpeg();
    await store.record('udid-1', image, 1_700_000_000_123);
    const frame = await store.read('udid-1');
    assert.ok(frame);
    assert.deepEqual(frame.image, image);
    assert.equal(frame.contentType, 'image/jpeg');
    assert.equal(frame.capturedAt, 1_700_000_000_123);
    assert.equal(await store.capturedAt('udid-1'), 1_700_000_000_123);
    assert.equal(await store.read('udid-2'), undefined);
});

test('a frame in the other format replaces the previous one', async () => {
    const directory = await tempDir();
    const store = new LastFrameStore({ directory, minIntervalMs: 0 });
    await store.record('udid-1', await jpeg(), 1_000_000);
    const image = await png();
    await store.record('udid-1', image, 2_000_000);
    const frame = await store.read('udid-1');
    assert.equal(frame?.contentType, 'image/png');
    assert.deepEqual(frame?.image, image);
    assert.deepEqual(await readdir(directory), ['udid-1.png']);
});

test('writes go through a temp file renamed into place, leaving nothing behind', async () => {
    const directory = await tempDir();
    const store = new LastFrameStore({ directory, minIntervalMs: 0 });
    const writes = [];
    for (let i = 0; i < 5; i += 1) writes.push(store.record('udid-1', await jpeg(), 1_000_000 + i * 1000));
    await Promise.all(writes);
    assert.deepEqual(await readdir(directory), ['udid-1.jpg']);
    assert.equal((await store.read('udid-1'))?.capturedAt, 1_004_000, 'the newest frame lands last');
    // A leftover temp file (crashed writer) is never served.
    await writeFile(path.join(directory, '.udid-1.999.1.tmp'), 'partial');
    assert.equal((await store.read('udid-1'))?.contentType, 'image/jpeg');
});

test('recording is throttled per device', async () => {
    const store = new LastFrameStore({ directory: await tempDir(), minIntervalMs: 500 });
    await store.record('udid-1', await jpeg(), 10_000);
    await store.record('udid-1', await png(), 10_200); // too soon: skipped
    assert.equal((await store.read('udid-1'))?.capturedAt, 10_000);
    await store.record('udid-2', await png(), 10_200); // other device: not throttled
    assert.equal((await store.read('udid-2'))?.capturedAt, 10_200);
    await store.record('udid-1', await png(), 10_600);
    assert.equal((await store.read('udid-1'))?.capturedAt, 10_600);
});

test('a failing write never rejects, and unsafe UDIDs are ignored', async () => {
    const directory = await tempDir();
    const blocker = path.join(directory, 'not-a-dir');
    await writeFile(blocker, 'x');
    const store = new LastFrameStore({ directory: path.join(blocker, 'frames') });
    await store.record('udid-1', await jpeg()); // mkdir fails under a file: swallowed
    const safe = new LastFrameStore({ directory });
    await safe.record('../escape', await jpeg());
    assert.deepEqual(await readdir(directory), ['not-a-dir']);
    assert.equal(await safe.read('../escape'), undefined);
});

test('LAST_FRAME_DIR picks the directory, and "off" turns recording off', () => {
    assert.equal(lastFrameDirectory({}), path.resolve('.wda/last-frame'));
    assert.equal(lastFrameDirectory({ LAST_FRAME_DIR: '/tmp/frames' }), '/tmp/frames');
    assert.equal(lastFrameDirectory({ LAST_FRAME_DIR: 'off' }), undefined);
});

test('ScreenCapture keeps every grab as the last frame, without waiting for the write', async () => {
    const image = await png();
    const recorded: Array<{ udid: string; image: Buffer }> = [];
    const store = {
        record(udid: string, frame: Buffer) {
            recorded.push({ udid, image: frame });
            return new Promise<void>(() => undefined); // a write that never finishes
        },
    } as unknown as LastFrameStore;
    const capture = new ScreenCapture({
        getScreenshot: async () => image,
        getStreamFrame: async () => { throw new Error('no stream'); },
    }, 'udid-9', { lastFrames: store, warn: () => undefined });
    assert.deepEqual(await capture.grab(), image);
    assert.deepEqual(recorded, [{ udid: 'udid-9', image }]);
});

test('a store that throws does not fail the capture', async () => {
    const image = await png();
    const store = { record() { throw new Error('disk full'); } } as unknown as LastFrameStore;
    const capture = new ScreenCapture({
        getScreenshot: async () => image,
        getStreamFrame: async () => { throw new Error('no stream'); },
    }, 'udid-9', { lastFrames: store, warn: () => undefined });
    assert.deepEqual(await capture.grab(), image);
});
