import assert from 'node:assert/strict';
import test from 'node:test';

import { seededRandom } from '../src/bench/feed-order.js';
import { buildCalibration, fitAxis, fitGainModel, perReport, type AxisSample, type DiagonalSample } from '../src/devices/ble/calibration-fit.js';
import { pointerStyleFromArgs } from '../src/devices/ble/cli-args.js';
import { reportDisplacement, resolveCalibration, type BleGainModel } from '../src/devices/ble/pointer-planner.js';

const SIZES = [4, 5, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30];

/** A phone that moves s - offset per report up to `linearTo`, then falls behind (the 11 Pro Max: (24,24) moved 29 not 31.9). */
function axisSweeps(offset: number, linearTo: number, noisePt: number, seed = 1): AxisSample[] {
    const random = seededRandom(seed);
    const samples: AxisSample[] = [];
    for (const s of SIZES) {
        const count = Math.max(3, Math.round(110 / (s - 2)));
        const per = s <= linearTo ? s - offset : s - offset - 0.6 * (s - linearTo);
        for (const sign of [1, -1, 1, -1]) samples.push({ s: sign * s, count, movedPt: per * count + (random() - 0.5) * 2 * noisePt });
    }
    return samples;
}

function diagonalSweeps(offset: number, model: BleGainModel, noisePt: number, seed = 2): DiagonalSample[] {
    const random = seededRandom(seed);
    const cal = { offsetPt: offset, maxStep: 22, homeX: 0, homeY: 0, gainModel: model };
    return [4, 6, 8, 11, 14].flatMap((s) => [[s, s], [-s, -s], [s, -s], [-s, s]].map(([dx, dy]) => {
        const count = 6;
        const d = reportDisplacement(cal, dx!, dy!);
        return { dx: dx!, dy: dy!, count, moved: { x: d.x * count + (random() - 0.5) * noisePt, y: d.y * count + (random() - 0.5) * noisePt } };
    }));
}

test('fitAxis recovers the 11 Pro Max model: offset 2.07, linear to 24, maxStep 22, minStep 4', () => {
    const fit = fitAxis(axisSweeps(2.07, 24, 0.4));
    assert.ok(Math.abs(fit.offsetPt - 2.07) < 0.03, `offset ${fit.offsetPt}`);
    assert.equal(fit.linearMax, 24);
    assert.equal(fit.maxStep, 22);
    assert.equal(fit.minStep, 4);
    assert.ok(Math.abs(fit.slope - 1) < 0.01);
    assert.ok(fit.rmsPt < 0.05);
    assert.deepEqual(fit.table.filter((row) => !row.linear).map((row) => row.s), [26, 28, 30]);
});

test('fitAxis follows a different phone and refuses data with no linear range', () => {
    const fit = fitAxis(axisSweeps(1.5, 18, 0.2, 9));
    assert.ok(Math.abs(fit.offsetPt - 1.5) < 0.03);
    assert.equal(fit.linearMax, 18);
    assert.equal(fit.maxStep, 16);
    // Pointer acceleration on: every size moves more per unit than the last.
    const accelerated = SIZES.map((s) => ({ s, count: 4, movedPt: 4 * s * s * 0.08 }));
    assert.throws(() => fitAxis(accelerated), /no linear range/);
    assert.throws(() => fitAxis([{ s: 4, count: 3, movedPt: 6 }]), /at least 3/);
    assert.deepEqual(perReport([{ s: 4, count: 2, movedPt: 4 }, { s: -4, count: 2, movedPt: -4.4 }]), [{ s: 4, perReportPt: 2.1 }]);
});

test('fitGainModel keeps whichever diagonal model the measurements follow', () => {
    for (const model of ['vector', 'axis'] as const) {
        const gain = fitGainModel(2.07, diagonalSweeps(2.07, model, 0.3), { minStep: 4, maxStep: 22 });
        assert.equal(gain.gainModel, model);
        assert.ok(gain.rmsPt[model] < 0.05);
    }
    assert.throws(() => fitGainModel(2.07, [], { minStep: 4, maxStep: 22 }), /diagonal/);
});

test('buildCalibration produces a calibration the planner accepts', () => {
    const axis = fitAxis(axisSweeps(2.07, 24, 0.4));
    const gain = fitGainModel(axis.offsetPt, diagonalSweeps(2.07, 'vector', 0.3), axis);
    const cal = buildCalibration(axis, gain, { x: 38.8512, y: -0.3471 });
    assert.ok(Math.abs(cal.offsetPt - 2.07) <= 0.03);
    assert.deepEqual({ ...cal, offsetPt: 2.07 }, { offsetPt: 2.07, maxStep: 22, minStep: 4, homeX: 38.85, homeY: -0.35, gainModel: 'vector' });
    resolveCalibration(cal);
});

test('pointer style flags', () => {
    assert.equal(pointerStyleFromArgs([]), undefined);
    assert.deepEqual(pointerStyleFromArgs(['--radius', '36.7', '--border', '175,34,14', '--border-width', '7.7']), {
        radiusPt: 36.7, border: { color: [175, 34, 14], widthPt: 7.7 },
    });
    assert.deepEqual(pointerStyleFromArgs(['--radius', '9.7']), { radiusPt: 9.7 });
    assert.throws(() => pointerStyleFromArgs(['--border', '1,2,3']), /needs --radius/);
    assert.throws(() => pointerStyleFromArgs(['--radius', '10', '--border', '1,2']), /r,g,b/);
});

test('ble:tap-check targets: 24 distinct points, 6 per quadrant, consecutive ones in different quadrants', async () => {
    const { defaultTapTargets, parseTargets } = await import('../src/devices/ble/cli-args.js');
    const targets = defaultTapTargets(414, 896);
    assert.equal(targets.length, 24);
    assert.equal(new Set(targets.map((p) => `${p.x},${p.y}`)).size, 24);
    const quadrant = (p: { x: number; y: number }) => `${p.x < 207 ? 'L' : 'R'}${p.y < 448 ? 'T' : 'B'}`;
    for (const q of ['LT', 'RT', 'LB', 'RB']) assert.equal(targets.filter((p) => quadrant(p) === q).length, 6);
    for (let i = 1; i < targets.length; i += 1) assert.notEqual(quadrant(targets[i]!), quadrant(targets[i - 1]!));
    assert.ok(targets.every((p) => p.x >= 40 && p.x <= 374 && p.y >= 100 && p.y <= 800), 'away from the edges');
    assert.deepEqual(parseTargets('10,20;30.5,40'), [{ x: 10, y: 20 }, { x: 30.5, y: 40 }]);
    assert.throws(() => parseTargets('10;x,1'), /--targets/);
});
