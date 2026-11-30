import assert from 'node:assert/strict';
import test from 'node:test';

import { compareMove, compareReports, fitStartLoss, summarize } from '../src/devices/ble/gain-probe-analysis.js';
import { DEFAULT_BLE_CALIBRATION, reportDisplacement } from '../src/devices/ble/pointer-planner.js';

const CAL = DEFAULT_BLE_CALIBRATION;

test('compareReports: ratio along the predicted direction and the sideways error', () => {
    const d = reportDisplacement(CAL, 0, 16);
    const exact = compareReports(CAL, 0, 16, 10, { x: 0, y: d.y * 10 });
    assert.ok(Math.abs(exact.ratio - 1) < 1e-9 && exact.perpendicularPt < 1e-9);
    const short = compareReports(CAL, 0, 16, 10, { x: 5, y: d.y * 10 * 0.9 });
    assert.ok(Math.abs(short.ratio - 0.9) < 1e-9);
    assert.ok(Math.abs(short.perpendicularPt - 0.5) < 1e-9);
    const diagonal = reportDisplacement(CAL, -8, 22);
    assert.ok(Math.abs(compareReports(CAL, -8, 22, 4, { x: diagonal.x * 4 * 1.1, y: diagonal.y * 4 * 1.1 }).ratio - 1.1) < 1e-9);
});

test('compareMove reports the undershoot of a planned move', () => {
    const c = compareMove({ x: 0, y: 450 }, { x: 3, y: 405 });
    assert.ok(Math.abs(c.ratio - 0.9) < 1e-9);
    assert.ok(Math.abs(c.shortfallPt - 45) < 1e-9);
    assert.ok(Math.abs(c.perpendicularPt - 3) < 1e-9);
});

test('fitStartLoss separates the per-report gain from a fixed loss after rest', () => {
    const samples = [1, 2, 4, 8, 1, 2, 4, 8].map((k) => ({ k, alongPt: 10.3 * k - 6 }));
    const fit = fitStartLoss(samples);
    assert.ok(Math.abs(fit.perReportPt - 10.3) < 1e-9 && Math.abs(fit.lossPt - 6) < 1e-9);
    assert.throws(() => fitStartLoss([{ k: 2, alongPt: 1 }, { k: 2, alongPt: 2 }]), /2 lengths/);
    assert.deepEqual(summarize([1, 0.9, Number.NaN, 1.1]), { mean: 1, min: 0.9, max: 1.1, n: 3 });
    assert.equal(summarize([]).n, 0);
});
