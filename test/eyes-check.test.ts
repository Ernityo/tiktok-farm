import assert from 'node:assert/strict';
import test from 'node:test';

import sharp from 'sharp';

import { CoreDeviceRemoteControl } from '../src/devices/coredevice/coredevice-remote.js';
import type { HidLinkHandle } from '../src/devices/coredevice/hid-link.js';
import {
    describeImage, formatReports, measureEyes, measureMethod, medianOf, percentile,
    type EyesUnderTest, type ImageInfo,
} from '../src/devices/eyes-check.js';

/** Eyes whose grabs take the given times on a fake clock. */
function fakeEyes(durations: { frame: number[]; lossless: number[] }) {
    let clock = 0;
    const calls: string[] = [];
    const take = (method: 'frame' | 'lossless') => async (): Promise<Buffer> => {
        const ms = durations[method].shift();
        if (ms === undefined) throw new Error(`no more ${method} grabs planned`);
        clock += ms;
        calls.push(method);
        // jpg frames get smaller as they go, png ones are all the same size
        return Buffer.alloc(method === 'frame' ? 1000 + ms : 4096, method === 'frame' ? 'j' : 'p');
    };
    const eyes: EyesUnderTest = { frame: take('frame'), lossless: take('lossless') };
    const describe = async (image: Buffer): Promise<ImageInfo> => image[0] === 'j'.charCodeAt(0)
        ? { format: 'jpg', width: 750, height: 1334 }
        : { format: 'png', width: 750, height: 1334 };
    return { eyes, calls, now: () => clock, describe };
}

test('percentile uses the nearest rank and medianOf the middle value', () => {
    const fifty = Array.from({ length: 50 }, (_, index) => 50 - index); // 50..1, unsorted on purpose
    assert.equal(percentile(fifty, 0.9), 45);
    assert.equal(percentile(fifty, 1), 50);
    assert.equal(percentile([7], 0.9), 7);
    assert.equal(medianOf(fifty), 25.5);
    assert.equal(medianOf([3, 1, 2]), 2);
    assert.throws(() => percentile([], 0.9));
    assert.throws(() => medianOf([]));
});

test('measureMethod keeps warm-up grabs out of the statistics', async () => {
    const fake = fakeEyes({ frame: [900, 300, 10, 20, 30, 40, 100], lossless: [] });
    const report = await measureMethod(fake.eyes, 'frame', { count: 5, now: fake.now, describe: fake.describe });
    assert.deepEqual(report.warmupMs, [900, 300]);
    assert.deepEqual(report.samplesMs, [10, 20, 30, 40, 100]);
    assert.equal(report.medianMs, 30);
    assert.equal(report.p90Ms, 100);
    assert.equal(report.worstMs, 100);
    assert.deepEqual(report.image, { format: 'jpg', width: 750, height: 1334 });
    assert.equal(report.sameImageEveryGrab, true);
    assert.equal(report.medianBytes, 1030);
    assert.deepEqual([report.minBytes, report.maxBytes], [1010, 1100]);
    assert.equal(fake.calls.length, 7);
});

test('measureEyes measures frame first, then lossless, each back to back', async () => {
    const fake = fakeEyes({ frame: [5, 5, 1, 2, 3], lossless: [50, 50, 10, 30, 20] });
    const reports = await measureEyes(fake.eyes, { count: 3, now: fake.now, describe: fake.describe });
    assert.deepEqual(reports.map((report) => report.method), ['frame', 'lossless']);
    assert.deepEqual(fake.calls, [...Array<string>(5).fill('frame'), ...Array<string>(5).fill('lossless')]);
    assert.equal(reports[1]!.medianMs, 20);
    assert.equal(reports[1]!.worstMs, 30);
    assert.equal(reports[1]!.image.format, 'png');
    assert.equal(reports[1]!.medianBytes, 4096);
});

test('measureMethod reports when the image changes between grabs and refuses a bad count', async () => {
    const fake = fakeEyes({ frame: [1, 1, 1, 1], lossless: [] });
    let seen = 0;
    const describe = async (): Promise<ImageInfo> => {
        seen += 1;
        return seen === 1 ? { format: 'jpg', width: 750, height: 1334 } : { format: 'png', width: 750, height: 1334 };
    };
    const report = await measureMethod(fake.eyes, 'frame', { count: 2, now: fake.now, describe });
    assert.equal(report.sameImageEveryGrab, false);
    await assert.rejects(measureMethod(fake.eyes, 'frame', { count: 0 }));
});

test('measureEyes measures only the methods asked for', async () => {
    const fake = fakeEyes({ frame: [], lossless: [9, 9, 4] });
    const reports = await measureEyes(fake.eyes, { count: 1, methods: ['lossless'], now: fake.now, describe: fake.describe });
    assert.deepEqual(reports.map((report) => report.method), ['lossless']);
    assert.deepEqual(fake.calls, ['lossless', 'lossless', 'lossless']);
});

test('formatReports writes one table row per method', async () => {
    const fake = fakeEyes({ frame: [900, 300, 10, 20, 30], lossless: [800, 700, 600, 500, 400] });
    const table = formatReports(await measureEyes(fake.eyes, { count: 3, now: fake.now, describe: fake.describe }));
    const rows = table.split('\n');
    assert.equal(rows.length, 4);
    assert.equal(rows[2], '| frame | 3 | 20 | 30 | 30 | jpg | 750x1334 | 1 | 1-1 | 900, 300 |');
    assert.equal(rows[3], '| lossless | 3 | 500 | 600 | 600 | png | 750x1334 | 4 | 4-4 | 800, 700 |');
});

test('a control\'s eyes are what is measured, and describeImage reads a real image', async () => {
    const png = await sharp({ create: { width: 4, height: 6, channels: 3, background: '#000' } }).png().toBuffer();
    const jpg = await sharp({ create: { width: 4, height: 6, channels: 3, background: '#000' } }).jpeg().toBuffer();
    const asked: string[] = [];
    const link = { screenshot: async () => { asked.push('helper'); return png; }, close: () => undefined } as unknown as HidLinkHandle;
    const control = new CoreDeviceRemoteControl({ deviceUdid: 'PHONE', link, devicectl: async () => ({ stdout: '{}' }), lastFrames: null });
    const [report] = await measureEyes(control.eyes, { count: 2, warmup: 1, methods: ['lossless'] });
    assert.deepEqual(report!.image, { format: 'png', width: 4, height: 6 });
    assert.deepEqual(asked, ['helper', 'helper', 'helper']);
    assert.deepEqual(await describeImage(jpg), { format: 'jpg', width: 4, height: 6 });
});
