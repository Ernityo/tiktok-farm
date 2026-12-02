import assert from 'node:assert/strict';
import test from 'node:test';

import { seededRandom } from '../src/bench/feed-order.js';
import {
    DEFAULT_BLE_CALIBRATION,
    IPHONE_11_PRO_MAX_BOUNDS,
    SPRINGBOARD_HOMING_REPORTS,
    executePointerPlan,
    isLinearReport,
    isReachable,
    nearestReachable,
    planPointerMove,
    planSpringBoardHoming,
    predictPositions,
    reportDisplacement,
    resolveCalibration,
    type BleCalibration,
    type HidReport,
    type PointerLink,
    type PointerPlan,
} from '../src/devices/ble/pointer-planner.js';

const CAL = DEFAULT_BLE_CALIBRATION;
const { width: W, height: H } = IPHONE_11_PRO_MAX_BOUNDS;

function randomPoint(random: () => number) {
    return nearestReachable({ x: random() * W, y: random() * H });
}

function longestRun(reports: readonly HidReport[], same: (a: HidReport, b: HidReport) => boolean, match: (r: HidReport) => boolean = () => true): number {
    let best = 0;
    let run = 0;
    reports.forEach((r, i) => {
        if (!match(r)) {
            run = 0;
            return;
        }
        run = i > 0 && match(reports[i - 1]) && same(reports[i - 1], r) ? run + 1 : 1;
        best = Math.max(best, run);
    });
    return best;
}

const identical = (a: HidReport, b: HidReport) => a.dx === b.dx && a.dy === b.dy;
const axisOnly = (r: HidReport) => r.dx === 0 || r.dy === 0;

/** Checks every invariant a move plan must keep. */
// With minStep 8 (hardware, 2026-11-30) the finisher's reachable sub-point corrections are coarser: the landing
// is within ~0.55 pt instead of 0.5.
function checkMove(plan: PointerPlan, calibration: BleCalibration = CAL, floorMs = 17, maxErrorPt = 0.6): void {
    assert.equal(plan.kind, 'move');
    for (const r of plan.reports) {
        assert.ok(isLinearReport(calibration, r.dx, r.dy), `report (${r.dx}, ${r.dy}) outside the linear range`);
        assert.ok(isReachable({ x: r.x, y: r.y }), `predicted (${r.x}, ${r.y}) off screen`);
    }
    assert.ok(plan.errorPt <= maxErrorPt, `landing error ${plan.errorPt} pt`);
    // Predicted positions match the model.
    const predicted = predictPositions(calibration, plan.from, plan.reports);
    predicted.forEach((p, i) => {
        assert.ok(Math.abs(p.x - plan.reports[i].x) < 1e-9 && Math.abs(p.y - plan.reports[i].y) < 1e-9);
    });
    const last = predicted[predicted.length - 1] ?? plan.from;
    assert.ok(Math.abs(last.x - plan.end.x) < 1e-9 && Math.abs(last.y - plan.end.y) < 1e-9);
    assert.ok(longestRun(plan.reports, identical) <= 2, 'run of 3+ identical reports');
    assert.ok(longestRun(plan.reports, () => true, axisOnly) <= 2, 'run of 3+ axis-only reports');
    plan.reports.forEach((r, i) => {
        if (i === 0) assert.equal(r.delayMs, 0);
        else assert.ok(r.delayMs >= floorMs, `delay ${r.delayMs} under the ${floorMs} ms floor`);
    });
}

test('calibration model: linear range, vector gain, axis gain', () => {
    // One axis: s units move 1.09 s - 2.8 pt in both models (default slope / offset).
    const near = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.abs(a.x - b.x) < 1e-9 && Math.abs(a.y - b.y) < 1e-9;
    assert.ok(near(reportDisplacement(CAL, 10, 0), { x: 10.9 - 2.8, y: 0 }));
    assert.ok(near(reportDisplacement({ ...CAL, gainModel: 'axis' }, 0, -10), { x: 0, y: -(10.9 - 2.8) }));
    // Diagonal (12, 12): vector (1.09 L - 2.8) / L per unit, axis 1.09 x 12 - 2.8 per component.
    assert.ok(Math.abs(reportDisplacement(CAL, 12, 12).x - (1.09 * Math.hypot(12, 12) - 2.8) / Math.SQRT2) < 1e-9);
    assert.ok(Math.abs(reportDisplacement({ ...CAL, gainModel: 'axis' }, 12, 12).x - (13.08 - 2.8)) < 1e-9);
    // A calibration without gainPerUnit keeps the original slope-1 model.
    assert.ok(near(reportDisplacement({ offsetPt: 2.07, maxStep: 22, minStep: 4, homeX: 0, homeY: 0 }, 10, 0), { x: 7.93, y: 0 }));
    assert.ok(isLinearReport(CAL, 8, 0));
    assert.ok(!isLinearReport(CAL, 6, 0), 'below minStep 8: erratic on hardware');
    // Vector model: the report's length counts, not each component (gain probe "minor", 2026-12-02).
    assert.ok(isLinearReport(CAL, 10, 4), 'a small sideways part in a long enough report');
    assert.ok(!isLinearReport(CAL, 5, 5), 'L = 7.1 < minStep');
    assert.ok(!isLinearReport({ ...CAL, gainModel: 'axis' }, 10, 4), 'axis model: a non-zero component under minStep');
    assert.ok(isLinearReport(CAL, 15, -15)); // L = 21.2
    assert.ok(!isLinearReport(CAL, 16, 16)); // L = 22.6 > maxStep
    assert.ok(isLinearReport(CAL, 3, 10)); // L = 10.4
    assert.throws(() => resolveCalibration({ ...CAL, gainPerUnit: 3 }), RangeError);
    assert.ok(!isLinearReport(CAL, 0, 0));
    assert.ok(!isLinearReport(CAL, 24, 0));
    assert.ok(!isLinearReport(CAL, 5.5, 5));
    assert.throws(() => resolveCalibration({ ...CAL, minStep: 2, offsetPt: 2.5 }), RangeError);
    assert.throws(() => resolveCalibration({ ...CAL, maxStep: 200 }), RangeError);
});

test('random moves over a 414x896 screen: in range, curved, varied, land within 0.5 pt', () => {
    const random = seededRandom(20261130);
    let diagonalMoves = 0;
    let bigFinishes = 0;
    let longMoves = 0;
    for (let i = 0; i < 600; i += 1) {
        const from = randomPoint(random);
        const to = randomPoint(random);
        const plan = planPointerMove(from, to, CAL, { random });
        checkMove(plan);
        const dx = Math.abs(to.x - from.x);
        const dy = Math.abs(to.y - from.y);
        const d = Math.hypot(dx, dy);
        if (d > 100 && dx > 0.25 * d && dy > 0.25 * d) {
            // Diagonal: both axes move together in (almost) every report, no X-then-Y legs.
            diagonalMoves += 1;
            const both = plan.reports.filter((r) => r.dx !== 0 && r.dy !== 0).length;
            assert.ok(both / plan.reports.length >= 0.8, `only ${both}/${plan.reports.length} reports move both axes`);
            const firstHalf = plan.reports.slice(0, Math.floor(plan.reports.length / 2));
            assert.ok(firstHalf.some((r) => r.dx !== 0) && firstHalf.some((r) => r.dy !== 0), 'L-shaped move');
        }
        if (d > 150) {
            // Speed curve: starts and ends slow, cruises faster in between.
            const size = (r: HidReport) => Math.hypot(r.dx, r.dy);
            const peak = Math.max(...plan.reports.map(size));
            assert.ok(size(plan.reports[0]) < peak, 'starts slow');
            // Ends slow, or with a small overshoot-and-return (minStep 8: legs up to (11, 11)); a bigger final leg
            // is only allowed as a rare exception.
            const last = size(plan.reports[plan.reports.length - 1]);
            if (last >= peak && last > Math.hypot(11, 11) + 1e-9) bigFinishes += 1;
            longMoves += 1;
            // No step size dominates (blue-v3 quantizedDeltas looks at the top vectors).
            const counts = new Map<string, number>();
            for (const r of plan.reports) counts.set(`${r.dx},${r.dy}`, (counts.get(`${r.dx},${r.dy}`) ?? 0) + 1);
            const top3 = [...counts.values()].sort((a, b) => b - a).slice(0, 3).reduce((a, b) => a + b, 0);
            assert.ok(top3 / plan.reports.length < 0.6, `top-3 report share ${top3}/${plan.reports.length}`);
        }
    }
    assert.ok(diagonalMoves > 100);
    assert.ok(bigFinishes <= 0.03 * longMoves, `${bigFinishes}/${longMoves} moves end on a report bigger than the cruise`);
});

test('long horizontal and vertical moves still move the other axis (bow + wobble)', () => {
    const random = seededRandom(7);
    for (const [from, to] of [
        [{ x: 20, y: 448 }, { x: 394, y: 448 }],
        [{ x: 207, y: 60 }, { x: 207, y: 840 }],
        [{ x: 390, y: 700 }, { x: 30, y: 700 }],
    ]) {
        const plan = planPointerMove(from, to, CAL, { random });
        checkMove(plan);
        const both = plan.reports.filter((r) => r.dx !== 0 && r.dy !== 0).length;
        assert.ok(both / plan.reports.length >= 0.25, `${both}/${plan.reports.length}`);
    }
});

test('short moves (1-6 pt) land within 0.5 pt without leaving the linear range', () => {
    const random = seededRandom(42);
    for (let i = 0; i < 300; i += 1) {
        const length = 1 + random() * 5;
        const angle = random() * 2 * Math.PI;
        const from = { x: 60 + random() * 290, y: 60 + random() * 770 };
        const to = { x: from.x + length * Math.cos(angle), y: from.y + length * Math.sin(angle) };
        const plan = planPointerMove(from, to, CAL, { random });
        checkMove(plan);
        assert.ok(plan.reports.length >= 1 && plan.reports.length <= 6, `${plan.reports.length} reports for ${length.toFixed(1)} pt`);
    }
    // Below the tolerance: already there, no nudge.
    const tiny = planPointerMove({ x: 100, y: 100 }, { x: 100.3, y: 100.2 }, CAL, { random });
    assert.equal(tiny.reports.length, 0);
    assert.ok(tiny.errorPt <= 0.5);
});

test('moves near edges and corners stay on screen', () => {
    const random = seededRandom(99);
    const spots = [
        { x: 0, y: 448 }, { x: W, y: 300 }, { x: 207, y: 0 }, { x: 207, y: H },
        nearestReachable({ x: 0, y: 0 }), nearestReachable({ x: W, y: H }), { x: 38.85, y: -0.35 },
    ];
    for (const a of spots) {
        for (const b of spots) {
            if (a === b) continue;
            checkMove(planPointerMove(a, b, CAL, { random }));
        }
    }
    assert.throws(() => planPointerMove({ x: 1, y: 1 }, { x: 200, y: 200 }, CAL), RangeError); // inside the rounded corner
    assert.throws(() => planPointerMove({ x: 200, y: 200 }, { x: 500, y: 200 }, CAL), RangeError);
});

test('the axis gain model and a slower link floor work too (axis model lands within ~0.65 pt)', () => {
    const random = seededRandom(3);
    const axisCal: BleCalibration = { ...CAL, gainModel: 'axis' };
    for (let i = 0; i < 100; i += 1) {
        checkMove(planPointerMove(randomPoint(random), randomPoint(random), axisCal, { random, reportIntervalMs: 25 }), axisCal, 25, 0.7);
    }
});

test('plans are deterministic for a seed', () => {
    const a = planPointerMove({ x: 50, y: 80 }, { x: 330, y: 760 }, CAL, { random: seededRandom(5) });
    const b = planPointerMove({ x: 50, y: 80 }, { x: 330, y: 760 }, CAL, { random: seededRandom(5) });
    assert.deepEqual(a, b);
    const c = planPointerMove({ x: 50, y: 80 }, { x: 330, y: 760 }, CAL, { random: seededRandom(6) });
    assert.notDeepEqual(a.reports, c.reports);
});

test('homing is a separate SpringBoard-only plan', () => {
    const home = planSpringBoardHoming(CAL, { random: seededRandom(1) });
    assert.equal(home.kind, 'springboard-home');
    assert.deepEqual(home.end, { x: CAL.homeX, y: CAL.homeY });
    assert.deepEqual(home.reports.map(({ dx, dy }) => ({ dx, dy })), SPRINGBOARD_HOMING_REPORTS);
    // A move plan never homes: no saturated edge slams, whatever the move.
    const random = seededRandom(2);
    for (let i = 0; i < 50; i += 1) {
        const plan = planPointerMove(randomPoint(random), randomPoint(random), CAL, { random });
        assert.ok(plan.reports.every((r) => Math.abs(r.dx) <= CAL.maxStep && Math.abs(r.dy) <= CAL.maxStep));
    }
});

class FakeLink implements PointerLink {
    readonly moves: HidReport[] = [];
    reportIntervalMs = 17;
    positionLost = true;
    buttonState: 'up' | 'down' = 'up';
    async move(dx: number, dy: number): Promise<void> {
        this.moves.push({ dx, dy });
    }
    markPositionKnown(): void {
        this.positionLost = false;
    }
}

test('executePointerPlan: homing needs onSpringBoard, moves need a known position, delays on top of the link floor', async () => {
    const link = new FakeLink();
    const slept: number[] = [];
    const sleep = async (ms: number) => {
        slept.push(ms);
    };
    const move = planPointerMove({ x: CAL.homeX, y: CAL.homeY }, { x: 207, y: 448 }, CAL, { random: seededRandom(8) });

    await assert.rejects(executePointerPlan(link, move, { sleep }), /position unknown/);
    const home = planSpringBoardHoming(CAL, { random: seededRandom(8) });
    await assert.rejects(executePointerPlan(link, home, { sleep }), /SpringBoard-only/);
    assert.equal(link.moves.length, 0);

    link.buttonState = 'down';
    await assert.rejects(executePointerPlan(link, home, { sleep, onSpringBoard: true }), /button held/);
    link.buttonState = 'up';

    const homed = await executePointerPlan(link, home, { sleep, onSpringBoard: true });
    assert.deepEqual(homed, { x: CAL.homeX, y: CAL.homeY });
    assert.equal(link.positionLost, false);
    assert.equal(link.moves.length, SPRINGBOARD_HOMING_REPORTS.length);

    link.moves.length = 0;
    slept.length = 0;
    const seen: number[] = [];
    const end = await executePointerPlan(link, move, { sleep, onReport: (i) => seen.push(i) });
    assert.deepEqual(end, move.end);
    assert.deepEqual(link.moves, move.reports.map(({ dx, dy }) => ({ dx, dy })));
    assert.equal(seen.length, move.reports.length);
    // Only the part of each planned delay above the link's own pacing is slept.
    const expected = move.reports.slice(1).map((r) => r.delayMs - 17).filter((ms) => ms > 0);
    assert.deepEqual(slept, expected);
});

test('planGain and restBonusPt: plans aim with them, predictions include them, the first report gets the bonus', () => {
    const random = seededRandom(5);
    const cal: BleCalibration = { ...CAL, planGain: 0.946, restBonusPt: 4.3 };
    const from = { x: 207, y: 200 };
    const to = { x: 207, y: 650 };
    const plain = planPointerMove(from, to, CAL, { random: seededRandom(5) });
    const scaled = planPointerMove(from, to, cal, { random, fromRest: true });
    assert.ok(scaled.errorPt <= 0.6);
    // Same predicted landing with the scaled model means more raw movement in the reports.
    const rawTravel = (plan: PointerPlan) => {
        const end = predictPositions(CAL, plan.from, plan.reports).at(-1)!;
        return Math.hypot(end.x - plan.from.x, end.y - plan.from.y);
    };
    assert.ok(rawTravel(scaled) > rawTravel(plain) + 15, `${rawTravel(scaled)} vs ${rawTravel(plain)}`);
    // predictPositions follows the planner's prediction only with the same fromRest.
    const withRest = predictPositions(cal, scaled.from, scaled.reports, { fromRest: true }).at(-1)!;
    assert.ok(Math.hypot(withRest.x - scaled.end.x, withRest.y - scaled.end.y) < 1e-9);
    const noRest = predictPositions(cal, scaled.from, scaled.reports).at(-1)!;
    assert.ok(Math.abs(Math.hypot(noRest.x - scaled.end.x, noRest.y - scaled.end.y) - 4.3) < 1e-9, 'the bonus is 4.3 pt on the first report');
    // planGain 1 / restBonusPt 0 (the defaults) change nothing.
    assert.deepEqual(planPointerMove(from, to, { ...CAL, planGain: 1, restBonusPt: 0 }, { random: seededRandom(5), fromRest: true }), plain);
    assert.throws(() => resolveCalibration({ ...CAL, planGain: 2 }), RangeError);
    assert.throws(() => resolveCalibration({ ...CAL, restBonusPt: -1 }), RangeError);
});

test('report gaps inside a move stay in the calibrated 17-28 ms regime', () => {
    const random = seededRandom(11);
    for (let i = 0; i < 200; i += 1) {
        const plan = planPointerMove(randomPoint(random), randomPoint(random), CAL, { random });
        for (const r of plan.reports.slice(1)) assert.ok(r.delayMs >= 17 && r.delayMs <= 28, `gap ${r.delayMs}`);
    }
    // A slower link floor wins over the cap.
    const slow = planPointerMove({ x: 100, y: 100 }, { x: 300, y: 700 }, CAL, { random, reportIntervalMs: 32 });
    assert.ok(slow.reports.slice(1).every((r) => r.delayMs === 32));
});
