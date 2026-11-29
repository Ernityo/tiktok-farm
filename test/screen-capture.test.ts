import assert from 'node:assert/strict';
import test from 'node:test';

import sharp from 'sharp';

import { imageExtension, imageMimeType, ScreenCapture, type FrameSources } from '../src/devices/screen-capture.js';
import { WdaRemoteControl } from '../src/devices/wda-remote.js';

const blank = (width: number, height: number) => sharp({ create: { width, height, channels: 3, background: { r: 20, g: 30, b: 40 } } });
const png = (width = 60, height = 120) => blank(width, height).png().toBuffer();
const jpeg = (width = 60, height = 120) => blank(width, height).jpeg({ quality: 80 }).toBuffer();

/** A WdaRemoteControl whose fetch serves /screenshot (PNG) and the MJPEG stream (`stream`, or a failure). */
async function fakeRemote(stream: { frame?: Buffer; fail?: boolean }) {
    const screenshot = await png();
    const calls = { screenshot: 0, stream: 0 };
    const fetchImpl = (async (url: string) => {
        if (url === 'http://wda.test/screenshot') {
            calls.screenshot += 1;
            return Response.json({ value: screenshot.toString('base64') });
        }
        if (url === 'http://mjpeg.test/') {
            calls.stream += 1;
            if (stream.fail || !stream.frame) throw new Error('connect ECONNREFUSED');
            const frame = stream.frame;
            const body = Buffer.concat([
                Buffer.from(`--BoundaryString\r\nContent-type: image/jpeg\r\nContent-Length: ${frame.length}\r\n\r\n`),
                frame,
            ]);
            return new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(body); } }), { status: 200 });
        }
        throw new Error(`unexpected ${url}`);
    }) as typeof fetch;
    const remote = new WdaRemoteControl({ deviceUdid: 'udid-1', wdaUrl: 'http://wda.test', mjpegUrl: 'http://mjpeg.test', fetchImpl });
    return { remote, calls, screenshot };
}

function quietly<T>(run: (warnings: string[]) => Promise<T>): Promise<T> {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (message: string) => { warnings.push(message); };
    return run(warnings).finally(() => { console.warn = original; });
}

test('captureScreen: the first grab is a /screenshot, then full-res stream frames', async () => {
    const frame = await jpeg();
    const { remote, calls, screenshot } = await fakeRemote({ frame });
    assert.deepEqual(await remote.captureScreen('udid-1'), screenshot);
    assert.deepEqual(await remote.captureScreen('udid-1'), frame);
    assert.deepEqual(await remote.captureScreen('udid-1'), frame);
    assert.deepEqual(calls, { screenshot: 1, stream: 2 });
});

test('captureScreen falls back to /screenshot when the stream fails, warning once', async () => {
    await quietly(async (warnings) => {
        const { remote, calls, screenshot } = await fakeRemote({ fail: true });
        const capture = new ScreenCapture(remote, 'udid-1', { retryAfterMs: 0 });
        for (let grab = 0; grab < 3; grab++) assert.deepEqual(await capture.grab(), screenshot);
        assert.equal(calls.stream, 2, 'the stream is tried on every grab after the first');
        assert.equal(calls.screenshot, 3);
        assert.equal(warnings.length, 1);
        assert.match(warnings[0]!, /MJPEG frame failed.*ECONNREFUSED.*using \/screenshot/);
    });
});

test('captureScreen falls back when the frame is smaller than /screenshot (scaled stream)', async () => {
    await quietly(async (warnings) => {
        const { remote, calls, screenshot } = await fakeRemote({ frame: await jpeg(30, 60) });
        const capture = new ScreenCapture(remote, 'udid-1', { retryAfterMs: 0 });
        await capture.grab();
        assert.deepEqual(await capture.grab(), screenshot);
        assert.equal(calls.stream, 1);
        assert.equal(calls.screenshot, 2);
        assert.match(warnings[0]!, /30x60, \/screenshot is 60x120/);
    });
});

test('after a fallback the stream is left alone for a while, then tried again', async () => {
    let now = 0;
    let streamWorks = false;
    const frame = await jpeg();
    const screenshot = await png();
    const calls = { stream: 0, screenshot: 0 };
    const sources: FrameSources = {
        getStreamFrame: async () => {
            calls.stream += 1;
            if (!streamWorks) throw new Error('down');
            return frame;
        },
        getScreenshot: async () => { calls.screenshot += 1; return screenshot; },
    };
    const warnings: string[] = [];
    const capture = new ScreenCapture(sources, 'udid-1', { retryAfterMs: 10_000, now: () => now, warn: (message) => warnings.push(message) });
    await capture.grab(); // reference
    assert.deepEqual(await capture.grab(), screenshot); // stream fails
    now = 5_000;
    assert.deepEqual(await capture.grab(), screenshot);
    assert.equal(calls.stream, 1, 'not retried before retryAfterMs');
    streamWorks = true;
    now = 10_000;
    assert.deepEqual(await capture.grab(), frame);
    assert.equal(calls.stream, 2);
    assert.equal(warnings.length, 1);
});

test('imageExtension and imageMimeType tell JPEG from PNG', async () => {
    assert.equal(imageExtension(await jpeg()), 'jpg');
    assert.equal(imageExtension(await png()), 'png');
    assert.equal(imageMimeType(await jpeg()), 'image/jpeg');
    assert.equal(imageMimeType(await png()), 'image/png');
});
