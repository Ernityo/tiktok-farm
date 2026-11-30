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

test('gainCorrections: planGain from planner moves (minus the rest-bonus change), restBonusPt from single bursts', async () => {
    const { gainCorrections } = await import('../src/devices/ble/gain-probe-analysis.js');
    const moves = Array.from({ length: 6 }, () => ({ planned: { x: 0, y: 450 }, ratio: (0.946 * 450 + 4.3) / 450 }));
    const rest = [{ k: 1, bonusPt: 4.3 }, { k: 1, bonusPt: 4.29 }, { k: 2, bonusPt: 3.9 }];
    const c = gainCorrections({ planGain: 1, restBonusPt: 0 }, moves, rest);
    assert.ok(Math.abs(c.restBonusPt! - 4.295) < 1e-9);
    assert.ok(Math.abs(c.planGain! - (0.946 + (4.3 - 4.295) / 450)) < 1e-6, `planGain ${c.planGain}`);
    // A second run with the new values already in: planGain is refined multiplicatively.
    const again = gainCorrections({ planGain: 0.95, restBonusPt: 4.3 }, moves.map((m) => ({ ...m, ratio: 0.99 })), [{ k: 1, bonusPt: 4.3 }, { k: 1, bonusPt: 4.3 }]);
    assert.ok(Math.abs(again.planGain! - 0.95 * 0.99) < 1e-9);
    // Too few samples: nothing proposed.
    assert.deepEqual(gainCorrections({}, moves.slice(0, 3), rest.slice(0, 1)), { moveSamples: 3, restSamples: 1 });
});
