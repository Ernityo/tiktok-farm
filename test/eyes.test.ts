import assert from 'node:assert/strict';
import test from 'node:test';

import sharp from 'sharp';

import { HelperEyes } from '../src/devices/eyes/helper-eyes.js';
import { wdaFrameSources, WdaEyes, type WdaFrameSources } from '../src/devices/eyes/wda-eyes.js';
import type { DeviceHelperHandle } from '../src/devices/helper/device-helper-link.js';
import type { HelperLease } from '../src/devices/helper/shared-helper.js';
import { openWdaPhone } from '../src/devices/open-phone.js';
import { imageExtension, imageMimeType } from '../src/devices/phone.js';
import type { RegisteredDevice } from '../src/devices/registry.js';
import { WdaClient } from '../src/devices/wda/wda-client.js';

const blank = (width: number, height: number) => sharp({ create: { width, height, channels: 3, background: { r: 20, g: 30, b: 40 } } });
const png = (width = 60, height = 120) => blank(width, height).png().toBuffer();
const jpeg = (width = 60, height = 120) => blank(width, height).jpeg({ quality: 80 }).toBuffer();

/** WDA eyes on a WDA client whose fetch serves /wda/screen, /screenshot (PNG) and the MJPEG stream (`stream`, or a failure). */
async function fakeWda(stream: { frame?: Buffer; fail?: boolean }) {
    const screenshot = await png();
    const calls = { screenshot: 0, stream: 0 };
    const fetchImpl = (async (url: string) => {
        if (url === 'http://wda.test/wda/screen') return Response.json({ value: { screenSize: { width: 30, height: 60 }, scale: 2 } });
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
    const client = new WdaClient({ wdaUrl: 'http://wda.test', mjpegUrl: 'http://mjpeg.test', fetchImpl });
    // What openPhone builds for a WDA phone (lossless is WDA /screenshot; no device helper is used).
    const eyes = new WdaEyes({ udid: 'udid-1', sources: wdaFrameSources(client) });
    return { eyes, sources: wdaFrameSources(client), calls, screenshot, fetchImpl };
}

function quietly<T>(run: (warnings: string[]) => Promise<T>): Promise<T> {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (message: string) => { warnings.push(message); };
    return run(warnings).finally(() => { console.warn = original; });
}

test('WdaEyes on a WDA client, frame(): the first grab is a /screenshot, then full-res stream frames', async () => {
    const frame = await jpeg();
    const { eyes, calls, screenshot } = await fakeWda({ frame });
    assert.deepEqual(await eyes.frame(), screenshot);
    assert.deepEqual(await eyes.frame(), frame);
    assert.deepEqual(await eyes.frame(), frame);
    assert.deepEqual(calls, { screenshot: 1, stream: 2 });
});

test('frame() falls back to /screenshot when the stream fails, warning once', async () => {
    await quietly(async (warnings) => {
        const { sources, calls, screenshot } = await fakeWda({ fail: true });
        const capture = new WdaEyes({ udid: 'udid-1', sources, dvt: false, retryAfterMs: 0 });
        for (let grab = 0; grab < 3; grab++) assert.deepEqual(await capture.frame(), screenshot);
        assert.equal(calls.stream, 2, 'the stream is tried on every grab after the first');
        assert.equal(calls.screenshot, 3);
        assert.equal(warnings.length, 1);
        assert.match(warnings[0]!, /MJPEG frame failed.*ECONNREFUSED.*using \/screenshot/);
    });
});

test('frame() falls back when the frame is smaller than /screenshot (scaled stream)', async () => {
    await quietly(async (warnings) => {
        const { sources, calls, screenshot } = await fakeWda({ frame: await jpeg(30, 60) });
        const capture = new WdaEyes({ udid: 'udid-1', sources, dvt: false, retryAfterMs: 0 });
        await capture.frame();
        assert.deepEqual(await capture.frame(), screenshot);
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
    const sources: WdaFrameSources = {
        getStreamFrame: async () => {
            calls.stream += 1;
            if (!streamWorks) throw new Error('down');
            return frame;
        },
        getScreenshot: async () => { calls.screenshot += 1; return screenshot; },
    };
    const warnings: string[] = [];
    const capture = new WdaEyes({ udid: 'udid-1', sources, dvt: false, retryAfterMs: 10_000, now: () => now, warn: (message) => warnings.push(message) });
    await capture.frame(); // reference
    assert.deepEqual(await capture.frame(), screenshot); // stream fails
    now = 5_000;
    assert.deepEqual(await capture.frame(), screenshot);
    assert.equal(calls.stream, 1, 'not retried before retryAfterMs');
    streamWorks = true;
    now = 10_000;
    assert.deepEqual(await capture.frame(), frame);
    assert.equal(calls.stream, 2);
    assert.equal(warnings.length, 1);
});

test('imageExtension and imageMimeType tell JPEG from PNG', async () => {
    assert.equal(imageExtension(await jpeg()), 'jpg');
    assert.equal(imageExtension(await png()), 'png');
    assert.equal(imageMimeType(await jpeg()), 'image/jpeg');
    assert.equal(imageMimeType(await png()), 'image/png');
});

test('WdaEyes with a DVT source: lossless and the frame fallback use DVT, full-size frames stay on MJPEG', async () => {
    const frame = await jpeg();
    const dvtPng = await png();
    const calls = { stream: 0, wdaScreenshot: 0, dvtGrab: 0, dvtClose: 0 };
    const sources: WdaFrameSources = {
        getStreamFrame: async () => { calls.stream += 1; return frame; },
        getScreenshot: async () => { calls.wdaScreenshot += 1; throw new Error('WDA /screenshot must not be called'); },
    };
    const eyes = new WdaEyes({
        udid: 'udid-1',
        sources,
        dvt: { lossless: async () => { calls.dvtGrab += 1; return dvtPng; }, close: async () => { calls.dvtClose += 1; } },
    });
    assert.equal(eyes.usesDvt, true);
    assert.deepEqual(await eyes.frame(), dvtPng, 'the first frame sets the reference size through DVT');
    assert.deepEqual(await eyes.frame(), frame, 'later frames are full-size MJPEG');
    assert.deepEqual(await eyes.lossless(), dvtPng, 'lossless goes to DVT');
    await eyes.close();
    assert.deepEqual(calls, { stream: 1, wdaScreenshot: 0, dvtGrab: 2, dvtClose: 1 });
});

test('WdaEyes falls back to WDA /screenshot for one call when the DVT grab fails, warning once', async () => {
    const wdaPng = await png();
    const dvtPng = await png(30, 60);
    const calls = { wdaScreenshot: 0, dvtGrab: 0 };
    let dvtWorks = false;
    const warnings: string[] = [];
    const eyes = new WdaEyes({
        udid: 'udid-1',
        sources: {
            getStreamFrame: async () => { throw new Error('no stream'); },
            getScreenshot: async () => { calls.wdaScreenshot += 1; return wdaPng; },
        },
        dvt: {
            lossless: async () => { calls.dvtGrab += 1; if (!dvtWorks) throw new Error('tunnel down'); return dvtPng; },
            close: async () => undefined,
        },
        warn: (message) => warnings.push(message),
    });
    assert.deepEqual(await eyes.lossless(), wdaPng);
    assert.deepEqual(await eyes.lossless(), wdaPng);
    dvtWorks = true;
    assert.deepEqual(await eyes.lossless(), dvtPng, 'DVT is tried again on every call');
    assert.deepEqual(calls, { wdaScreenshot: 2, dvtGrab: 3 });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /DVT screenshot failed: tunnel down; using \/screenshot/);
});

test('WdaEyes takes lossless images from WDA /screenshot unless DVT is asked for', async () => {
    const sources: WdaFrameSources = { getStreamFrame: async () => Buffer.alloc(0), getScreenshot: async () => Buffer.alloc(0) };
    assert.equal(new WdaEyes({ udid: 'udid-1', sources }).usesDvt, false, 'the default: WDA /screenshot');
    assert.equal(new WdaEyes({ udid: 'udid-1', sources, dvt: false }).usesDvt, false);
    assert.equal(new WdaEyes({ udid: 'udid-1', sources, dvt: true }).usesDvt, true, 'asked for (no helper starts before the first grab)');
    assert.equal(new WdaEyes({ udid: 'udid-1', sources, dvt: { service: 'dvt' } }).usesDvt, true);
});

/** A lease on a fake helper link that serves `image` (counts.grab) and counts the leases given back (counts.close). */
function fakeLease(image: Buffer, counts: { grab: number; close: number }, asked: string[] = []) {
    const leased: string[] = [];
    const link = {
        screenshot: async (service?: string) => { counts.grab += 1; asked.push(service ?? 'dvt'); return image; },
    } as unknown as DeviceHelperHandle;
    const lease = (udid: string): HelperLease => {
        leased.push(udid);
        return { link, release: async () => { counts.close += 1; } };
    };
    return { lease, leased };
}

test('HelperEyes: frame and lossless are the helper\'s screenshots of its service; the lease is taken at the first grab and given back by close', async () => {
    const dvtPng = await png();
    const counts = { grab: 0, close: 0 };
    const asked: string[] = [];
    const { lease, leased } = fakeLease(dvtPng, counts, asked);
    const eyes = new HelperEyes({ udid: 'udid-ble', service: 'coredevice', lease });
    assert.equal(leased.length, 0, 'no lease before the first grab');
    assert.deepEqual(await eyes.frame(), dvtPng);
    assert.deepEqual(await eyes.lossless(), dvtPng);
    assert.deepEqual(leased, ['udid-ble'], 'one lease for both grabs');
    assert.deepEqual(asked, ['coredevice', 'coredevice'], 'the service option reaches the helper');
    await eyes.close();
    await eyes.close();
    assert.deepEqual(counts, { grab: 2, close: 1 });
    await assert.rejects(() => eyes.frame(), /closed/);
    assert.equal(new HelperEyes({ udid: 'udid-1', lease }).service, 'dvt', 'DVT is the default service');
});

test('HelperEyes asks once more after a failed grab, on the same lease', async () => {
    const dvtPng = await png();
    let grabs = 0;
    let leases = 0;
    let broken = false;
    const link = {
        screenshot: async () => {
            grabs += 1;
            if (grabs === 1 || broken) throw new Error('Device helper exited (1)');
            return dvtPng;
        },
    } as unknown as DeviceHelperHandle;
    const eyes = new HelperEyes({ udid: 'udid-1', lease: () => { leases += 1; return { link, release: async () => undefined }; } });
    // Two grabs at the same time share the lease; the first one fails and is asked again.
    const [a, b] = await Promise.all([eyes.frame(), eyes.lossless()]);
    assert.deepEqual(a, dvtPng);
    assert.deepEqual(b, dvtPng);
    assert.equal(grabs, 3);
    assert.equal(leases, 1);
    broken = true;
    await assert.rejects(() => eyes.frame(), /Device helper exited/);
    assert.equal(grabs, 5, 'one more try, then the error');
    await eyes.close();
});

test('HelperEyes on a link someone else owns: both calls are that link\'s screenshot, and closing leaves the link alone', async () => {
    const image = await png();
    let shots = 0;
    let closed = 0;
    const link = { screenshot: async () => { shots += 1; return image; }, close: () => { closed += 1; } };
    const eyes = new HelperEyes({ udid: 'udid-se3', link, lease: () => { throw new Error('no lease is taken with a given link'); } });
    assert.deepEqual(await eyes.frame(), image);
    assert.deepEqual(await eyes.lossless(), image);
    await eyes.close();
    assert.equal(shots, 2);
    assert.equal(closed, 0);
});

const WDA_PHONE: RegisteredDevice = { name: 'XR', udid: 'udid-1', pluginData: {} };
const noCheck = async () => undefined;

test('a WDA phone with eyes "dvt" (or the old captureSource) takes every image over DVT; WDA only says the screen size', async () => {
    const dvtPng = await png();
    for (const choice of [{ eyes: 'dvt' }, { captureSource: 'dvt' }] as const) {
        const counts = { grab: 0, close: 0 };
        const asked: string[] = [];
        const phone = await openWdaPhone({ ...WDA_PHONE, ...choice }, {
            lastFrames: null,
            wda: {
                wdaUrl: 'http://wda.test', mjpegUrl: 'http://mjpeg.test', verify: noCheck,
                dvt: { lease: fakeLease(dvtPng, counts).lease },
                fetchImpl: (async (url: string) => {
                    asked.push(url);
                    if (url === 'http://wda.test/wda/screen') return Response.json({ value: { screenSize: { width: 30, height: 60 }, scale: 2 } });
                    throw new Error(`WDA must not be called for DVT capture (${url})`);
                }) as typeof fetch,
            },
        });
        assert.equal(phone.eyesKind, 'dvt');
        assert.deepEqual(await phone.eyes.frame(), dvtPng);
        assert.deepEqual(await phone.eyes.lossless(), dvtPng);
        assert.deepEqual(await phone.eyes.frame(), dvtPng);
        await phone.close();
        assert.deepEqual(counts, { grab: 3, close: 1 });
        assert.deepEqual(asked, ['http://wda.test/wda/screen'], 'no image and no stream setting from WDA');
    }
});

test('a WDA phone with eyes "wda": lossless is WDA /screenshot, DVT when asked', async () => {
    const { calls, screenshot, fetchImpl } = await fakeWda({ frame: await jpeg() });
    const wda = { wdaUrl: 'http://wda.test', mjpegUrl: 'http://mjpeg.test', verify: noCheck, stream: 'off' as const, fetchImpl };
    const phone = await openWdaPhone(WDA_PHONE, { lastFrames: null, wda });
    assert.equal(phone.eyesKind, 'wda');
    assert.deepEqual(await phone.eyes.lossless(), screenshot);
    assert.deepEqual(await phone.eyes.lossless(), screenshot);
    assert.deepEqual(calls, { screenshot: 2, stream: 0 });
    await phone.close();

    const dvtPng = await png();
    const counts = { grab: 0, close: 0 };
    const withDvt = await openWdaPhone(WDA_PHONE, { lastFrames: null, wda: { ...wda, dvt: { lease: fakeLease(dvtPng, counts).lease } } });
    assert.deepEqual(await withDvt.eyes.lossless(), dvtPng);
    await withDvt.close();
    assert.deepEqual(counts, { grab: 1, close: 1 });
    assert.deepEqual(calls, { screenshot: 2, stream: 0 }, 'WDA gave no image');
});
