import assert from 'node:assert/strict';
import test from 'node:test';

import { seededRandom } from '../src/bench/feed-order.js';
import { buildCalibration, diagonalSizes, fitAxis, fitGainModel, perReport, type AxisSample, type DiagonalSample } from '../src/devices/ble/calibration-fit.js';
import { pointerStyleFromArgs } from '../src/devices/ble/cli-args.js';
import { reportDisplacement, resolveCalibration, type BleGainModel } from '../src/devices/ble/pointer-planner.js';

const SIZES = [4, 5, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30];
const DIRECTIONS = [[1, 'x'], [-1, 'x'], [1, 'y'], [-1, 'y']] as const;

/**
 * A phone like the 11 Pro Max on 2026-11-30: erratic under 8 units (the measured 4/5/6-unit values, per
 * direction), slope `slope` and offset `offset` from 8 to `linearTo`, accelerating above it.
 */
function axisSweeps(slope: number, offset: number, linearTo: number, noisePt: number, seed = 1): AxisSample[] {
    const random = seededRandom(seed);
    const erratic: Record<number, number[]> = { 4: [1.9, 1.85, 1.93, 1.48], 5: [1.98, 1.35, 2.52, 1.95], 6: [3.19, 1.71, 2.31, 0.88] };
    const samples: AxisSample[] = [];
    for (const s of SIZES) {
        const count = Math.max(3, Math.round(110 / (s - 2)));
        DIRECTIONS.forEach(([sign, axis], i) => {
            const per = erratic[s]?.[i] ?? (s <= linearTo ? slope * s - offset : slope * s - offset + 0.4 * (s - linearTo) ** 1.5);
            samples.push({ s: sign * s, axis, count, movedPt: per * count + (random() - 0.5) * 2 * noisePt });
        });
    }
    return samples;
}

function diagonalSweeps(slope: number, offset: number, model: BleGainModel, noisePt: number, seed = 2): DiagonalSample[] {
    const random = seededRandom(seed);
    const cal = { offsetPt: offset, gainPerUnit: slope, maxStep: 24, minStep: 8, homeX: 0, homeY: 0, gainModel: model };
    return diagonalSizes({ minStep: 8, maxStep: 24 }).flatMap((s) => [[s, s], [-s, -s], [s, -s], [-s, s]].map(([dx, dy]) => {
        const count = 6;
        const d = reportDisplacement(cal, dx!, dy!);
        return { dx: dx!, dy: dy!, count, moved: { x: d.x * count + (random() - 0.5) * noisePt, y: d.y * count + (random() - 0.5) * noisePt } };
    }));
}

test('fitAxis on 11 Pro Max-like sweeps: erratic small sizes skipped, minStep 8, slope + offset, maxStep at the linear top', () => {
    const fit = fitAxis(axisSweeps(1.09, 2.8, 24, 0.4));
    assert.equal(fit.minStep, 8);
    assert.ok(Math.abs(fit.slope - 1.09) < 0.005, `slope ${fit.slope}`);
    assert.ok(Math.abs(fit.offsetPt - 2.8) < 0.06, `offset ${fit.offsetPt}`);
    assert.equal(fit.linearMax, 24);
    assert.equal(fit.maxStep, 24);
    assert.ok(fit.rmsPt < 0.05);
    assert.deepEqual(fit.table.filter((row) => !row.reliable).map((row) => row.s), [4, 5, 6, 26, 28, 30]);
    assert.deepEqual(fit.table.filter((row) => row.linear).map((row) => row.s), [8, 10, 12, 14, 16, 18, 20, 22, 24]);
    assert.ok(fit.table.find((row) => row.s === 6)!.spreadPt > 2, 'the per-direction spread is reported');
});

test('fitAxis: a phone reliable from 4 units, a cap at 24, and failure only when 8..20 is not linear', () => {
    const clean = SIZES.flatMap((s) => DIRECTIONS.map(([sign, axis]) => ({ s: sign * s, axis, count: 10, movedPt: (1.02 * s - 2.1) * 10 })));
    const fit = fitAxis(clean);
    assert.equal(fit.minStep, 4, 'every measured size sits on the line, so the smallest one');
    assert.equal(fit.linearMax, 30);
    assert.equal(fit.maxStep, 24, 'capped');
    // Pointer acceleration on: every size moves more per unit than the last.
    const accelerated = SIZES.map((s) => ({ s, count: 4, movedPt: 4 * s * s * 0.08 }));
    assert.throws(() => fitAxis(accelerated), /no linear range/);
    // One direction disagrees inside the core.
    const lopsided = clean.map((sample) => (Math.abs(sample.s) === 12 && sample.axis === 'y' && sample.s < 0 ? { ...sample, movedPt: sample.movedPt + 8 } : sample));
    assert.throws(() => fitAxis(lopsided), /12u \(spread 0.80/);
    assert.throws(() => fitAxis([{ s: 8, count: 3, movedPt: 18 }]), /at least 3/);
    assert.deepEqual(perReport([{ s: 8, count: 2, movedPt: 12 }, { s: -8, count: 2, movedPt: -12.4 }]), [{ s: 8, perReportPt: 6.1, directions: { '+x': 6, '-x': 6.2 } }]);
});

test('fitGainModel keeps whichever diagonal model the measurements follow; diagonals have components >= minStep', () => {
    assert.deepEqual(diagonalSizes({ minStep: 8, maxStep: 24 }), [8, 10, 12, 14, 16]);
    assert.deepEqual(diagonalSizes({ minStep: 8, maxStep: 22 }), [8, 10, 12, 14]);
    for (const model of ['vector', 'axis'] as const) {
        const gain = fitGainModel({ offsetPt: 2.8, slope: 1.09 }, diagonalSweeps(1.09, 2.8, model, 0.3), { minStep: 8, maxStep: 24 });
        assert.equal(gain.gainModel, model);
        assert.ok(gain.rmsPt[model] < 0.05);
    }
    assert.throws(() => fitGainModel({ offsetPt: 2.8 }, [], { minStep: 8, maxStep: 22 }), /diagonal/);
});

test('buildCalibration produces a calibration the planner accepts', () => {
    const axis = fitAxis(axisSweeps(1.09, 2.8, 24, 0.4));
    const gain = fitGainModel(axis, diagonalSweeps(1.09, 2.8, 'vector', 0.3), axis);
    const cal = buildCalibration(axis, gain, { x: 38.8512, y: -0.3471 });
    assert.ok(Math.abs(cal.offsetPt - 2.8) <= 0.06 && Math.abs(cal.gainPerUnit - 1.09) <= 0.005);
    assert.deepEqual({ ...cal, offsetPt: 0, gainPerUnit: 0 }, { offsetPt: 0, gainPerUnit: 0, maxStep: 24, minStep: 8, homeX: 38.85, homeY: -0.35, gainModel: 'vector' });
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
