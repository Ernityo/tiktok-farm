import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import sharp from 'sharp';

import { DEFAULT_BLE_CALIBRATION } from '../src/devices/ble/pointer-planner.js';
import {
    CursorTracker,
    decodeGray,
    locateBorderPointer,
    locatePointer,
    type GrayImage,
    type PointerDetection,
    type PositionLink,
    type RgbImage,
} from '../src/devices/ble/cursor-tracker.js';
import { explainCaptureError } from '../src/devices/helper/device-helper-link.js';
import {
    PX_PER_PT,
    blank,
    cloneImage,
    drawPointer,
    fillDisc,
    gradient,
    quantize,
    ringStroke,
    softBlob,
    textBlock,
    videoLike,
} from './ble-cursor-synth.js';

// Real frames (iPhone 11 Pro Max, 3x), grey crops named <what>-<left px>-<top px>.png.
const fixture = async (name: string): Promise<{ image: GrayImage; originPt: { x: number; y: number } }> => {
    const m = /-(\d+)-(\d+)\.png$/.exec(name)!;
    const image = await decodeGray(await readFile(new URL(`./fixtures/ble-cursor/${name}`, import.meta.url)));
    return { image, originPt: { x: Number(m[1]) / 3, y: Number(m[2]) / 3 } };
};
/** Pointer center in the real CoreDevice frame, from its edges (px 645.5..703.5 x 1321.5..1379.5). */
const REAL_CENTER = { x: 674.5 / 3, y: 1350.5 / 3 };
/** Where the planner thought the pointer was when that frame was taken (dead-reckoning drift ~15 pt). */
const REAL_PREDICTED = { x: 213, y: 459 };

const dist = (d: PointerDetection | { x: number; y: number }, p: { x: number; y: number }) => Math.hypot(d.x - p.x, d.y - p.y);
const opts = { pxPerPt: PX_PER_PT };

function assertNear(d: PointerDetection | null, p: { x: number; y: number }, label: string, tol = 2): PointerDetection {
    assert.ok(d, `${label}: pointer not found`);
    assert.ok(dist(d, p) <= tol, `${label}: found (${d.x.toFixed(2)}, ${d.y.toFixed(2)}), expected (${p.x}, ${p.y})`);
    return d;
}

test('finds the pointer on the real CoreDevice frame within 2 pt (ROI around a drifted prediction, and full frame)', async () => {
    const { image, originPt } = await fixture('coredevice-pointer-574-1250.png');
    const roi = assertNear(locatePointer(image, REAL_PREDICTED, { ...opts, originPt }), REAL_CENTER, 'roi', 1);
    assert.equal(roi.source, 'roi');
    assert.ok(roi.confidence >= 0.7, `confidence ${roi.confidence}`);
    assert.ok(roi.relStep > 0.02 && roi.relStep < 0.04, `relative step ${roi.relStep}`);
    assertNear(locatePointer(image, null, { ...opts, originPt }), REAL_CENTER, 'full', 1);
});

test('a pointer-free reference (DVT crop of the same spot) still finds it', async () => {
    const core = await fixture('coredevice-pointer-574-1250.png');
    const dvt = await fixture('dvt-nopointer-574-1250.png');
    const d = locatePointer(core.image, REAL_PREDICTED, { ...opts, originPt: core.originPt, reference: dvt.image });
    assertNear(d, REAL_CENTER, 'reference', 1);
});

test('no detection on real pointer-free DVT crops: same spot, round icons, widgets, badges, the Reminders radio buttons', async () => {
    for (const name of [
        'dvt-nopointer-574-1250.png',
        'dvt-reminders-630-1130.png',
        'dvt-meteo-210-660.png',
        'dvt-photos-675-840.png',
        'dvt-camera-960-840.png',
        'dvt-clock-960-1140.png',
        'dvt-settings-675-1770.png',
        'dvt-search-531-2145.png',
    ]) {
        const { image, originPt } = await fixture(name);
        for (const polarity of ['dark', 'any'] as const) {
            const d = locatePointer(image, null, { ...opts, originPt, polarity });
            assert.equal(d, null, `${name} (${polarity}): false pointer at ${d && `${d.x.toFixed(1)}, ${d.y.toFixed(1)}`}`);
        }
    }
});

const BACKGROUNDS: [string, () => GrayImage][] = [
    ['white UI', () => blank(160, 220, 245)],
    ['mid grey', () => blank(160, 220, 150)],
    ['dark UI', () => blank(160, 220, 70)],
    ['gradient', () => gradient(160, 220, 250, 110)],
    ['video, fine grain', () => videoLike(160, 220, 11, 130, 60, 2)],
    ['video, strong grain', () => videoLike(160, 220, 12, 140, 80, 3)],
    ['bright video', () => videoLike(160, 220, 13, 190, 60, 3)],
];

test('synthetic backgrounds: found within 2 pt via the ROI, nothing when the pointer is absent', () => {
    for (const [name, make] of BACKGROUNDS) {
        for (const p of [
            { x: 80, y: 110 },
            { x: 37.3, y: 181.6 },
        ]) {
            const frame = make();
            drawPointer(frame, p.x, p.y);
            quantize(frame);
            const d = assertNear(locatePointer(frame, { x: p.x + 12, y: p.y - 11 }, opts), p, `${name} @ ${p.x},${p.y}`);
            assert.equal(d.source, 'roi');
        }
        assert.equal(locatePointer(quantize(make()), null, opts), null, `${name}: false pointer`);
    }
});

/** A light UI screen with round distractors: opaque avatars/buttons, rings (radio buttons), shadow blobs, text. */
function distractorScene(make: () => GrayImage): GrayImage {
    const img = make();
    fillDisc(img, 40, 40, 9.7, 40); // dark avatar, same size as the pointer
    fillDisc(img, 120, 40, 9.7, 250); // white round button
    fillDisc(img, 80, 110, 24, 90); // big avatar
    ringStroke(img, 40, 180, 9.7, 2, 200); // ring the pointer's size
    ringStroke(img, 120, 180, 6, 2, 230); // radio button
    softBlob(img, 120, 120, 9.7, 8); // shadow blob the pointer's size
    softBlob(img, 40, 120, 6, 6); // text-shadow halo
    textBlock(img, 10, 200, 140, 15, 20, 9);
    return img;
}

test('round UI distractors are never taken for the pointer, and do not hide it', () => {
    for (const [name, make] of [
        ['white', () => blank(160, 220, 240)],
        ['grey', () => blank(160, 220, 160)],
        ['video', () => videoLike(160, 220, 21, 140, 50, 2)],
    ] as const) {
        const empty = quantize(distractorScene(make));
        assert.equal(locatePointer(empty, null, opts), null, `${name}: false pointer (full frame)`);
        assert.equal(locatePointer(empty, { x: 120, y: 120 }, opts), null, `${name}: false pointer (ROI on the blob)`);
        // On top of a distractor, next to text, and in the clear.
        for (const p of [
            { x: 45, y: 46 },
            { x: 116, y: 176 },
            // Half on dense text (on video the text's edges plus grain leave too little of the ring: covered above).
            ...(name === 'video' ? [] : [{ x: 70, y: 198 }]),
            { x: 80, y: 150 },
        ]) {
            const frame = distractorScene(make);
            drawPointer(frame, p.x, p.y);
            quantize(frame);
            assertNear(locatePointer(frame, { x: p.x - 10, y: p.y + 10 }, opts), p, `${name} @ ${p.x},${p.y}`);
        }
    }
});

test('beyond the noise limit (very grainy video, pointer fully on dense text) it misses rather than mislocates', () => {
    const cases: GrayImage[] = [];
    for (const seed of [12, 14, 15, 16]) {
        const f = videoLike(160, 220, seed, 140, 80, 4);
        drawPointer(f, 80, 110);
        cases.push(quantize(f));
    }
    const text = blank(160, 220, 240);
    textBlock(text, 10, 200, 140, 15, 20, 9);
    drawPointer(text, 80, 207);
    cases.push(quantize(text));
    for (const [i, f] of cases.entries()) {
        const truth = i < 4 ? { x: 80, y: 110 } : { x: 80, y: 207 };
        const d = locatePointer(f, { x: truth.x + 10, y: truth.y - 10 }, opts);
        if (d) assertNear(d, truth, `case ${i}`);
    }
});

test('ROI miss falls back to a full-frame search (and can be disabled)', () => {
    const frame = videoLike(200, 300, 31, 150, 50, 2);
    const p = { x: 150, y: 240 };
    drawPointer(frame, p.x, p.y);
    quantize(frame);
    const far = { x: 50, y: 60 };
    const d = assertNear(locatePointer(frame, far, opts), p, 'fallback');
    assert.equal(d.source, 'full');
    assert.equal(locatePointer(frame, far, { ...opts, fullFrameFallback: false }), null);
    // A far jump needs minFarConfidence.
    assert.equal(locatePointer(frame, far, { ...opts, minFarConfidence: 1.01 }), null);
});

test('a full-size 1242 x 2688 frame works with the default 414-pt screen width', () => {
    const frame = blank(414, 896, 0);
    const g = gradient(414, 896, 240, 150);
    frame.data.set(g.data);
    const p = { x: 300.4, y: 700.8 };
    drawPointer(frame, p.x, p.y);
    quantize(frame);
    assert.equal(frame.width, 1242);
    assertNear(locatePointer(frame, { x: 285, y: 712 }), p, 'full-size roi', 1);
    assertNear(locatePointer(frame, null), p, 'full-size full', 1);
});

test('near-black content hides the stock pointer: no detection rather than a wrong one', () => {
    const frame = blank(160, 220, 25);
    drawPointer(frame, 80, 110);
    assert.equal(locatePointer(quantize(frame), null, opts), null);
});

class FakeLink implements PositionLink {
    positionLost = true;
    marks = 0;
    markPositionKnown(): void {
        this.positionLost = false;
        this.marks += 1;
    }
}

test('CursorTracker re-syncs the estimate to the detection and clears link.positionLost', () => {
    const link = new FakeLink();
    const tracker = new CursorTracker({ ...opts, link });
    assert.equal(tracker.lost, true);
    const truth = { x: 93.2, y: 141.7 };
    const frame = videoLike(200, 300, 41, 150, 50, 2);
    drawPointer(frame, truth.x, truth.y);
    quantize(frame);
    // Unknown position: full-frame search, confident hit recovers the link without homing.
    const first = tracker.observeGray(frame);
    assert.equal(first.predicted, null);
    assert.ok(first.resynced && first.recovered);
    assert.equal(link.positionLost, false);
    assert.equal(link.marks, 1);
    assert.ok(dist(tracker.position!, truth) <= 2);
    assert.equal(tracker.lost, false);

    // A later frame with the pointer gone (auto-hidden) keeps the estimate.
    const est = tracker.position!;
    const none = tracker.observeGray(quantize(videoLike(200, 300, 42, 150, 50, 2)));
    assert.equal(none.detection, null);
    assert.equal(none.resynced, false);
    assert.deepEqual(tracker.position, est);
    assert.equal(tracker.stats.frames, 2);
    assert.equal(tracker.stats.found, 1);
});

test('an injected synthetic offset in dead reckoning is corrected by the next frame', () => {
    const truth = { x: 120.6, y: 88.3 };
    const tracker = new CursorTracker({ ...opts, position: { x: 0, y: 0 } });
    // The planner believes the pointer is ~17 pt off (the drift measured on hardware: +11 pt x, -11 pt y and more).
    tracker.predict({ x: truth.x - 11, y: truth.y + 13 });
    const frame = blank(200, 300, 235);
    textBlock(frame, 20, 120, 160, 20, 30, 5);
    drawPointer(frame, truth.x, truth.y);
    quantize(frame);
    const obs = tracker.observeGray(frame);
    assert.ok(obs.resynced);
    assert.ok(obs.errorPt! > 15 && obs.errorPt! < 20, `error ${obs.errorPt}`);
    assert.ok(dist(tracker.position!, truth) <= 2);
    assert.ok(tracker.stats.maxErrorPt > 15);
});

test('a low-confidence hit does not clear a lost position', () => {
    const link = new FakeLink();
    const tracker = new CursorTracker({ ...opts, link, recoverConfidence: 1.01, position: { x: 50, y: 50 } });
    const frame = blank(200, 300, 200);
    drawPointer(frame, 60, 70);
    const obs = tracker.observeGray(quantize(frame));
    assert.ok(obs.detection);
    assert.equal(obs.resynced, false);
    assert.equal(link.positionLost, true);
});

async function png(img: GrayImage): Promise<Buffer> {
    const bytes = Uint8Array.from(img.data, (v) => Math.round(v));
    return sharp(bytes, { raw: { width: img.width, height: img.height, channels: 1 } }).png().toBuffer();
}

test('verifyBeforePress: correction toward the target from a fresh frame, with a corrective plan', async () => {
    const truth = { x: 140.2, y: 96.4 };
    const target = { x: 143, y: 100 };
    const frame = cloneImage(blank(200, 300, 230));
    drawPointer(frame, truth.x, truth.y);
    const tracker = new CursorTracker({ ...opts, position: target }); // dead reckoning says "on target"
    const c = await tracker.verifyBeforePress(await png(quantize(frame)), target, { calibration: DEFAULT_BLE_CALIBRATION });
    assert.ok(c.verified);
    assert.ok(c.needed, `error ${c.errorPt}`);
    assert.ok(Math.abs(c.dx - (target.x - truth.x)) <= 1 && Math.abs(c.dy - (target.y - truth.y)) <= 1);
    assert.ok(c.plan && c.plan.reports.length > 0);
    assert.ok(dist(c.plan.end, target) <= 0.5);

    const ok = tracker.correctionTo({ x: c.from.x + 1, y: c.from.y - 1 }, { calibration: DEFAULT_BLE_CALIBRATION });
    assert.equal(ok.needed, false);
    assert.equal(ok.plan, undefined);
    assert.throws(() => new CursorTracker().correctionTo(target), /unknown/);
});

function rgbScene(): RgbImage {
    const w = 200 * PX_PER_PT;
    const h = 300 * PX_PER_PT;
    const img: RgbImage = { width: w, height: h, data: new Uint8Array(w * h * 3) };
    for (let i = 0; i < w * h; i += 1) {
        const v = 120 + 60 * Math.sin((i % w) * 0.01);
        img.data[i * 3] = v;
        img.data[i * 3 + 1] = v * 0.9;
        img.data[i * 3 + 2] = Math.min(255, v * 1.1);
    }
    return img;
}

function paintRing(img: RgbImage, cx: number, cy: number, ro: number, ri: number, c: readonly number[]): void {
    for (let y = Math.floor((cy - ro) * 3) - 1; y < (cy + ro) * 3 + 1; y += 1) {
        for (let x = Math.floor((cx - ro) * 3) - 1; x < (cx + ro) * 3 + 1; x += 1) {
            const d = Math.hypot(x + 0.5 - cx * 3, y + 0.5 - cy * 3);
            if (x >= 0 && y >= 0 && x < img.width && y < img.height && d <= ro * 3 && d >= ri * 3) img.data.set(c, (y * img.width + x) * 3);
        }
    }
}

test('coloured-border pointer style: ring detector finds it and ignores filled badges of the same colour', () => {
    const red = [255, 59, 48] as const;
    const border = { color: red, widthPt: 2 };
    const img = rgbScene();
    paintRing(img, 160, 250, 8, 0, red); // notification badge (filled)
    assert.equal(locateBorderPointer(img, null, { ...opts, border }), null);
    const p = { x: 70, y: 120 };
    paintRing(img, p.x, p.y, 9.7, 7.7, red);
    const d = assertNear(locateBorderPointer(img, { x: 80, y: 110 }, { ...opts, border }), p, 'border', 1);
    assert.equal(d.source, 'border');

    const tracker = new CursorTracker({ ...opts, border, position: { x: 80, y: 110 } });
    const gray = blank(200, 300, 128);
    const obs = tracker.observeGray(gray, { rgb: img });
    assert.equal(obs.detection?.source, 'border');
    assert.ok(dist(tracker.position!, p) <= 1);
});

test('coloured-border pointer over a red icon: its darkened interior is not taken for a filled badge', () => {
    // 11 Pro Max over the red "Jeux" icon: ring (175, 34, 12), interior = the icon darkened by the pointer (144, 58, 56).
    const ring = [175, 34, 12] as const;
    const border = { color: ring, widthPt: 7.7 };
    const img = rgbScene();
    const p = { x: 100, y: 150 };
    paintRing(img, p.x - 20, p.y - 10, 30, 0, [234, 65, 58]); // the icon, partly under the pointer
    paintRing(img, p.x, p.y, 29, 0, [144, 58, 56]);
    paintRing(img, p.x, p.y, 36.7, 29, ring);
    const d = assertNear(locateBorderPointer(img, null, { ...opts, radiusPt: 36.7, border }), p, 'border over red', 1);
    assert.equal(d.source, 'border');
});

test('coloured-border pointer: sub-pixel center, also when the ring is cut by the screen edge', () => {
    const ring = [175, 34, 12] as const;
    const border = { color: ring, widthPt: 7.7 };
    for (const p of [{ x: 100.3, y: 150.3 }, { x: 120.5, y: 200.7 }, { x: 30, y: 150 }]) {
        const img = rgbScene();
        paintRing(img, p.x, p.y, 36.7, 29, ring);
        assertNear(locateBorderPointer(img, null, { ...opts, radiusPt: 36.7, border }), p, `ring at (${p.x}, ${p.y})`, 0.1);
    }
});

test('CoreDevice capture without the Developer Disk Image explains how to mount it', () => {
    const e = explainCaptureError(new Error('helper exited: device does not offer com.apple.coredevice.screencaptureservice'), {
        udid: 'UDID1',
        service: 'coredevice',
    });
    assert.match(e.message, /pymobiledevice3 mounter auto-mount --udid UDID1/);
    const other = new Error('boom');
    assert.equal(explainCaptureError(other, { udid: 'UDID1', service: 'dvt' }), other);
});
