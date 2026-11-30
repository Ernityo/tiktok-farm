// Pure fitting for npm run ble:calibrate (calibrate.ts): turns measured pointer displacements into a
// BleCalibration { offsetPt, maxStep, minStep, gainModel } (homeX / homeY are measured directly).
//
// Model (pointer-planner.ts header): one report of s units on one axis moves s - offsetPt points, for
// minStep <= s <= the end of the linear range. Diagonal reports follow either the 'vector' model (the offset
// applies to the report's length) or the 'axis' model (to each component); the better fit is kept.

import { reportDisplacement, type BleCalibration, type BleGainModel } from './pointer-planner.js';

/** Axis-only sweep: `count` reports of `s` units moved the pointer `movedPt` points in total (signed along s). */
export interface AxisSample {
    s: number;
    count: number;
    movedPt: number;
}

/** Diagonal sweep: `count` reports (dx, dy) moved the pointer (x, y) points in total. */
export interface DiagonalSample {
    dx: number;
    dy: number;
    count: number;
    moved: { x: number; y: number };
}

export interface AxisFit {
    offsetPt: number;
    /** Largest |s| measured inside the linear range. */
    linearMax: number;
    /** linearMax minus the safety margin. */
    maxStep: number;
    minStep: number;
    /** Free-slope fit over the linear range: points per unit (1 when the model holds). */
    slope: number;
    /** RMS per-report residual of the fixed-slope model over the linear range, points. */
    rmsPt: number;
    /** Per |s|: measured points per report and residual against s - offsetPt. */
    table: Array<{ s: number; perReportPt: number; residualPt: number; linear: boolean }>;
}

export interface FitOptions {
    /** Largest per-report residual still counted as linear, points. Default 0.35. */
    tolerancePt?: number;
    /** maxStep = linearMax - marginUnits. Default 2 (the 11 Pro Max: linear to 24, maxStep 22). */
    marginUnits?: number;
}

/** Per-report displacement for each |s| (samples of the same |s|, both directions, pooled by total count). */
export function perReport(samples: readonly AxisSample[]): Array<{ s: number; perReportPt: number }> {
    const pooled = new Map<number, { moved: number; count: number }>();
    for (const sample of samples) {
        if (sample.count <= 0 || sample.s === 0) continue;
        const key = Math.abs(sample.s);
        const entry = pooled.get(key) ?? { moved: 0, count: 0 };
        entry.moved += Math.abs(sample.movedPt);
        entry.count += sample.count;
        pooled.set(key, entry);
    }
    return [...pooled.entries()].sort((a, b) => a[0] - b[0]).map(([s, { moved, count }]) => ({ s, perReportPt: moved / count }));
}

const mean = (values: readonly number[]) => values.reduce((sum, v) => sum + v, 0) / values.length;

/**
 * Fit offsetPt (slope fixed at 1) over the longest run of |s| values, starting at the smallest one that fits,
 * where every residual stays within tolerancePt. Needs at least 3 linear |s| values.
 */
export function fitAxis(samples: readonly AxisSample[], options: FitOptions = {}): AxisFit {
    const tolerance = options.tolerancePt ?? 0.35;
    const margin = options.marginUnits ?? 2;
    const points = perReport(samples);
    if (points.length < 3) throw new Error('need axis measurements for at least 3 report sizes');
    let best: { from: number; to: number; offset: number } | undefined;
    for (let from = 0; from < points.length; from += 1) {
        for (let to = from + 2; to < points.length; to += 1) {
            const run = points.slice(from, to + 1);
            const offset = mean(run.map((p) => p.s - p.perReportPt));
            if (!run.every((p) => Math.abs(p.perReportPt - (p.s - offset)) <= tolerance)) break;
            if (!best || to - from > best.to - best.from) best = { from, to, offset };
        }
    }
    if (!best) throw new Error('no linear range found: the measured moves do not follow s - offset (is the pointer acceleration on, or the pointer mis-detected?)');
    const run = points.slice(best.from, best.to + 1);
    const offsetPt = best.offset;
    const residual = (p: { s: number; perReportPt: number }) => p.perReportPt - (p.s - offsetPt);
    const rmsPt = Math.sqrt(mean(run.map((p) => residual(p) ** 2)));
    const sMean = mean(run.map((p) => p.s));
    const mMean = mean(run.map((p) => p.perReportPt));
    const slope = run.reduce((sum, p) => sum + (p.s - sMean) * (p.perReportPt - mMean), 0)
        / run.reduce((sum, p) => sum + (p.s - sMean) ** 2, 0);
    // A real linear range spans at least ~8 units (4..24 on the 11 Pro Max); a short straight-looking stretch
    // of an accelerated curve does not count.
    if (run.length < 4 || run.at(-1)!.s - run[0]!.s < 8 || Math.abs(slope - 1) > 0.1) {
        throw new Error(`no linear range found: best run ${run[0]!.s}..${run.at(-1)!.s} units, ${slope.toFixed(2)} pt per unit (is pointer acceleration on, or the pointer mis-detected?)`);
    }
    const linearMax = run.at(-1)!.s;
    let minStep = Math.max(run[0]!.s, Math.floor(offsetPt) + 1);
    const maxStep = Math.min(127, linearMax - margin);
    if (maxStep <= minStep) minStep = Math.max(Math.floor(offsetPt) + 1, maxStep - 1);
    const table = points.map((p) => ({ s: p.s, perReportPt: p.perReportPt, residualPt: residual(p), linear: p.s >= run[0]!.s && p.s <= linearMax }));
    return { offsetPt, linearMax, maxStep, minStep, slope, rmsPt, table };
}

export interface GainModelFit {
    gainModel: BleGainModel;
    /** RMS per-report component residual of each model on the diagonal samples, points. */
    rmsPt: Record<BleGainModel, number>;
}

/** Which diagonal model predicts the measured diagonal reports better, given the axis fit's offset. */
export function fitGainModel(offsetPt: number, samples: readonly DiagonalSample[], range: { minStep: number; maxStep: number }): GainModelFit {
    const rms = (model: BleGainModel) => {
        const cal: BleCalibration = { offsetPt, maxStep: range.maxStep, minStep: range.minStep, homeX: 0, homeY: 0, gainModel: model };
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

/** Rounded calibration from the fits and the measured home corner. */
export function buildCalibration(axis: AxisFit, gain: GainModelFit, home: { x: number; y: number }): Required<BleCalibration> {
    const round = (v: number) => Math.round(v * 100) / 100;
    return {
        offsetPt: round(axis.offsetPt),
        maxStep: axis.maxStep,
        minStep: axis.minStep,
        homeX: round(home.x),
        homeY: round(home.y),
        gainModel: gain.gainModel,
    };
}
