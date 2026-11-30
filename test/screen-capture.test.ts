import assert from 'node:assert/strict';
import test from 'node:test';

import sharp from 'sharp';

import {
    DvtFrameSource,
    imageExtension,
    imageMimeType,
    ScreenCapture,
    type FrameSources,
} from '../src/devices/screen-capture.js';
import type { DvtCaptureHandle } from '../src/devices/dvt-capture.js';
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

test('ScreenCapture with dvt option uses DVT for lossless/fallback while keeping MJPEG fast path', async () => {
    const frame = await jpeg();
    const dvtPng = await png();
    const calls = { stream: 0, wdaScreenshot: 0, dvtGrab: 0, dvtClose: 0 };
    const sources: FrameSources = {
        getStreamFrame: async () => { calls.stream += 1; return frame; },
        getScreenshot: async () => { calls.wdaScreenshot += 1; throw new Error('WDA /screenshot must not be called'); },
    };
    const dvt: DvtCaptureHandle = {
        grab: async () => { calls.dvtGrab += 1; return dvtPng; },
        close: () => { calls.dvtClose += 1; },
    };
    const capture = new ScreenCapture(sources, 'udid-1', { dvt, lastFrames: null });
    assert.deepEqual(await capture.grab(), dvtPng, 'first grab establishes reference size via DVT');
    assert.deepEqual(await capture.grab(), frame, 'subsequent grabs use full-res MJPEG');
    assert.deepEqual(await capture.grabLossless(), dvtPng, 'grabLossless routes to DVT');
    capture.close();
    assert.deepEqual(calls, { stream: 1, wdaScreenshot: 0, dvtGrab: 2, dvtClose: 0 });
});

test('ScreenCapture with source: dvt skips MJPEG completely and closes owned DVT helper', async () => {
    const dvtPng = await png();
    const calls = { stream: 0, wdaScreenshot: 0, started: 0, grab: 0, close: 0 };
    const sources: FrameSources = {
        getStreamFrame: async () => { calls.stream += 1; throw new Error('MJPEG must not be called'); },
        getScreenshot: async () => { calls.wdaScreenshot += 1; throw new Error('WDA /screenshot must not be called'); },
    };
    const capture = new ScreenCapture(sources, 'udid-1', {
        source: 'dvt',
        lastFrames: null,
        dvt: {
            start: async () => {
                calls.started += 1;
                return {
                    grab: async () => { calls.grab += 1; return dvtPng; },
                    close: () => { calls.close += 1; },
                };
            },
        },
    });
    assert.deepEqual(await capture.grab(), dvtPng);
    assert.deepEqual(await capture.grab(), dvtPng);
    capture.close();
    assert.deepEqual(calls, { stream: 0, wdaScreenshot: 0, started: 1, grab: 2, close: 1 });
});

test('ScreenCapture.fromDvt works with zero WDA sources', async () => {
    const dvtPng = await png();
    let closed = 0;
    const capture = ScreenCapture.fromDvt('udid-ble', {
        lastFrames: null,
        dvt: {
            start: async (opts) => {
                assert.equal(opts.udid, 'udid-ble');
                return {
                    grab: async () => dvtPng,
                    close: () => { closed += 1; },
                };
            },
        },
    });
    assert.deepEqual(await capture.grab(), dvtPng);
    assert.deepEqual(await capture.grabLossless(), dvtPng);
    capture.close();
    assert.equal(closed, 1);
});

test('DvtFrameSource deduplicates concurrent starts and restarts once after a grab failure', async () => {
    const dvtPng = await png();
    let starts = 0;
    let closes = 0;
    let failOnce = true;
    const source = new DvtFrameSource({
        udid: 'udid-1',
        start: async () => {
            starts += 1;
            const instance = starts;
            await new Promise((resolve) => setTimeout(resolve, 10));
            return {
                grab: async () => {
                    if (instance === 1 && failOnce) {
                        failOnce = false;
                        throw new Error('DVT helper exited');
                    }
                    return dvtPng;
                },
                close: () => { closes += 1; },
            };
        },
    });

    // Two concurrent grabs share one start; the first one fails and triggers one restart.
    const [a, b] = await Promise.all([source.getScreenshot('udid-1'), source.getScreenshot('udid-1')]);
    assert.deepEqual(a, dvtPng);
    assert.deepEqual(b, dvtPng);
    assert.equal(starts, 2);
    assert.equal(closes, 1);

    await assert.rejects(() => source.getScreenshot('other-udid'), /bound to udid-1/);
    source.close();
    assert.equal(closes, 2);
    await assert.rejects(() => source.getScreenshot('udid-1'), /closed/);
});

test('WdaRemoteControl routes lossless screenshots and captureSource=dvt through DVT without WDA /screenshot', async () => {
    const dvtPng = await png();
    let dvtGrabs = 0;
    let dvtCloses = 0;
    const remote = new WdaRemoteControl({
        deviceUdid: 'udid-1',
        wdaUrl: 'http://wda.test',
        mjpegUrl: 'http://mjpeg.test',
        captureSource: 'dvt',
        dvt: {
            start: async () => ({
                grab: async () => { dvtGrabs += 1; return dvtPng; },
                close: () => { dvtCloses += 1; },
            }),
        },
        fetchImpl: (async (url: string) => {
            throw new Error(`WDA must not be called for DVT capture (${url})`);
        }) as typeof fetch,
    });
    assert.deepEqual(await remote.captureScreen('udid-1'), dvtPng);
    assert.deepEqual(await remote.getLosslessScreenshot('udid-1'), dvtPng);
    remote.close();
    assert.equal(dvtGrabs, 2);
    assert.equal(dvtCloses, 1);
});
