// Pure analysis for npm run ble:gain-probe (gain-probe.ts): compares measured pointer displacements with the
// calibrated model, so the probe's numbers are testable without a phone.

import type { Point } from '../humanize.js';
import { reportDisplacement, type BleCalibration } from './pointer-planner.js';

export interface GainComparison {
    /** Measured movement per report, points. */
    perReport: Point;
    /** The model's movement per report, points. */
    predicted: Point;
    /** Measured / predicted, along the predicted direction (1 = the model is right, < 1 = iOS moved less). */
    ratio: number;
    /** Measured movement across the predicted direction, per report, points. */
    perpendicularPt: number;
}

/** `count` reports (dx, dy) moved the pointer `moved` points in total: how does that compare with the model? */
export function compareReports(calibration: BleCalibration, dx: number, dy: number, count: number, moved: Point): GainComparison {
    const predicted = reportDisplacement(calibration, dx, dy);
    const perReport = { x: moved.x / count, y: moved.y / count };
    return { perReport, predicted, ...projection(perReport, predicted) };
}

/** A whole planned move: measured displacement vs the plan's predicted displacement. */
export function compareMove(planned: Point, measured: Point): { ratio: number; perpendicularPt: number; shortfallPt: number } {
    const p = projection(measured, planned);
    const length = Math.hypot(planned.x, planned.y);
    return { ...p, shortfallPt: length - p.ratio * length };
}

function projection(measured: Point, predicted: Point): { ratio: number; perpendicularPt: number } {
    const length = Math.hypot(predicted.x, predicted.y);
    if (length === 0) return { ratio: Number.NaN, perpendicularPt: Math.hypot(measured.x, measured.y) };
    const ux = predicted.x / length;
    const uy = predicted.y / length;
    const along = measured.x * ux + measured.y * uy;
    return { ratio: along / length, perpendicularPt: Math.abs(-measured.x * uy + measured.y * ux) };
}

/**
 * Bursts of k identical reports after a rest: along = perReport * k - lossPt (least squares). A clearly positive
 * lossPt means iOS swallows part of the first reports after the pointer has been still (start loss).
 */
export function fitStartLoss(samples: ReadonlyArray<{ k: number; alongPt: number }>): { perReportPt: number; lossPt: number } {
    if (samples.length < 2) throw new Error('need bursts of at least 2 lengths');
    const kMean = samples.reduce((sum, s) => sum + s.k, 0) / samples.length;
    const aMean = samples.reduce((sum, s) => sum + s.alongPt, 0) / samples.length;
    const den = samples.reduce((sum, s) => sum + (s.k - kMean) ** 2, 0);
    if (den === 0) throw new Error('need bursts of at least 2 lengths');
    const perReportPt = samples.reduce((sum, s) => sum + (s.k - kMean) * (s.alongPt - aMean), 0) / den;
    return { perReportPt, lossPt: perReportPt * kMean - aMean };
}

/** Mean and spread of ratios, for the summary lines. */
export function summarize(values: readonly number[]): { mean: number; min: number; max: number; n: number } {
    const finite = values.filter(Number.isFinite);
    if (!finite.length) return { mean: Number.NaN, min: Number.NaN, max: Number.NaN, n: 0 };
    return { mean: finite.reduce((a, b) => a + b, 0) / finite.length, min: Math.min(...finite), max: Math.max(...finite), n: finite.length };
}

/**
 * planGain / restBonusPt from a probe run, for ble:gain-probe --write.
 * - restBonusPt: mean extra movement of single-report bursts after rest over the model (>= 2 samples).
 * - planGain: current planGain x mean(measured / planned) over planner moves (>= 4), where each measured length
 *   first has the change in rest bonus removed (the moves were planned with the old bonus on their first report).
 */
export function gainCorrections(
    calibration: { planGain?: number; restBonusPt?: number },
    moves: ReadonlyArray<{ planned?: Point; ratio?: number }>,
    rest: ReadonlyArray<{ k?: number; bonusPt?: number }>,
): { planGain?: number; restBonusPt?: number; moveSamples: number; restSamples: number } {
    const singles = rest.filter((r) => r.k === 1 && typeof r.bonusPt === 'number').map((r) => r.bonusPt!);
    const restBonusPt = singles.length >= 2 ? Math.max(0, singles.reduce((a, b) => a + b, 0) / singles.length) : undefined;
    const oldBonus = calibration.restBonusPt ?? 0;
    const bonusChange = (restBonusPt ?? oldBonus) - oldBonus;
    const ratios = moves.filter((m) => m.planned && typeof m.ratio === 'number').map((m) => {
        const length = Math.hypot(m.planned!.x, m.planned!.y);
        return (m.ratio! * length - bonusChange) / length;
    });
    const planGain = ratios.length >= 4 ? (calibration.planGain ?? 1) * (ratios.reduce((a, b) => a + b, 0) / ratios.length) : undefined;
    return { ...(planGain !== undefined ? { planGain } : {}), ...(restBonusPt !== undefined ? { restBonusPt } : {}), moveSamples: ratios.length, restSamples: singles.length };
}
