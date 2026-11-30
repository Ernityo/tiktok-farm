// Pure fitting for npm run ble:calibrate (calibrate.ts): turns measured pointer displacements into a
// BleCalibration { offsetPt, gainPerUnit, maxStep, minStep, gainModel } (homeX / homeY are measured directly).
//
// Model (pointer-planner.ts header): one report of s units on one axis moves gainPerUnit * s - offsetPt points,
// for minStep <= s <= maxStep. Diagonal reports follow either the 'vector' model (the model applies to the
// report's length) or the 'axis' model (to each component); the better fit is kept.
//
// What the hardware showed (11 Pro Max, 2026-11-30): reports under 8 units are erratic (the four directions
// disagree by up to 2.3 pt per report and change between runs), 8..~24 units are stable to ~0.1 pt with a
// slope of ~1.05-1.10 pt/unit, and above ~26 units the pointer accelerates. So:
// - the core range 8..20 units must be linear (else the fit fails: something is wrong with the setup);
// - minStep is the smallest size from which every size up to the core is reliable (its four directions agree
//   within spreadTolerancePt and it sits on the line); erratic small sizes are reported, not fatal;
// - the line (slope + offset) is fitted by least squares over minStep..linearMax, where linearMax is the
//   largest size the line still fits; maxStep = min(linearMax, maxStepCap).

import { reportDisplacement, type BleCalibration, type BleGainModel } from './pointer-planner.js';

/** Axis-only sweep: `count` reports of `s` units moved the pointer `movedPt` points in total (signed along s). */
export interface AxisSample {
    s: number;
    count: number;
    movedPt: number;
    /** Which axis (for the per-direction consistency check). Default 'x'. */
    axis?: 'x' | 'y';
}

/** Diagonal sweep: `count` reports (dx, dy) moved the pointer (x, y) points in total. */
export interface DiagonalSample {
    dx: number;
    dy: number;
    count: number;
    moved: { x: number; y: number };
}

export interface AxisRow {
    s: number;
    /** Pooled points per report over all directions. */
    perReportPt: number;
    /** Points per report per direction ("+x", "-x", "+y", "-y"). */
    directions: Record<string, number>;
    /** Largest minus smallest direction, points. */
    spreadPt: number;
    /** perReportPt minus the fitted line. */
    residualPt: number;
    /** Directions agree and the size sits on the line. */
    reliable: boolean;
    /** Inside minStep..linearMax. */
    linear: boolean;
}

export interface AxisFit {
    /** Points lost per report (the line's intercept, negated). */
    offsetPt: number;
    /** Points per unit (the line's slope). */
    slope: number;
    minStep: number;
    /** Largest |s| the line still fits. */
    linearMax: number;
    /** min(linearMax, maxStepCap). */
    maxStep: number;
    /** RMS residual over minStep..linearMax, points. */
    rmsPt: number;
    table: AxisRow[];
}

export interface FitOptions {
    /** Largest residual against the line still counted as linear, points. Default 0.35. */
    tolerancePt?: number;
    /** Largest disagreement between directions of one size still counted as reliable, points. Default 0.35. */
    spreadTolerancePt?: number;
    /** The sizes that must be linear. Default [8, 20]. */
    core?: readonly [number, number];
    /** Upper bound for maxStep. Default 24. */
    maxStepCap?: number;
}

/** Per-report displacement for each |s| (all directions pooled by total count), with the per-direction values. */
export function perReport(samples: readonly AxisSample[]): Array<{ s: number; perReportPt: number; directions: Record<string, number> }> {
    const pooled = new Map<number, { moved: number; count: number; directions: Map<string, { moved: number; count: number }> }>();
    for (const sample of samples) {
        if (sample.count <= 0 || sample.s === 0) continue;
        const key = Math.abs(sample.s);
        const entry = pooled.get(key) ?? { moved: 0, count: 0, directions: new Map() };
        entry.moved += Math.abs(sample.movedPt);
        entry.count += sample.count;
        const direction = `${sample.s > 0 ? '+' : '-'}${sample.axis ?? 'x'}`;
        const d = entry.directions.get(direction) ?? { moved: 0, count: 0 };
        d.moved += Math.abs(sample.movedPt);
        d.count += sample.count;
        entry.directions.set(direction, d);
        pooled.set(key, entry);
    }
    return [...pooled.entries()].sort((a, b) => a[0] - b[0]).map(([s, { moved, count, directions }]) => ({
        s,
        perReportPt: moved / count,
        directions: Object.fromEntries([...directions.entries()].map(([k, v]) => [k, v.moved / v.count])),
    }));
}

const mean = (values: readonly number[]) => values.reduce((sum, v) => sum + v, 0) / values.length;

/** Least-squares line m = slope * s - offset. */
function fitLine(points: ReadonlyArray<{ s: number; perReportPt: number }>): { slope: number; offset: number } {
    const sMean = mean(points.map((p) => p.s));
    const mMean = mean(points.map((p) => p.perReportPt));
    const den = points.reduce((sum, p) => sum + (p.s - sMean) ** 2, 0);
    const slope = den > 0 ? points.reduce((sum, p) => sum + (p.s - sMean) * (p.perReportPt - mMean), 0) / den : 1;
    return { slope, offset: slope * sMean - mMean };
}

export function fitAxis(samples: readonly AxisSample[], options: FitOptions = {}): AxisFit {
    const tolerance = options.tolerancePt ?? 0.35;
    const spreadTolerance = options.spreadTolerancePt ?? 0.35;
    const [coreLow, coreHigh] = options.core ?? [8, 20];
    const cap = options.maxStepCap ?? 24;
    const rows = perReport(samples).map((p) => {
        const values = Object.values(p.directions);
        return { ...p, spreadPt: Math.max(...values) - Math.min(...values) };
    });
    const core = rows.filter((r) => r.s >= coreLow && r.s <= coreHigh);
    if (core.length < 3) throw new Error(`need axis measurements for at least 3 report sizes in ${coreLow}..${coreHigh} units`);
    let line = fitLine(core);
    const residual = (r: { s: number; perReportPt: number }) => r.perReportPt - (line.slope * r.s - line.offset);
    const badCore = core.filter((r) => r.spreadPt > spreadTolerance || Math.abs(residual(r)) > tolerance);
    if (badCore.length || Math.abs(line.slope - 1) > 0.25) {
        throw new Error(`no linear range: ${coreLow}..${coreHigh} units must be linear and agree in all directions, but `
            + `${badCore.map((r) => `${r.s}u (spread ${r.spreadPt.toFixed(2)}, off the line by ${residual(r).toFixed(2)} pt)`).join(', ') || `the slope is ${line.slope.toFixed(2)} pt/unit`}`
            + ' (is pointer acceleration on, or the pointer mis-detected?)');
    }
    const fits = (r: (typeof rows)[number]) => r.spreadPt <= spreadTolerance && Math.abs(residual(r)) <= tolerance;
    // Smallest reliable size: walk down from the core while every size agrees with itself and with the line.
    let minStep = core[0]!.s;
    for (const row of rows.filter((r) => r.s < coreLow).reverse()) {
        if (!fits(row)) break;
        minStep = row.s;
    }
    // Largest size the line still fits: extend upward one size at a time, refitting over everything kept.
    let linearMax = core.at(-1)!.s;
    for (const row of rows.filter((r) => r.s > coreHigh)) {
        const candidate = rows.filter((r) => r.s >= minStep && r.s <= row.s);
        const previous = line;
        line = fitLine(candidate);
        if (!candidate.every((r) => Math.abs(residual(r)) <= tolerance)) {
            line = previous;
            break;
        }
        linearMax = row.s;
    }
    const linear = rows.filter((r) => r.s >= minStep && r.s <= linearMax);
    line = fitLine(linear);
    const rmsPt = Math.sqrt(mean(linear.map((r) => residual(r) ** 2)));
    const minLegal = Math.floor(line.offset / line.slope) + 1;
    minStep = Math.max(minStep, minLegal);
    const maxStep = Math.min(127, cap, linearMax);
    const table = rows.map((r) => ({
        ...r,
        residualPt: residual(r),
        reliable: fits(r),
        linear: r.s >= minStep && r.s <= linearMax,
    }));
    return { offsetPt: line.offset, slope: line.slope, minStep, linearMax, maxStep, rmsPt, table };
}

export interface GainModelFit {
    gainModel: BleGainModel;
    /** RMS per-report component residual of each model on the diagonal samples, points. */
    rmsPt: Record<BleGainModel, number>;
}

/** Which diagonal model predicts the measured diagonal reports better, given the axis fit's line. */
export function fitGainModel(
    axis: { offsetPt: number; slope?: number },
    samples: readonly DiagonalSample[],
    range: { minStep: number; maxStep: number },
): GainModelFit {
    const rms = (model: BleGainModel) => {
        const cal: BleCalibration = {
            offsetPt: axis.offsetPt, gainPerUnit: axis.slope ?? 1, maxStep: range.maxStep, minStep: range.minStep, homeX: 0, homeY: 0, gainModel: model,
        };
        const errors: number[] = [];
        for (const sample of samples) {
            if (sample.count <= 0) continue;
            const predicted = reportDisplacement(cal, sample.dx, sample.dy);
            errors.push((sample.moved.x / sample.count - predicted.x) ** 2, (sample.moved.y / sample.count - predicted.y) ** 2);
        }
        return errors.length ? Math.sqrt(mean(errors)) : Number.NaN;
    };
    const rmsPt = { vector: rms('vector'), axis: rms('axis') };
    if (Number.isNaN(rmsPt.vector)) throw new Error('need at least one diagonal measurement');
    return { gainModel: rmsPt.axis < rmsPt.vector ? 'axis' : 'vector', rmsPt };
}

/** Diagonal report sizes to measure: both components >= minStep, vector length <= maxStep. */
export function diagonalSizes(range: { minStep: number; maxStep: number }): number[] {
    const sizes: number[] = [];
    for (let s = range.minStep; Math.hypot(s, s) <= range.maxStep; s += 2) sizes.push(s);
    return sizes;
}

/** Rounded calibration from the fits and the measured home corner. */
/** planGain / restBonusPt are not part of it: they come from npm run ble:gain-probe -- --write. */
export function buildCalibration(axis: AxisFit, gain: GainModelFit, home: { x: number; y: number }): Required<Omit<BleCalibration, 'planGain' | 'restBonusPt'>> {
    const round = (v: number, digits = 2) => Math.round(v * 10 ** digits) / 10 ** digits;
    return {
        offsetPt: round(axis.offsetPt),
        gainPerUnit: round(axis.slope, 3),
        maxStep: axis.maxStep,
        minStep: axis.minStep,
        homeX: round(home.x),
        homeY: round(home.y),
        gainModel: gain.gainModel,
    };
}
