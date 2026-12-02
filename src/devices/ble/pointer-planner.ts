// Stealth pointer planner for the ESP32 BLE HID mouse (docs/control-hardening-and-ble-plan.md, step 2.3).
// Pure and deterministic given the injected random source: it turns "move the AssistiveTouch pointer from A to
// B" into a list of HID move reports, the predicted pointer position after each one, and the wait before each.
// Only executePointerPlan() touches a link, and it only replays a plan.
//
// It removes the three BLE tells of iphone-research/control/blue/analysis/round-01.md:
// - pointer.axisLocked (99 % axis-only reports, X leg then Y leg): every move follows a gently bowed cubic
//   Bezier with a little perpendicular wobble, and dx/dy are emitted together. An axis-only report is allowed
//   (a real mouse makes some) but never more than 2 in a row, so a near-horizontal move still wobbles in y.
// - pointer.quantizedDeltas (fixed 24 / 127 steps): report sizes follow an ease-in / cruise / ease-out speed
//   curve with noise, never 3 identical reports in a row, and component sizes used a lot recently cost more, so
//   no single step size dominates (share of reports on the modal step's multiples ~0.2; blue-v3 onset 0.6).
// - pointer.edgeHoming (slam into the left edge before every click): moves are dead-reckoned from the
//   calibrated linear model (and later re-synced visually by the cursor tracker, step 2.4). Homing exists only
//   as planSpringBoardHoming(), for SpringBoard after a confirmed reconnect, never inside an app.
//
// Calibration model (which numbers to trust)
// ------------------------------------------
// iphone-research/control/red/ble/calibration.json ("device": "11pm", the same iPhone 11 Pro Max) holds two
// models:
// - g_step / g_one: points per full 12-unit report and per 1-unit report, axis-only. Its own "linear" block
//   notes it was ~6 % off, and it relies on 1-unit reports, which are deep in iOS's non-linear range.
// - "linear" (measured later from pointer screenshots): one report of s units, 4 <= s <= 24, moves s - 2.07 pt,
//   on either axis, independent of history (no acceleration). Tiny reports (1..3 units) move 0.18 / 0.4 / 0.85 pt.
// The plan's bleCalibration { offsetPt: 2.07, maxStep: 22, homeX: 38.85, homeY: -0.35 } is that linear block,
// with maxStep pulled in from 24 to 22 for margin. We trust the linear block.
//
// It was measured with axis-only reports, and the planner sends diagonal ones. ble_hid.py (_move_raw) measured
// diagonals at 45 deg: per-component moves of 6.7 pt for (8,8) and 14.1 pt for (16,16), and 29 pt for (24,24),
// i.e. iOS applies the offset/acceleration to the report VECTOR LENGTH L, not to each axis:
//   'vector' model (default): a report (dx, dy) of length L moves (L - offsetPt) * (dx, dy) / L points.
//     Predicts 6.53 / 14.55 for (8,8) / (16,16) (measured 6.7 / 14.1), and reduces to s - offsetPt on one axis.
//   'axis' model: each component moves |s| - offsetPt. Predicts 5.93 / 13.93 (worse at 8, better at 16).
// The vector model fits the 8-unit point much better and is the one the red team settled on, so it is the
// default; the per-component diagonal residual is still ~0.2-0.5 pt, which the cursor tracker (2.4) absorbs.
// gainModel is part of the calibration so the calibrate CLI (2.5) can fit both on a new phone and keep the better.
// The (24,24) point (L = 34, 29 pt instead of 31.9) shows acceleration past the linear range, so the limit
// applies to L: every report keeps L <= maxStep, and each non-zero component >= minStep (4), which keeps both
// models inside the range where they were measured (the 1..3-unit regime is never used).
//
// Short moves and small residuals
// -------------------------------
// The smallest legal report moves 1.93 pt (axis-only (4, 0)) or 3.59 pt ((4, 4)), so a residual below that can
// not be closed by one report without leaving the linear range. The finisher searches one- and two-report
// combinations instead; two nearly opposite reports net out to fractions of a point (e.g. (5,4) then (-4,-4)
// moves (+0.84, +0.17) pt), so a 1-6 pt move becomes an overshoot-and-return wiggle that lands within 0.5 pt.
// A move under tolerancePt (0.5 pt) is left alone: it is already within tolerance, and a nudge right before a
// press is a tell of its own.
// Under the 'axis' model the landing is only guaranteed to ~0.65 pt: there each report moves a whole number of
// points minus 2.07 per axis, so with 1-2 reports the reachable fractions are .00/.07/.14/.86/.93 pt per axis.
//
// Hardware update (ble:calibrate on the same phone, 2026-11-30, red-ring pointer, CoreDevice frames)
// -------------------------------------------------------------------------------------------------
// - Reports below 8 units are NOT reliable: per-report moves of 4..6 units varied by direction and run
//   (4u: 1.48..1.93 pt, 6u: 0.88..3.19 pt; iOS seems to apply a speed-dependent gain to slow tiny movement).
//   From 8 units up they agree to ~0.1 pt in all four directions. So minStep is 8: every non-zero component is
//   >= 8 (axis-only reports, with a zero component, are still fine), and the finisher's sub-report corrections
//   are out-and-back pairs such as (10, 10) then (-8, -8).
// - The slope is not exactly 1 point per unit: least squares over 8..22 units gives 1.097 pt/unit, offset 2.87 pt
//   (residuals <= 0.17 pt); 8..12 alone gives 1.05 / 2.41. Above ~26 units the pointer accelerates (28u: 32.4 pt).
//   The model is now: one report of length s moves gainPerUnit * s - offsetPt points (vector / axis as above).
//   Defaults: gainPerUnit 1.09, offsetPt 2.8, minStep 8, maxStep 22 (inside 8..24, the stable range). A
//   calibration without gainPerUnit means the old slope-1 model (gainPerUnit 1).

//
// Hardware update (ble:gain-probe "minor" part, 11 Pro Max, 2026-12-02)
// ---------------------------------------------------------------------
// "Below 8 units" is about the report's VECTOR LENGTH, not each component: reports with a small sideways part,
// (2,12) (4,12) (6,12) (3,18) (6,18) and their mirror images, moved as the vector model says (ratio 0.998-1.022,
// 0.00-0.03 pt off sideways). So under the 'vector' model a report is legal when minStep <= L <= maxStep, whatever
// its components. Before, every non-zero component had to be >= minStep: sideways movement came only in ~6 pt
// jumps, half of all consecutive reports turned by more than 30 deg and the pointer visibly trembled along its
// path. The 'axis' model keeps the per-component rule (it has no measurement that says otherwise).

import type { Point, Random } from '../humanize.js';

export type BleGainModel = 'vector' | 'axis';

/** Per-phone pointer calibration (devices.json "bleCalibration"; filled by the calibrate CLI in step 2.5). */
export interface BleCalibration {
    /** Points lost per report: one linear report of length s units moves gainPerUnit * s - offsetPt points. */
    offsetPt: number;
    /** Largest report (vector length, units) still in the linear, non-accelerated range. */
    maxStep: number;
    /** Where the pointer rests after planSpringBoardHoming() (points). */
    homeX: number;
    homeY: number;
    /** Smallest non-zero component (units) still in the linear range. Default 8 (smaller reports are erratic). */
    minStep?: number;
    /** Points per unit of report length in the linear range (the slope). Default 1 (the original model). */
    gainPerUnit?: number;
    /** How the offset applies to diagonal reports (see the header). Default 'vector'. */
    gainModel?: BleGainModel;
    /**
     * Multiplier on the model for planned multi-report moves (curved, varied report sizes, ease-in/out). Constant
     * same-size reports follow the model exactly, but whole planner moves landed 5.4 % short on the 11 Pro Max
     * (gain probe 2026-11-30: ratio 0.937-0.954), so plans aim with this. Default 1; written by
     * npm run ble:gain-probe -- --write.
     */
    planGain?: number;
    /** Extra movement of the first report after the pointer has been still >= ~1 s, points, along that report
     * (gain probe: +4.3 pt for one 12-unit report after 1.5 s). Default 0; written by ble:gain-probe --write. */
    restBonusPt?: number;
}

export type ResolvedBleCalibration = Required<BleCalibration>;

/** iPhone 11 Pro Max: slope/offset fitted on ble:calibrate sweeps 8..22 units (2026-11-30, see the header);
 * home corner from calibration.json. */
export const DEFAULT_BLE_CALIBRATION: ResolvedBleCalibration = {
    offsetPt: 2.8,
    gainPerUnit: 1.09,
    maxStep: 22,
    homeX: 38.85,
    homeY: -0.35,
    minStep: 8,
    gainModel: 'vector',
    planGain: 1,
    restBonusPt: 0,
};

/** Points one linear report of length (or component) `s` units moves. */
function linearPt(cal: ResolvedBleCalibration, s: number): number {
    return Math.max(0, cal.gainPerUnit * s - cal.offsetPt);
}

/** The area the pointer can reach: the screen in points, with rounded corners (the pointer slides along them). */
export interface ScreenBounds {
    width: number;
    height: number;
    cornerRadius: number;
}

/** iPhone 11 Pro Max. The corner radius is where homing left-then-up leaves the pointer (homeX 38.85, y ~0). */
export const IPHONE_11_PRO_MAX_BOUNDS: ScreenBounds = { width: 414, height: 896, cornerRadius: 38.85 };

/** One HID mouse move report, in HID units. */
export interface HidReport {
    dx: number;
    dy: number;
}

export interface PlannedReport extends HidReport {
    /** Wait before sending this report, ms, counted from the previous report (0 for the first). */
    delayMs: number;
    /** Predicted pointer position after this report (points). NaN while homing (position unknown). */
    x: number;
    y: number;
}

export type PointerPlanKind = 'move' | 'springboard-home';

export interface PointerPlan {
    kind: PointerPlanKind;
    /** Start position (points); NaN for homing from an unknown position. */
    from: Point;
    /** Requested end position (points). */
    to: Point;
    reports: PlannedReport[];
    /** Predicted landing position (points). */
    end: Point;
    /** Distance between the predicted landing and `to` (points). */
    errorPt: number;
    /** Sum of the planned delays, ms (the link may add its own pacing on top). */
    durationMs: number;
}

export interface PointerMoveOptions {
    random?: Random;
    bounds?: ScreenBounds;
    /** Pacing floor between reports, ms (pass link.reportIntervalMs). Default 17 (15 ms conn interval + 2). */
    reportIntervalMs?: number;
    /** Landing tolerance, points. Default 0.5. */
    tolerancePt?: number;
    /** Chance of overshooting the target by 1-4 pt on longer moves before settling back. Default 0.25. */
    overshootChance?: number;
    /** The pointer has been still >= BLE_REST_MS: the first report moves restBonusPt further. */
    fromRest?: boolean;
    /** Longest gap between two reports inside a move, ms (never below the floor). Default 28: from ~35 ms gaps
     * iOS moves the pointer more per report (gain probe: x1.19-1.21 at 50 ms), outside the calibrated regime. */
    maxGapMs?: number;
}

/** Still for at least this long counts as "from rest" (gain probe: bonus measured after 1.5 s). */
export const BLE_REST_MS = 1000;
export const DEFAULT_MAX_GAP_MS = 28;

export const DEFAULT_REPORT_INTERVAL_MS = 17;
const DEFAULT_TOLERANCE_PT = 0.5;
/** Predicted positions may sit this far outside the reachable area (pointer clamping is then negligible). */
const BOUNDS_SLACK_PT = 0.5;
/** Cost per recent use of the same component size (see historyPenalty). */
const RECENT_COMPONENT_PENALTY = 0.12;

// ---- calibration model

export function resolveCalibration(calibration: BleCalibration): ResolvedBleCalibration {
    const cal: ResolvedBleCalibration = {
        minStep: 8,
        gainModel: 'vector',
        gainPerUnit: 1,
        planGain: 1,
        restBonusPt: 0,
        ...calibration,
    };
    const ok =
        Number.isFinite(cal.offsetPt) && cal.offsetPt >= 0 &&
        Number.isFinite(cal.gainPerUnit) && cal.gainPerUnit >= 0.5 && cal.gainPerUnit <= 2 &&
        Number.isInteger(cal.minStep) && Number.isInteger(cal.maxStep) &&
        cal.gainPerUnit * cal.minStep > cal.offsetPt && cal.minStep < cal.maxStep && cal.maxStep <= 127 &&
        Number.isFinite(cal.homeX) && Number.isFinite(cal.homeY) &&
        Number.isFinite(cal.planGain) && cal.planGain >= 0.5 && cal.planGain <= 1.5 &&
        Number.isFinite(cal.restBonusPt) && cal.restBonusPt >= 0 && cal.restBonusPt <= 20 &&
        (cal.gainModel === 'vector' || cal.gainModel === 'axis');
    if (!ok) throw new RangeError(`invalid BLE calibration ${JSON.stringify(calibration)}`);
    return cal;
}

/** Points one report moves the pointer, per the calibration model (valid for linear reports only). */
export function reportDisplacement(calibration: BleCalibration, dx: number, dy: number): Point {
    const cal = resolveCalibration(calibration);
    return displacement(cal, dx, dy);
}

function displacement(cal: ResolvedBleCalibration, dx: number, dy: number): Point {
    if (cal.gainModel === 'axis') {
        const axis = (s: number) => (s === 0 ? 0 : Math.sign(s) * linearPt(cal, Math.abs(s)));
        return { x: axis(dx), y: axis(dy) };
    }
    const length = Math.hypot(dx, dy);
    if (length === 0) return { x: 0, y: 0 };
    const gain = linearPt(cal, length) / length;
    return { x: dx * gain, y: dy * gain };
}

/** The (fractional, unclamped) report that would move exactly `delta` points under the model. Used for drags,
 * where the BLE remote quantizes it itself. */
export function idealReportFor(calibration: BleCalibration, delta: Point): Point {
    return idealReport(resolveCalibration(calibration), delta);
}

/** The (fractional) report that would move exactly `delta` points under the model. */
function idealReport(cal: ResolvedBleCalibration, delta: Point): Point {
    if (cal.gainModel === 'axis') {
        const axis = (d: number) => (Math.abs(d) < 1e-9 ? 0 : Math.sign(d) * ((Math.abs(d) + cal.offsetPt) / cal.gainPerUnit));
        return { x: axis(delta.x), y: axis(delta.y) };
    }
    const distance = Math.hypot(delta.x, delta.y);
    if (distance < 1e-9) return { x: 0, y: 0 };
    const scale = (distance + cal.offsetPt) / cal.gainPerUnit / distance;
    return { x: delta.x * scale, y: delta.y * scale };
}

/** True for a report inside the linear range: integer components and a vector length in [minStep, maxStep]
 * ('vector' model); under the 'axis' model each component is also 0 or >= minStep. */
export function isLinearReport(calibration: BleCalibration, dx: number, dy: number): boolean {
    return legal(resolveCalibration(calibration), dx, dy);
}

function legal(cal: ResolvedBleCalibration, dx: number, dy: number): boolean {
    if (!Number.isInteger(dx) || !Number.isInteger(dy)) return false;
    const length = Math.hypot(dx, dy);
    if (length === 0 || length > cal.maxStep) return false;
    if (cal.gainModel === 'vector') return length >= cal.minStep;
    return [dx, dy].every((s) => s === 0 || Math.abs(s) >= cal.minStep);
}

/**
 * The calibration a planned move is predicted with: the model scaled by planGain (planGain x (gain x L -
 * offset) = (planGain x gain) x L - planGain x offset, in both diagonal models).
 */
export function planCalibration(calibration: BleCalibration): ResolvedBleCalibration {
    const cal = resolveCalibration(calibration);
    if (cal.planGain === 1) return cal;
    return { ...cal, gainPerUnit: cal.gainPerUnit * cal.planGain, offsetPt: cal.offsetPt * cal.planGain, planGain: 1 };
}

/** One planned report's movement: the (plan-scaled) model, plus `bonus` points along it (rest bonus). */
function stepOf(cal: ResolvedBleCalibration, dx: number, dy: number, bonus: number): Point {
    const step = displacement(cal, dx, dy);
    if (bonus <= 0) return step;
    const length = Math.hypot(step.x, step.y);
    return length > 0 ? { x: step.x + (step.x / length) * bonus, y: step.y + (step.y / length) * bonus } : step;
}

/**
 * Predicted positions after each report of a plan, starting from `from`, as the planner predicts them:
 * planGain applied, and restBonusPt on the first report when `fromRest`.
 */
export function predictPositions(calibration: BleCalibration, from: Point, reports: readonly HidReport[], options: { fromRest?: boolean } = {}): Point[] {
    const base = resolveCalibration(calibration);
    const cal = planCalibration(base);
    let x = from.x;
    let y = from.y;
    return reports.map((report, i) => {
        const step = stepOf(cal, report.dx, report.dy, i === 0 && options.fromRest ? base.restBonusPt : 0);
        x += step.x;
        y += step.y;
        return { x, y };
    });
}

// ---- reachable area

function cornerCenter(p: Point, bounds: ScreenBounds): Point | null {
    const r = bounds.cornerRadius;
    const cx = p.x < r ? r : p.x > bounds.width - r ? bounds.width - r : null;
    const cy = p.y < r ? r : p.y > bounds.height - r ? bounds.height - r : null;
    return cx === null || cy === null ? null : { x: cx, y: cy };
}

/** Whether the pointer can be at `p` (inside the rounded screen rectangle, give or take `slack` points). */
export function isReachable(p: Point, bounds: ScreenBounds = IPHONE_11_PRO_MAX_BOUNDS, slack = BOUNDS_SLACK_PT): boolean {
    if (p.x < -slack || p.y < -slack || p.x > bounds.width + slack || p.y > bounds.height + slack) return false;
    const center = cornerCenter(p, bounds);
    return center === null || Math.hypot(p.x - center.x, p.y - center.y) <= bounds.cornerRadius + slack;
}

/** The closest point to `p` the pointer can reach, at least `inset` points inside the edge. */
export function nearestReachable(p: Point, bounds: ScreenBounds = IPHONE_11_PRO_MAX_BOUNDS, inset = 0): Point {
    const x = Math.min(bounds.width - inset, Math.max(inset, p.x));
    const y = Math.min(bounds.height - inset, Math.max(inset, p.y));
    const center = cornerCenter({ x, y }, bounds);
    if (center === null) return { x, y };
    const radius = Math.max(0, bounds.cornerRadius - inset);
    const distance = Math.hypot(x - center.x, y - center.y);
    if (distance <= radius) return { x, y };
    return { x: center.x + ((x - center.x) / distance) * radius, y: center.y + ((y - center.y) / distance) * radius };
}

// ---- small helpers

function uniform(min: number, max: number, random: Random): number {
    return min + random() * (max - min);
}

function gaussian(random: Random): number {
    const u = Math.max(random(), Number.EPSILON);
    const v = random();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function distance(a: Point, b: Point): number {
    return Math.hypot(a.x - b.x, a.y - b.y);
}

/** Gaussian noise smoothed with a short moving average (correlated from report to report), unit-ish scale. */
function smoothNoise(n: number, random: Random): number[] {
    const raw = Array.from({ length: n + 4 }, () => gaussian(random));
    return Array.from({ length: n }, (_, i) => (raw[i] + raw[i + 1] + raw[i + 2] + raw[i + 3] + raw[i + 4]) / Math.sqrt(5));
}

// ---- report choice (shared by the path follower and the finisher)

interface Track {
    pos: Point;
    reports: HidReport[];
    positions: Point[];
    /** Rest bonus of the plan's first report (0 when not starting from rest). */
    bonus: number;
}

/** The rest bonus the next report gets (only the plan's first). */
function nextBonus(track: Track): number {
    return track.reports.length === 0 ? track.bonus : 0;
}

/** The (fractional) report that moves `delta` given the next report's rest bonus. */
function idealNext(cal: ResolvedBleCalibration, track: Track, delta: Point): Point {
    const bonus = nextBonus(track);
    const length = Math.hypot(delta.x, delta.y);
    if (bonus <= 0 || length <= bonus) return idealReport(cal, bonus > 0 ? { x: 0, y: 0 } : delta);
    const scale = (length - bonus) / length;
    return idealReport(cal, { x: delta.x * scale, y: delta.y * scale });
}

function axisOnly(r: HidReport): boolean {
    return r.dx === 0 || r.dy === 0;
}

function sameReport(a: HidReport | undefined, b: HidReport): boolean {
    return a !== undefined && a.dx === b.dx && a.dy === b.dy;
}

/** Hard rule: never 3 axis-only reports in a row, never 3 identical reports in a row. */
function breaksRun(history: readonly HidReport[], next: HidReport): boolean {
    const last = history[history.length - 1];
    const before = history[history.length - 2];
    if (!last || !before) return false;
    if (axisOnly(next) && axisOnly(last) && axisOnly(before)) return true;
    return sameReport(last, next) && sameReport(before, next);
}

/** Soft cost of sending `next` after `history`: axis-only and repeated reports, and component sizes used a lot
 * recently (otherwise the smallest legal component, 4, dominates shallow diagonals: a quantized-step tell). */
function historyPenalty(history: readonly HidReport[], next: HidReport): number {
    let penalty = axisOnly(next) ? 0.25 : 0;
    if (sameReport(history[history.length - 1], next)) penalty += 0.3;
    const recent = history.slice(-6);
    for (const c of [next.dx, next.dy]) {
        if (c === 0) continue;
        for (const r of recent) {
            if (Math.abs(r.dx) === Math.abs(c)) penalty += RECENT_COMPONENT_PENALTY;
            if (Math.abs(r.dy) === Math.abs(c)) penalty += RECENT_COMPONENT_PENALTY;
        }
    }
    return penalty;
}

/** Legal component values near a fractional component. */
function componentOptions(cal: ResolvedBleCalibration, c: number): number[] {
    const out = new Set<number>();
    const r = Math.round(c);
    const free = cal.gainModel === 'vector'; // any size: legal() checks the report's length
    for (let v = r - 2; v <= r + 2; v += 1) {
        if (v === 0 || (Math.abs(v) <= cal.maxStep && (free || Math.abs(v) >= cal.minStep))) out.add(v);
    }
    if (!free && Math.abs(c) < cal.minStep + 1.5) {
        const sign = c < 0 ? -1 : 1;
        out.add(0);
        out.add(sign * cal.minStep);
        out.add(sign * (cal.minStep + 1));
        if (Math.abs(c) < 1.5) {
            out.add(-sign * cal.minStep);
            out.add(-sign * (cal.minStep + 1));
        }
    }
    return [...out];
}

/** Legal reports near the ideal (fractional) report. */
function candidatesNear(cal: ResolvedBleCalibration, ideal: Point): HidReport[] {
    const out: HidReport[] = [];
    for (const dx of componentOptions(cal, ideal.x)) {
        for (const dy of componentOptions(cal, ideal.y)) {
            if (legal(cal, dx, dy)) out.push({ dx, dy });
        }
    }
    return out;
}

/** All small legal reports: the building blocks for sub-report corrections. 'vector' model: every report up to
 * minStep+span units long; 'axis' model: components 0 or minStep..minStep+span. */
function smallReports(cal: ResolvedBleCalibration, span = 3): HidReport[] {
    const top = Math.min(cal.maxStep, cal.minStep + span);
    const out: HidReport[] = [];
    if (cal.gainModel === 'vector') {
        for (let dx = -top; dx <= top; dx += 1) {
            for (let dy = -top; dy <= top; dy += 1) if (Math.hypot(dx, dy) <= top && legal(cal, dx, dy)) out.push({ dx, dy });
        }
        return out;
    }
    const values = [0];
    for (let v = cal.minStep; v <= top; v += 1) values.push(v, -v);
    for (const dx of values) for (const dy of values) if (legal(cal, dx, dy)) out.push({ dx, dy });
    return out;
}

function push(track: Track, cal: ResolvedBleCalibration, report: HidReport): void {
    const step = stepOf(cal, report.dx, report.dy, nextBonus(track));
    track.pos = { x: track.pos.x + step.x, y: track.pos.y + step.y };
    track.reports.push(report);
    track.positions.push(track.pos);
}

/** Path following: the report that best lands on `target` (or null to skip this tick), errors carried forward. */
function chooseStep(cal: ResolvedBleCalibration, track: Track, target: Point, bounds: ScreenBounds, random: Random): HidReport | null {
    const ideal = idealNext(cal, track, { x: target.x - track.pos.x, y: target.y - track.pos.y });
    let best: HidReport | null = null;
    let bestCost = distance(track.pos, target) + 0.4 + random() * 0.25; // skipping a tick
    for (const candidate of candidatesNear(cal, ideal)) {
        if (breaksRun(track.reports, candidate)) continue;
        const step = stepOf(cal, candidate.dx, candidate.dy, nextBonus(track));
        const pos = { x: track.pos.x + step.x, y: track.pos.y + step.y };
        let cost = distance(pos, target) + historyPenalty(track.reports, candidate) + random() * 0.25;
        if (!isReachable(pos, bounds)) cost += 1000;
        if (cost < bestCost) {
            bestCost = cost;
            best = candidate;
        }
    }
    return best;
}

/** Land on `to` within `tolerance` with one- or two-report combinations (overshoot-and-return for residuals
 * smaller than one report can move). Rounds repeat only if a round could not reach the tolerance. */
function finish(cal: ResolvedBleCalibration, track: Track, to: Point, bounds: ScreenBounds, tolerance: number, random: Random): void {
    const small = smallReports(cal);
    for (let round = 0; round < 6 && distance(track.pos, to) > tolerance; round += 1) {
        const residual = { x: to.x - track.pos.x, y: to.y - track.pos.y };
        type Combo = { reports: HidReport[]; error: number; score: number };
        let bestAccepted: Combo | null = null;
        let bestAny: Combo | null = null;
        const consider = (reports: HidReport[], error: number, penalty: number) => {
            const combo = { reports, error, score: error + penalty + random() * 0.06 };
            if (error <= tolerance && (!bestAccepted || combo.score < bestAccepted.score)) bestAccepted = combo;
            if (!bestAny || error < bestAny.error) bestAny = combo;
        };
        /** `first`: the combination's first report, which is the plan's first when nothing was sent yet. */
        const stepFrom = (pos: Point, report: HidReport, first = false): Point => {
            const step = stepOf(cal, report.dx, report.dy, first ? nextBonus(track) : 0);
            return { x: pos.x + step.x, y: pos.y + step.y };
        };

        const singles = [...candidatesNear(cal, idealNext(cal, track, residual)), ...small];
        for (const report of singles) {
            if (breaksRun(track.reports, report)) continue;
            const pos = stepFrom(track.pos, report, true);
            if (!isReachable(pos, bounds)) continue;
            consider([report], distance(pos, to), historyPenalty(track.reports, report));
        }
        const singleGood = (bestAccepted as Combo | null)?.error ?? Infinity;
        if (singleGood > tolerance / 2) {
            const firsts = [...small];
            for (const fraction of [0.35, 0.5, 0.65]) {
                firsts.push(...candidatesNear(cal, idealReport(cal, { x: residual.x * fraction, y: residual.y * fraction })));
            }
            for (const first of firsts) {
                if (breaksRun(track.reports, first)) continue;
                const mid = stepFrom(track.pos, first, true);
                if (!isReachable(mid, bounds)) continue;
                // Against the residual first (a detour) only when the residual is too small for one report.
                const detour = first.dx * residual.x + first.dy * residual.y < 0 && Math.hypot(residual.x, residual.y) > cal.minStep ? 0.3 : 0;
                const firstPenalty = historyPenalty(track.reports, first) + detour;
                const history = [...track.reports, first];
                const rest = { x: to.x - mid.x, y: to.y - mid.y };
                for (const second of [...candidatesNear(cal, idealReport(cal, rest)), ...small]) {
                    if (breaksRun(history, second)) continue;
                    const pos = stepFrom(mid, second);
                    if (!isReachable(pos, bounds)) continue;
                    // Prefer one report, a smaller second report (ease-out) when two are needed, and the least
                    // back-and-forth travel (a wiggle should be as small as the residual allows).
                    // With minStep 8 the pair is a visible overshoot-and-return, so a second report bigger than the first
                    // (a fast last report after the ease-out) costs in proportion to how much bigger it is.
                    const grow = Math.hypot(second.dx, second.dy) - Math.hypot(first.dx, first.dy);
                    const easeOut = grow > 0 ? 0.1 + 0.05 * grow : 0;
                    const travel = distance(track.pos, mid) + distance(mid, pos) - Math.hypot(residual.x, residual.y);
                    consider([first, second], distance(pos, to), firstPenalty + historyPenalty(history, second) + 0.08 + easeOut + 0.06 * travel);
                }
            }
        }
        // With minStep 8 a few-point residual is often only reachable by a pair with a big second leg (a fast
        // report after the ease-out), and a sub-point one sometimes by no pair at all. Then try triples of
        // small reports (out, out, back), keeping every leg at most `cap` units long.
        const cap = Math.hypot(cal.minStep + 3, cal.minStep + 3);
        const pairLegs = (bestAccepted as Combo | null)?.reports.map((r) => Math.hypot(r.dx, r.dy)) ?? [];
        const pairTooBig = pairLegs.length > 1 && Math.max(...pairLegs) > cap;
        if ((!bestAccepted && Math.hypot(residual.x, residual.y) < 4) || pairTooBig) {
            const wide = pairTooBig ? small : smallReports(cal, 6);
            const legOk = (r: HidReport) => !pairTooBig || Math.hypot(r.dx, r.dy) <= cap;
            let bestTriple: Combo | null = null;
            const keep = (reports: HidReport[], error: number, penalty: number) => {
                const combo = { reports, error, score: error + penalty + random() * 0.06 };
                if (error <= tolerance && (!bestTriple || combo.score < bestTriple.score)) bestTriple = combo;
                if (!pairTooBig) consider(reports, error, penalty);
            };
            for (const first of small) {
                if (breaksRun(track.reports, first)) continue;
                const mid = stepFrom(track.pos, first, true);
                if (!isReachable(mid, bounds)) continue;
                const history1 = [...track.reports, first];
                for (const second of wide) {
                    if (breaksRun(history1, second)) continue;
                    const mid2 = stepFrom(mid, second);
                    if (!isReachable(mid2, bounds) || distance(mid2, to) > 2 * (cal.maxStep - cal.minStep)) continue;
                    const history2 = [...history1, second];
                    for (const third of candidatesNear(cal, idealReport(cal, { x: to.x - mid2.x, y: to.y - mid2.y }))) {
                        if (!legOk(third) || breaksRun(history2, third)) continue;
                        const pos = stepFrom(mid2, third);
                        if (!isReachable(pos, bounds)) continue;
                        keep([first, second, third], distance(pos, to), 0.2 + historyPenalty(history2, third));
                    }
                }
            }
            if (pairTooBig && bestTriple) bestAccepted = bestTriple;
        }
        const chosen = (bestAccepted ?? bestAny) as Combo | null;
        if (!chosen) break; // nothing reachable (cannot happen for reachable endpoints)
        // Never wiggle for nothing: a combination that does not get closer is not sent.
        if (chosen.error > distance(track.pos, to) - 0.05) break;
        for (const report of chosen.reports) push(track, cal, report);
    }
}

// ---- path + speed curve

interface ArcTable {
    points: Point[];
    lengths: number[];
    total: number;
}

function cubic(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
    const u = 1 - t;
    const a = u * u * u;
    const b = 3 * u * u * t;
    const c = 3 * u * t * t;
    const d = t * t * t;
    return { x: a * p0.x + b * p1.x + c * p2.x + d * p3.x, y: a * p0.y + b * p1.y + c * p2.y + d * p3.y };
}

function arcTable(p0: Point, p1: Point, p2: Point, p3: Point, segments = 64): ArcTable {
    const points: Point[] = [];
    const lengths: number[] = [];
    let total = 0;
    for (let i = 0; i <= segments; i += 1) {
        const p = cubic(p0, p1, p2, p3, i / segments);
        if (i > 0) total += distance(points[i - 1], p);
        points.push(p);
        lengths.push(total);
    }
    return { points, lengths, total };
}

function pointAtLength(table: ArcTable, s: number): Point {
    if (s <= 0) return table.points[0];
    if (s >= table.total) return table.points[table.points.length - 1];
    let i = 1;
    while (table.lengths[i] < s) i += 1;
    const span = table.lengths[i] - table.lengths[i - 1];
    const f = span > 0 ? (s - table.lengths[i - 1]) / span : 0;
    const a = table.points[i - 1];
    const b = table.points[i];
    return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
}

/** Distance covered per report along the path: ease-in, a noisy cruise plateau, a longer ease-out. */
function speedProfile(cal: ResolvedBleCalibration, arc: number, random: Random): number[] {
    const cruise = linearPt(cal, cal.maxStep) * uniform(0.62, 0.92, random); // points per report at full speed
    const p = uniform(0.9, 1.5, random);
    const q = uniform(1.3, 2.1, random); // q > p: deceleration is longer than acceleration, as with a hand
    const plateau = uniform(1.15, 1.6, random);
    const floor = uniform(0.12, 0.22, random);
    const peakT = p / (p + q);
    const peak = peakT ** p * (1 - peakT) ** q;
    const minStepPt = linearPt(cal, cal.minStep) + 0.5;
    for (let n = Math.max(3, Math.ceil(arc / (cruise * 0.65))); ; n += 1) {
        const noise = smoothNoise(n, random);
        const v = Array.from({ length: n }, (_, i) => {
            const t = (i + 0.5) / n;
            const shape = Math.max(floor, Math.min(1, ((t ** p * (1 - t) ** q) / peak) * plateau));
            return shape * Math.max(0.6, 1 + 0.1 * noise[i]);
        });
        const sum = v.reduce((a, b) => a + b, 0);
        const steps = v.map((x) => Math.max(minStepPt, (x * arc) / sum));
        // Re-normalise after the floor so the steps still add up to the arc.
        const scale = arc / steps.reduce((a, b) => a + b, 0);
        const scaled = steps.map((x) => x * scale);
        if (Math.max(...scaled) <= cruise || n > 400) return scaled;
    }
}

function reportDelays(count: number, floorMs: number, random: Random, maxGapMs = Number.POSITIVE_INFINITY): number[] {
    const cap = Math.max(floorMs, maxGapMs);
    return Array.from({ length: count }, (_, i) => {
        if (i === 0) return 0;
        const hitch = random() < 0.05 ? uniform(3, 12, random) : 0;
        return Math.min(cap, floorMs * (1 + 0.25 * random() ** 1.5) + hitch);
    });
}

function finalizePlan(
    kind: PointerPlanKind,
    from: Point,
    to: Point,
    reports: HidReport[],
    positions: Point[],
    end: Point,
    floorMs: number,
    random: Random,
    maxGapMs?: number,
): PointerPlan {
    const delays = reportDelays(reports.length, floorMs, random, maxGapMs);
    const planned = reports.map((report, i) => ({
        dx: report.dx,
        dy: report.dy,
        delayMs: delays[i],
        x: positions[i].x,
        y: positions[i].y,
    }));
    return {
        kind,
        from,
        to,
        reports: planned,
        end,
        errorPt: distance(end, to),
        durationMs: delays.reduce((a, b) => a + b, 0),
    };
}

/**
 * Plan a pointer move from `from` to `to` (points) as linear-range HID reports along a gently bowed path.
 * The predicted landing is within `tolerancePt` (0.5 pt) of `to`. Throws RangeError if either point is outside
 * the reachable area (clamp a target with nearestReachable() first).
 */
export function planPointerMove(from: Point, to: Point, calibration: BleCalibration = DEFAULT_BLE_CALIBRATION, options: PointerMoveOptions = {}): PointerPlan {
    let cal = resolveCalibration(calibration);
    const random = options.random ?? Math.random;
    const bounds = options.bounds ?? IPHONE_11_PRO_MAX_BOUNDS;
    const tolerance = options.tolerancePt ?? DEFAULT_TOLERANCE_PT;
    const floorMs = options.reportIntervalMs ?? DEFAULT_REPORT_INTERVAL_MS;
    if (!isReachable(from, bounds) || !isReachable(to, bounds)) {
        throw new RangeError(`pointer move outside the screen: (${from.x}, ${from.y}) -> (${to.x}, ${to.y})`);
    }
    // Plans aim with the plan-scaled model (planGain) and the rest bonus on the first report when the pointer
    // has been still (options.fromRest).
    const base = cal;
    cal = planCalibration(base);
    const track: Track = { pos: { ...from }, reports: [], positions: [], bonus: options.fromRest ? base.restBonusPt : 0 };
    const total = distance(from, to);
    // Moves shorter than ~1.2 reports go straight to the finisher (1-2 reports, or an overshoot-and-return).
    if (total > tolerance && total > 1.2 * linearPt(cal, cal.maxStep)) followPath(cal, track, from, to, bounds, options, random);
    if (total > tolerance) finish(cal, track, to, bounds, tolerance, random);
    return finalizePlan('move', { ...from }, { ...to }, track.reports, track.positions, track.pos, floorMs, random, options.maxGapMs ?? DEFAULT_MAX_GAP_MS);
}

function followPath(cal: ResolvedBleCalibration, track: Track, from: Point, to: Point, bounds: ScreenBounds, options: PointerMoveOptions, random: Random): void {
    const total = distance(from, to);
    const ux = (to.x - from.x) / total;
    const uy = (to.y - from.y) / total;
    const normal = { x: -uy, y: ux };

    // Optional overshoot past the target; the finisher then settles back.
    let end = to;
    if (total > 60 && random() < (options.overshootChance ?? 0.25)) {
        const over = uniform(1, 4, random);
        const candidate = { x: to.x + ux * over, y: to.y + uy * over };
        if (isReachable(candidate, bounds, 0)) end = candidate;
    }

    // Bow: both control points pushed to the same side (an arc), unequally (asymmetric), kept on screen.
    let bow = Math.min(30, total * uniform(0.03, 0.09, random)) * (random() < 0.5 ? -1 : 1);
    const along1 = uniform(0.22, 0.4, random);
    const along2 = uniform(0.58, 0.8, random);
    const bow2Ratio = uniform(0.6, 1.3, random);
    const control = (along: number, offset: number): Point => ({
        x: from.x + (end.x - from.x) * along + normal.x * offset,
        y: from.y + (end.y - from.y) * along + normal.y * offset,
    });
    let c1 = control(along1, bow);
    let c2 = control(along2, bow * bow2Ratio);
    for (let attempt = 0; attempt < 8 && !(isReachable(c1, bounds, 0) && isReachable(c2, bounds, 0)); attempt += 1) {
        bow = attempt === 0 ? -bow : bow / 2;
        c1 = control(along1, bow);
        c2 = control(along2, bow * bow2Ratio);
    }

    const table = arcTable(from, c1, c2, end);
    const steps = speedProfile(cal, table.total, random);
    const wobble = smoothNoise(steps.length, random);
    // Leave the finisher room for two forward reports: a remainder under one report's reach can only be closed
    // by an out-and-back pair, a visible shake right at the target. (Not when overshooting: that return is meant.
    // 'axis' model: its reports are too coarse for this to help.)
    const handOverPt = cal.gainModel === 'vector' && end === to ? 2.6 * linearPt(cal, cal.minStep) : 0;
    let s = 0;
    for (let i = 0; i < steps.length - 1; i += 1) {
        if (distance(track.pos, to) < handOverPt) break;
        s += steps[i];
        const onPath = pointAtLength(table, s);
        const taper = Math.sin((Math.PI * s) / table.total); // no wobble at the ends
        const target = nearestReachable(
            { x: onPath.x + normal.x * wobble[i] * 0.6 * taper, y: onPath.y + normal.y * wobble[i] * 0.6 * taper },
            bounds,
            1,
        );
        const report = chooseStep(cal, track, target, bounds, random);
        if (report) push(track, cal, report);
    }
}

// ---- homing (SpringBoard only)

/** Calibrated homing method (calibration.json "linear.home_method"): 10 x (-127, 0) then 10 x (0, -127). The
 * pointer then rests on the rounded top-left corner arc at (homeX, homeY). Changing it invalidates homeX/homeY. */
export const SPRINGBOARD_HOMING_REPORTS: readonly HidReport[] = [
    ...Array.from({ length: 10 }, () => ({ dx: -127, dy: 0 })),
    ...Array.from({ length: 10 }, () => ({ dx: 0, dy: -127 })),
];

/**
 * Plan a slam into the top-left corner, leaving the pointer at (homeX, homeY).
 *
 * ONLY on SpringBoard (Home screen), once before opening an app, or after a confirmed BLE drop / reconnect.
 * NEVER inside TikTok or any other app: repeated edge-homing before clicks is the round-01
 * `pointer.edgeHoming` tell. Inside apps, re-sync visually (cursor tracker, step 2.4) instead.
 * Uses saturated axis-only reports on purpose (outside the linear range; the edge does the stopping).
 */
export function planSpringBoardHoming(calibration: BleCalibration = DEFAULT_BLE_CALIBRATION, options: Pick<PointerMoveOptions, 'random' | 'reportIntervalMs'> = {}): PointerPlan {
    const cal = resolveCalibration(calibration);
    const random = options.random ?? Math.random;
    const floorMs = options.reportIntervalMs ?? DEFAULT_REPORT_INTERVAL_MS;
    const home = { x: cal.homeX, y: cal.homeY };
    const reports = SPRINGBOARD_HOMING_REPORTS.map((r) => ({ ...r }));
    const positions = reports.map((_, i) => (i === reports.length - 1 ? home : { x: Number.NaN, y: Number.NaN }));
    return finalizePlan('springboard-home', { x: Number.NaN, y: Number.NaN }, home, reports, positions, home, floorMs, random);
}

// ---- execution (thin; the planner above stays pure)

/** The part of BleSerialLink a plan needs. */
export interface PointerLink {
    move(dx: number, dy: number): Promise<void>;
    readonly reportIntervalMs: number;
    readonly positionLost: boolean;
    readonly buttonState: 'up' | 'down';
    markPositionKnown(): void;
}

export interface ExecutePlanOptions {
    /** Required (true) to run a 'springboard-home' plan: the caller confirms the phone is on the Home screen. */
    onSpringBoard?: boolean;
    /** Run a move plan even though link.positionLost is set (the start position is then a guess). */
    allowUnknownPosition?: boolean;
    sleep?: (ms: number) => Promise<void>;
    /** Called after each report is sent (index, report with its predicted position). */
    onReport?: (index: number, report: PlannedReport) => void;
}

/**
 * Send a plan's reports over the link with the planned delays (the link's own reportIntervalMs pacing is the
 * floor), and return the predicted end position. Link faults propagate (BleLinkError etc.): the position is then
 * unknown and the caller re-syncs. A finished homing plan marks the link's position as known.
 */
export async function executePointerPlan(link: PointerLink, plan: PointerPlan, options: ExecutePlanOptions = {}): Promise<Point> {
    const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    if (plan.kind === 'springboard-home') {
        if (options.onSpringBoard !== true) {
            throw new Error('homing is SpringBoard-only: pass { onSpringBoard: true } once the phone is on the Home screen');
        }
        if (link.buttonState === 'down') throw new Error('refusing to home with the button held (that would be a drag)');
    } else if (link.positionLost && !options.allowUnknownPosition) {
        throw new Error('pointer position unknown: re-sync it (cursor tracker) or home on SpringBoard first');
    }
    for (const [i, report] of plan.reports.entries()) {
        // link.move() already waits reportIntervalMs after the previous report; add only the planned extra.
        const extra = report.delayMs - link.reportIntervalMs;
        if (i > 0 && extra > 0) await sleep(extra);
        await link.move(report.dx, report.dy);
        options.onReport?.(i, report);
    }
    if (plan.kind === 'springboard-home') link.markPositionKnown();
    return { ...plan.end };
}
