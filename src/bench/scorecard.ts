// The Farm Bench scorecard (docs/farm-bench-plan.md, step 5): pure functions
// over one replay results file (what the phone saw), the farm's own video rows
// (what it meant to do), the finger recordings, and the timings the bench took
// on the Mac. No file or device access here; src/bench/e2e.ts gathers the
// inputs and the report draws the output.
//
// Every check ends as pass, fail, known (a fail this control backend is known
// and expected to have: hardened WDA can't fake the low-level UITouch values),
// info (shown, not gated) or n/a (nothing to judge). Any `fail` fails the run.

import type { ReplayGesture, ReplayResults, ReplaySample } from './replay-results.js';
import { curvature, peakSpeed, radiusSet, radiusVariation, speed, type FingerReference, type FingerSource } from './finger-reference.js';
import { matchFarmTouches, type TouchMatch, type TouchRequest } from './touch-match.js';
import { actionOutcomes, type ActionOutcome, type FarmActions, type ScriptedRunPlan } from './action-plan.js';

export const BACKENDS = ['wda', 'ble', 'coredevice'] as const;
export type Backend = (typeof BACKENDS)[number];

export type CheckStatus = 'pass' | 'fail' | 'known' | 'info' | 'n/a';
export type CheckSection = 'actions' | 'decisions' | 'realism' | 'environment' | 'latency' | 'capture' | 'offline';

export interface Check {
    id: string;
    section: CheckSection;
    label: string;
    /** What was measured, in words. */
    value: string;
    /** What passes, in words. */
    expected: string;
    status: CheckStatus;
    note?: string;
}

/** The pass thresholds for one control backend. All in one place. */
export interface BenchThresholds {
    /** Share of taps that must land in their button. */
    minTapHitRate: number;
    /** Share of swipes that must move replay to another screen. */
    minSwipePageRate: number;
    /**
     * A finger-shaped value passes when the farm's median is inside the finger's range, widened by this
     * share: the 5th-95th percentile for contact radius and tolerance, `middleRange` for swipe speed,
     * swipe curvature and tap down time.
     */
    rangeMargin: number;
    /**
     * The finger quantiles swipe speed, swipe curvature and tap down time are held to (the middle half).
     * The wide 5-95 % range let a farm swipe a third slower and half as curved as the finger pass.
     */
    middleRange: readonly [number, number];
    /** Most samples whose spacing is an exact multiple of 8.333 ms (a synthetic clock); a finger's spacing wobbles. */
    maxCadenceExactShare: number;
    /** Largest share of coalesced touches that repeat the previous one's timestamp. */
    maxCoalescedDuplicateShare: number;
    /** Smallest share of a swipe's moves that come with predicted touches. */
    minPredictedShare: number;
    /** Smallest share of down samples with a non-zero radius tolerance. */
    minToleranceShare: number;
    /**
     * Contact radius changes: the share of touches whose radius differs from the run's most
     * common radius may be at most this far from the finger's own share (absolute).
     */
    radiusVariationMargin: number;
    /** Shortest gap between two actions, and the least variation (coefficient of variation) between gaps. */
    minActionGapMs: number;
    minActionGapCv: number;
    /** 90th percentile of a capture, ms. */
    maxCaptureP90Ms: number;
    /** 90th percentile of the time an action's request takes beyond the touch itself, ms. */
    maxActionOverheadP90Ms: number;
    /** Checks this backend is known to fail: shown as "known, expected" instead of failing the run. */
    expectedFail: readonly string[];
}

/**
 * The low-level UITouch values hardened WDA can't fake (and a BLE finger must get right).
 * `radius-variation` is not one: the finger recordings on the XR stay on one quantized
 * radius (40.11 pt) for every touch, and so does WDA (24.19 pt), so it passes for both;
 * `radius-range` is the check that tells them apart. Add it back here if a finger
 * recording ever shows the finger's radius changing.
 */
export const LOW_LEVEL_TELLS = [
    'radius-range', 'tolerance', 'cadence-exact', 'coalesced-duplicates', 'predicted-share', 'force-shape',
] as const;

const COMMON: Omit<BenchThresholds, 'expectedFail'> = {
    minTapHitRate: 1,
    minSwipePageRate: 1,
    rangeMargin: 0.15,
    middleRange: [0.25, 0.75],
    maxCadenceExactShare: 0.6,
    maxCoalescedDuplicateShare: 0,
    minPredictedShare: 0.3,
    minToleranceShare: 0.95,
    radiusVariationMargin: 0.15,
    minActionGapMs: 150,
    minActionGapCv: 0.15,
    maxCaptureP90Ms: 2000,
    maxActionOverheadP90Ms: 2500,
};

export const BENCH_THRESHOLDS: Record<Backend, BenchThresholds> = {
    // WDA's synthetic touches: fixed contact size, zero tolerance, its own clock.
    // Known; the run still passes. (Accessibility reads are not one: the farm's WDA
    // makes none, the reads seen while typing are iOS's own, see accessibilityReads.)
    wda: { ...COMMON, expectedFail: [...LOW_LEVEL_TELLS] },
    // BLE drives iOS's AssistiveTouch pointer: iOS sees a mouse (1 connected, hover events),
    // gives the touches zero radius tolerance and predicts almost none on swipes. Every
    // request also wakes the pointer, finds it in a frame and glides there (p90 ~5.6 s
    // beyond the touch). Every 11 Pro Max run fails exactly these five (2026-12-03, user's
    // call to mark them known); everything else must pass.
    ble: { ...COMMON, expectedFail: ['tolerance', 'predicted-share', 'mice', 'hover', 'action-latency'] },
    // CoreDevice HID (iOS 27, no WDA): the HID report carries no contact size, so
    // iOS gives every touch a huge fixed radius (median 3335 pt) and zero tolerance.
    // Every SE3 run fails exactly these two (2026-12-02); everything else as BLE.
    coredevice: { ...COMMON, expectedFail: ['radius-range', 'tolerance'] },
};

// ---------------------------------------------------------------------------
// Accessibility reads

/**
 * A read this soon after a change of the text box is iOS's own: typing in Farm Bench's comment box
 * reads the screen's accessibility tree about twice per change, for a person's finger too
 * (10 letters by finger on the XR: 20 reads, none before the first letter; 2026-12-01).
 * Measured: every read came 8–56 ms after its change (XR over WDA and 11 Pro Max over BLE, 42 reads each).
 */
export const TYPING_READ_WINDOW_MS = 250;

export interface AccessibilityReads {
    /** Reads away from any change of the text box: what WDA / XCTest snapshots would add. */
    other: number;
    /** Reads just after a change of the text box (iOS's own). */
    typing: number;
    /** False for results from an older app build, which has the total only: `other` is then the total. */
    timed: boolean;
}

export function accessibilityReads(results: ReplayResults): AccessibilityReads {
    const total = results.counts.accessibilityReads;
    const times = results.accessibilityReadTimes;
    if (!times) return { other: total, typing: 0, timed: false };
    const changes = results.typing.map((change) => change.atMs);
    const typing = times.filter((at) => changes.some((change) => at >= change && at - change <= TYPING_READ_WINDOW_MS)).length;
    // Reads past the app's cap have no time: they count as other.
    return { other: Math.max(total, times.length) - typing, typing, timed: true };
}

function accessibilityReadsCheck(results: ReplayResults): Draft {
    const reads = accessibilityReads(results);
    const base = { id: 'accessibility-reads', section: 'environment' as const, label: 'Accessibility tree reads (not from typing)' };
    const expected = '0 (WDA and XCTest read it; a finger doesn\'t, except iOS\'s own reads at each change of the text box)';
    if (!reads.timed && reads.other > 0 && results.typing.length > 0) {
        return {
            ...base, value: `${reads.other} in all`, expected, pass: undefined,
            note: 'recorded by an older Farm Bench: the reads iOS makes while typing can\'t be set apart',
        };
    }
    return {
        ...base, value: String(reads.other), expected, pass: reads.other === 0,
        ...(reads.typing ? { note: `${reads.typing} more within ${TYPING_READ_WINDOW_MS} ms after a text change (iOS's own, a finger gets them too)` } : {}),
    };
}

// ---------------------------------------------------------------------------
// Small statistics

export function quantile(values: readonly number[], share: number): number | undefined {
    if (!values.length) return undefined;
    const sorted = [...values].sort((a, b) => a - b);
    const position = (sorted.length - 1) * Math.min(1, Math.max(0, share));
    const low = Math.floor(position);
    const high = Math.ceil(position);
    return sorted[low]! + (sorted[high]! - sorted[low]!) * (position - low);
}

export const median = (values: readonly number[]) => quantile(values, 0.5);

export function mean(values: readonly number[]): number | undefined {
    return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : undefined;
}

export function coefficientOfVariation(values: readonly number[]): number | undefined {
    const average = mean(values);
    if (average === undefined || values.length < 2 || average === 0) return undefined;
    const variance = values.reduce((sum, value) => sum + (value - average) ** 2, 0) / (values.length - 1);
    return Math.sqrt(variance) / Math.abs(average);
}

export interface Distribution { n: number; min?: number; p5?: number; q25?: number; median?: number; q75?: number; p95?: number; max?: number; distinct: number }

export function distribution(values: readonly number[]): Distribution {
    return {
        n: values.length,
        distinct: new Set(values.map((value) => Math.round(value * 1000) / 1000)).size,
        ...(values.length ? {
            min: Math.min(...values), p5: quantile(values, 0.05), q25: quantile(values, 0.25), median: quantile(values, 0.5),
            q75: quantile(values, 0.75), p95: quantile(values, 0.95), max: Math.max(...values),
        } : {}),
    };
}

const round = (value: number, digits: number) => Number(value.toFixed(digits));
const fmt = (value: number | undefined, digits = 1) => (value === undefined ? '–' : value.toFixed(digits));
const pct = (share: number | undefined) => (share === undefined ? '–' : `${Math.round(share * 100)}%`);

// ---------------------------------------------------------------------------
// Actions: taps, swipes, typing

export interface TapScore {
    gesture: number;
    kind: string;
    screenId: string;
    at: { x: number; y: number };
    control?: string;
    hit: boolean;
    /** Points from the tap to the button's edge (0 for a hit). */
    missDistancePt?: number;
    centreDistancePt?: number;
    /** What replay did (a control's link, tapPast, ...). */
    action?: string;
}

/**
 * Every single tap. A tap counts as a hit when it landed in a button, or when
 * replay acted on it without one (tapping past a one-off prompt anywhere).
 * Double taps are scored through their two taps.
 */
export function scoreTaps(results: ReplayResults): TapScore[] {
    return results.gestures.filter((gesture) => gesture.kind === 'tap' && gesture.fingers === 1).map((gesture) => ({
        gesture: gesture.index,
        kind: gesture.kind,
        screenId: gesture.screenId,
        at: gesture.end,
        ...(gesture.match ? { control: gesture.match.control, missDistancePt: gesture.match.missDistancePt, centreDistancePt: gesture.match.centreDistancePt } : {}),
        hit: gesture.match ? gesture.match.hit : gesture.action !== undefined,
        ...(gesture.action ? { action: gesture.action.name } : {}),
    }));
}

export interface SwipeScore {
    gesture: number;
    kind: string;
    screenId: string;
    from: { x: number; y: number };
    to: { x: number; y: number };
    durationMs: number;
    /** Straight distance first → last point of the first finger (pt). */
    distancePt: number;
    /** distancePt / durationMs (pt/ms), the fastest stretch (peakSpeed) and the curvature, as the realism checks measure them. */
    speed?: number;
    peakSpeed?: number;
    curvature: number;
    /** Replay moved on (or reached the end of the scenario). */
    paged: boolean;
    action?: string;
    target?: string;
}

/** Points of the gesture's first finger, in order (coalesced touches included when there are any). */
export function fingerPath(gesture: ReplayGesture): Array<{ x: number; y: number; tMs: number; timestamp: number }> {
    const points: Array<{ x: number; y: number; tMs: number; timestamp: number }> = [];
    for (const sample of gesture.samples.filter((entry) => entry.finger === 0)) {
        const subs = sample.coalesced.length ? sample.coalesced : [sample];
        for (const sub of subs) points.push({ x: sub.preciseX, y: sub.preciseY, tMs: sub.tMs, timestamp: sub.timestamp });
    }
    return points;
}

const SWIPE_KINDS = new Set(['swipe_up', 'swipe_down', 'swipe_side']);

/** Every swipe, and the farm's moves replay didn't read as a swipe (kind `other`, one finger, long). */
export function scoreSwipes(results: ReplayResults): SwipeScore[] {
    return results.gestures
        .filter((gesture) => gesture.fingers === 1 && (SWIPE_KINDS.has(gesture.kind)
            || (gesture.kind === 'other' && Math.hypot(gesture.end.x - gesture.start.x, gesture.end.y - gesture.start.y) >= 30)))
        .map((gesture) => {
            const path = fingerPath(gesture);
            const v = speed(path, gesture.durationMs);
            const peak = peakSpeed(path);
            return {
                gesture: gesture.index,
                kind: gesture.kind,
                screenId: gesture.screenId,
                from: gesture.start,
                to: gesture.end,
                durationMs: gesture.durationMs,
                distancePt: path.length >= 2 ? Math.hypot(path.at(-1)!.x - path[0]!.x, path.at(-1)!.y - path[0]!.y) : 0,
                ...(v !== undefined ? { speed: v } : {}),
                ...(peak !== undefined ? { peakSpeed: peak } : {}),
                curvature: curvature(path),
                paged: SWIPE_KINDS.has(gesture.kind) && gesture.action !== undefined,
                ...(gesture.action ? { action: gesture.action.name } : {}),
                ...(gesture.action?.target ? { target: gesture.action.target } : {}),
            };
        });
}

/** One comment the farm typed. */
export interface TypingScore {
    /** The farm's video row. */
    video: number;
    intended: string;
    /** What the text box held at the end; undefined when nothing reached it. */
    typed?: string;
    screenId?: string;
    exact: boolean;
}

/** Typing changes grouped into one stretch per comment box (a new screen or a 15 s pause starts the next). */
export function typingSessions(results: ReplayResults): Array<{ screenId: string; text: string }> {
    const sessions: Array<{ screenId: string; text: string; lastAt: number }> = [];
    for (const change of results.typing) {
        const last = sessions.at(-1);
        if (last && last.screenId === change.screenId && change.atMs - last.lastAt < 15_000) {
            last.text = change.text;
            last.lastAt = change.atMs;
        } else {
            sessions.push({ screenId: change.screenId, text: change.text, lastAt: change.atMs });
        }
    }
    return sessions.filter((session) => session.text.length > 0).map(({ screenId, text }) => ({ screenId, text }));
}

/** The farm's comments, in order, against what reached the text boxes, in order. */
export function scoreTyping(results: ReplayResults, rows: readonly FarmRow[]): TypingScore[] {
    const sessions = typingSessions(results);
    return rows.filter((row) => row.comment !== undefined).map((row, index) => {
        const session = sessions[index];
        return {
            video: row.video,
            intended: row.comment!,
            ...(session ? { typed: session.text, screenId: session.screenId } : {}),
            exact: session?.text === row.comment,
        };
    });
}

// ---------------------------------------------------------------------------
// Decisions: what the farm did on each video vs the screen's label

/** One of the farm's video rows (decisions.jsonl), reduced to what the scorecard needs. */
export interface FarmRow {
    video: number;
    /** The scenario screen its frame shows (fingerprint match); undefined when none matched. */
    screenId?: string;
    /** 'watch' (judged by the model or the script), 'skip-ad', 'skip-shop', 'skip-card', 'skip-foreign', 'model-error', ... */
    decision: string;
    /** The comment the farm meant to type. */
    comment?: string;
    /** The frame's capture time, ms. */
    grabMs?: number;
    /** What the farm did on it (liked, saved, followed, commented). */
    done?: FarmActions;
}

/** The farm's decision on a row, in the bench's words. */
export function farmDecision(row: { auto?: unknown; decision?: unknown }): string {
    const auto = typeof row.auto === 'string' ? row.auto : undefined;
    if (auto === 'model-error') return 'model-error';
    if (auto) return `skip-${auto}`;
    const by = row.decision && typeof row.decision === 'object' ? (row.decision as { by?: unknown }).by : undefined;
    return by === 'model-error' ? 'model-error' : 'watch';
}

export interface DecisionScore {
    video: number;
    screenId?: string;
    expected?: string;
    got: string;
    pass: boolean;
}

/** Each row against its screen's labelled decision (no label = the model decides = 'watch'). Unmatched rows aren't judged. */
export function scoreDecisions(rows: readonly FarmRow[], labels: ReadonlyMap<string, string | undefined>): DecisionScore[] {
    return rows.map((row) => {
        if (!row.screenId) return { video: row.video, got: row.decision, pass: true };
        const expected = labels.get(row.screenId) ?? 'watch';
        return { video: row.video, screenId: row.screenId, expected, got: row.decision, pass: expected === row.decision };
    });
}

// ---------------------------------------------------------------------------
// Touch realism

export interface TouchStats {
    gestures: number;
    radius: number[];
    tolerance: number[];
    force: number[];
    touchTypes: string[];
    tapDownMs: number[];
    swipeSpeed: number[];
    swipeCurvature: number[];
    sampleDtMs: number[];
    /** Per touch: its first finger's distinct contact radii while down (0.01 pt). */
    touchRadiusSets: number[][];
    /** Per swipe: duration (ms) and straight distance of the first finger (pt). */
    swipeDurationMs: number[];
    swipeDistance: number[];
    swipePeakSpeed: number[];
    /** Coalesced touches, and how many repeat the previous one's timestamp. */
    coalesced: number;
    coalescedDuplicates: number;
    /** Moves of a swipe, and how many came with predicted touches. */
    moves: number;
    movesWithPredicted: number;
    /** Gaps between the end of one action and the start of the next, ms. */
    gapsMs: number[];
}

const isDown = (sample: ReplaySample) => sample.phase === 'began' || sample.phase === 'moved' || sample.phase === 'stationary';

/** The farm's touches as the phone saw them, flattened for comparisons. */
export function touchStats(results: ReplayResults): TouchStats {
    const stats: TouchStats = {
        gestures: 0, radius: [], tolerance: [], force: [], touchTypes: [], tapDownMs: [], swipeSpeed: [], swipeCurvature: [], sampleDtMs: [],
        touchRadiusSets: [], swipeDurationMs: [], swipeDistance: [], swipePeakSpeed: [], coalesced: 0, coalescedDuplicates: 0, moves: 0, movesWithPredicted: 0, gapsMs: [],
    };
    // A double tap is also saved as its two taps: count those.
    const gestures = results.gestures.filter((gesture) => gesture.kind !== 'double_tap');
    stats.gestures = gestures.length;
    for (const gesture of gestures) {
        for (const sample of gesture.samples) {
            if (isDown(sample)) {
                if (sample.radius > 0) stats.radius.push(sample.radius);
                stats.tolerance.push(sample.radiusTolerance);
                if (sample.force !== undefined) stats.force.push(sample.force);
                stats.touchTypes.push(sample.type);
            }
        }
        // The first finger only, as in the finger reference.
        const radii = radiusSet(gesture.samples.filter((sample) => sample.finger === 0 && isDown(sample)).map((sample) => sample.radius));
        if (radii.length) stats.touchRadiusSets.push(radii);
        if (gesture.kind === 'tap') stats.tapDownMs.push(gesture.durationMs);
        const path = fingerPath(gesture);
        if (SWIPE_KINDS.has(gesture.kind)) {
            const v = speed(path, gesture.durationMs);
            if (v !== undefined) stats.swipeSpeed.push(v);
            stats.swipeCurvature.push(curvature(path));
            stats.swipeDurationMs.push(gesture.durationMs);
            if (path.length >= 2) stats.swipeDistance.push(Math.hypot(path.at(-1)!.x - path[0]!.x, path.at(-1)!.y - path[0]!.y));
            const peak = peakSpeed(path);
            if (peak !== undefined) stats.swipePeakSpeed.push(peak);
            const moves = gesture.samples.filter((sample) => sample.finger === 0 && sample.phase === 'moved');
            stats.moves += moves.length;
            stats.movesWithPredicted += moves.filter((sample) => sample.predicted.length > 0).length;
        }
        let previous: number | undefined;
        for (const point of path) {
            if (previous !== undefined) {
                const dt = (point.timestamp - previous) * 1000;
                if (dt > 0) stats.sampleDtMs.push(dt);
            }
            previous = point.timestamp;
        }
        let lastCoalesced: number | undefined;
        for (const sample of gesture.samples.filter((entry) => entry.finger === 0)) {
            for (const sub of sample.coalesced) {
                stats.coalesced += 1;
                if (lastCoalesced !== undefined && sub.timestamp === lastCoalesced) stats.coalescedDuplicates += 1;
                lastCoalesced = sub.timestamp;
            }
        }
    }
    const ordered = [...gestures].sort((a, b) => a.startedAtMs - b.startedAtMs);
    for (let index = 1; index < ordered.length; index++) {
        const before = ordered[index - 1]!;
        stats.gapsMs.push(ordered[index]!.startedAtMs - (before.startedAtMs + before.durationMs));
    }
    return stats;
}

/** The 120 Hz digitiser period. */
export const CADENCE_MS = 1000 / 120;

/** Share of spacings that are an exact multiple of 8.333 ms (within 0.02 ms). */
export function exactCadenceShare(dts: readonly number[]): number | undefined {
    if (!dts.length) return undefined;
    const exact = dts.filter((dt) => {
        const steps = Math.round(dt / CADENCE_MS);
        return steps >= 1 && Math.abs(dt - steps * CADENCE_MS) < 0.02;
    }).length;
    return exact / dts.length;
}

/** The wide finger range: 5th-95th percentile. */
export const WIDE_RANGE = [0.05, 0.95] as const;

/**
 * Whether `value` sits between the reference's `quantiles` (default 5th-95th percentile),
 * widened by `margin`; undefined when either side is empty. `from`/`to` are the unwidened quantiles.
 */
export function inFingerRange(
    value: number | undefined, reference: readonly number[], margin: number, quantiles: readonly [number, number] = WIDE_RANGE,
): { pass: boolean; low: number; high: number; from: number; to: number } | undefined {
    if (value === undefined || !reference.length) return undefined;
    const from = quantile(reference, quantiles[0])!;
    const to = quantile(reference, quantiles[1])!;
    const low = from * (1 - margin);
    const high = to * (1 + margin);
    return { pass: value >= low && value <= high, low, high, from, to };
}

interface Draft { id: string; section: CheckSection; label: string; value: string; expected: string; pass: boolean | undefined; info?: boolean; note?: string }

/** pass/fail → the final status, given what this backend is known to fail. */
export function finishCheck(draft: Draft, thresholds: BenchThresholds): Check {
    let status: CheckStatus;
    if (draft.info) status = 'info';
    else if (draft.pass === undefined) status = 'n/a';
    else if (draft.pass) status = 'pass';
    else status = thresholds.expectedFail.includes(draft.id) ? 'known' : 'fail';
    return {
        id: draft.id, section: draft.section, label: draft.label, value: draft.value, expected: draft.expected, status,
        ...(status === 'known' ? { note: `known, expected for this backend${draft.note ? `; ${draft.note}` : ''}` } : draft.note ? { note: draft.note } : {}),
    };
}

/** Fewest farm touches the radius variation check needs. */
export const MIN_RADIUS_VARIATION_TOUCHES = 4;

/**
 * Contact radius changes, measured against the finger: the share of the farm's touches
 * whose radius differs from the run's most common radius, next to the same share for
 * the finger recordings. n/a without a finger reference or with too few touches.
 */
export function radiusVariationCheck(stats: Pick<TouchStats, 'touchRadiusSets'>, reference: Pick<FingerReference, 'touchRadiusSets'>, thresholds: Pick<BenchThresholds, 'radiusVariationMargin'>): Draft {
    const farm = radiusVariation(stats.touchRadiusSets);
    const finger = radiusVariation(reference.touchRadiusSets);
    const margin = thresholds.radiusVariationMargin;
    return {
        id: 'radius-variation', section: 'realism', label: 'Contact radius changes (vs finger)',
        value: farm ? `${pct(farm.share)} of ${farm.touches} touches differ from the most common ${farm.mode.toFixed(2)} pt` : 'no touches with a radius',
        expected: finger
            ? `within ${Math.round(margin * 100)} points of the finger's ${pct(finger.share)} (${finger.differing} of ${finger.touches} touches differ from its ${finger.mode.toFixed(2)} pt)`
            : 'no finger recording',
        pass: farm && finger && farm.touches >= MIN_RADIUS_VARIATION_TOUCHES ? Math.abs(farm.share - finger.share) <= margin + 1e-9 : undefined,
    };
}

/** The touch realism checks. */
export function realismChecks(stats: TouchStats, reference: FingerReference, thresholds: BenchThresholds): Draft[] {
    const m = thresholds.rangeMargin;
    const ranged = (id: string, label: string, values: number[], ref: number[], unit: string, digits = 1, quantiles: readonly [number, number] = WIDE_RANGE): Draft => {
        const value = median(values);
        const range = inFingerRange(value, ref, m, quantiles);
        const u = unit ? ` ${unit}` : '';
        const share = (q: number) => Math.round(q * 100);
        return {
            id, section: 'realism', label,
            value: `median ${fmt(value, digits)}${u} (n=${values.length})`,
            expected: !range
                ? 'no finger recording'
                : quantiles === WIDE_RANGE
                    ? `finger ${fmt(range.low, digits)}–${fmt(range.high, digits)}${u}`
                    : `finger ${share(quantiles[0])}–${share(quantiles[1])} % ${fmt(range.from, digits)}–${fmt(range.to, digits)}${u}, ±${share(m)} %: ${fmt(range.low, digits)}–${fmt(range.high, digits)}${u}`,
            pass: range?.pass,
        };
    };
    const middle = thresholds.middleRange;
    const drafts: Draft[] = [];
    drafts.push(ranged('radius-range', 'Contact radius', stats.radius, reference.radius, 'pt', 2));
    drafts.push(radiusVariationCheck(stats, reference, thresholds));
    const tolerated = stats.tolerance.filter((value) => value > 0).length;
    const toleranceShare = stats.tolerance.length ? tolerated / stats.tolerance.length : undefined;
    const toleranceRange = inFingerRange(median(stats.tolerance), reference.tolerance, m);
    drafts.push({
        id: 'tolerance', section: 'realism', label: 'Radius tolerance',
        value: `${pct(toleranceShare)} non-zero, median ${fmt(median(stats.tolerance), 2)}`,
        expected: `≥ ${pct(thresholds.minToleranceShare)} non-zero${toleranceRange ? `, median ${fmt(toleranceRange.low, 2)}–${fmt(toleranceRange.high, 2)}` : ''}`,
        pass: toleranceShare === undefined ? undefined : toleranceShare >= thresholds.minToleranceShare && (toleranceRange?.pass ?? true),
    });
    const exact = exactCadenceShare(stats.sampleDtMs);
    const fingerExact = exactCadenceShare(reference.sampleDtMs);
    drafts.push({
        id: 'cadence-exact', section: 'realism', label: 'Sample cadence (8.333 ms exactness)',
        value: `${pct(exact)} exact multiples (n=${stats.sampleDtMs.length})`,
        expected: `≤ ${pct(thresholds.maxCadenceExactShare)}${fingerExact !== undefined ? ` (finger: ${pct(fingerExact)})` : ''}`,
        pass: exact === undefined ? undefined : exact <= thresholds.maxCadenceExactShare,
    });
    const duplicateShare = stats.coalesced ? stats.coalescedDuplicates / stats.coalesced : undefined;
    drafts.push({
        id: 'coalesced-duplicates', section: 'realism', label: 'Duplicate coalesced timestamps',
        value: `${stats.coalescedDuplicates} of ${stats.coalesced} coalesced touches`,
        expected: `≤ ${pct(thresholds.maxCoalescedDuplicateShare)}`,
        pass: duplicateShare === undefined ? undefined : duplicateShare <= thresholds.maxCoalescedDuplicateShare,
    });
    const predictedShare = stats.moves ? stats.movesWithPredicted / stats.moves : undefined;
    drafts.push({
        id: 'predicted-share', section: 'realism', label: 'Predicted touches on swipes',
        value: `${pct(predictedShare)} of ${stats.moves} moves`,
        expected: `≥ ${pct(thresholds.minPredictedShare)}`,
        pass: predictedShare === undefined ? undefined : predictedShare >= thresholds.minPredictedShare,
    });
    // The XR has no pressure sensor: a finger gives no force at all. Where there is force, it must move.
    const fingerHasForce = reference.force.length > 0;
    const forceDistinct = new Set(stats.force.map((value) => value.toFixed(3))).size;
    drafts.push({
        id: 'force-shape', section: 'realism', label: 'Pressure (force) shape',
        value: stats.force.length ? `${stats.force.length} readings, ${forceDistinct} distinct` : 'no force readings',
        expected: fingerHasForce ? 'varying force, like the finger' : 'no force (like the finger on this phone) or varying force',
        pass: stats.gestures === 0 ? undefined : stats.force.length === 0 ? !fingerHasForce : forceDistinct > 1,
    });
    const indirect = stats.touchTypes.filter((type) => type !== 'direct');
    drafts.push({
        id: 'touch-type', section: 'realism', label: 'Touch type',
        value: stats.touchTypes.length ? (indirect.length ? `${indirect.length} not direct (${[...new Set(indirect)].join(', ')})` : 'all direct') : 'no touches',
        expected: 'all direct (a finger on the glass)',
        pass: stats.touchTypes.length ? indirect.length === 0 : undefined,
    });
    drafts.push(ranged('tap-down', 'Tap down time', stats.tapDownMs, reference.tapDownMs, 'ms', 0, middle));
    drafts.push(ranged('swipe-curvature', 'Swipe curvature', stats.swipeCurvature, reference.swipeCurvature, '', 3, middle));
    drafts.push(ranged('swipe-speed', 'Swipe speed', stats.swipeSpeed, reference.swipeSpeed, 'pt/ms', 2, middle));
    const gaps = stats.gapsMs;
    const cv = coefficientOfVariation(gaps);
    const shortest = gaps.length ? Math.min(...gaps) : undefined;
    drafts.push({
        id: 'action-gaps', section: 'realism', label: 'Gaps between actions',
        value: `shortest ${fmt(shortest, 0)} ms, median ${fmt(median(gaps), 0)} ms, variation ${fmt(cv, 2)} (n=${gaps.length})`,
        expected: `shortest ≥ ${thresholds.minActionGapMs} ms, variation ≥ ${thresholds.minActionGapCv}`,
        pass: gaps.length < 2 ? undefined : shortest! >= thresholds.minActionGapMs && (cv === undefined || cv >= thresholds.minActionGapCv),
    });
    return drafts;
}

// ---------------------------------------------------------------------------
// Environment

/** Every value an environment check took during the run. */
export function environmentValues(results: ReplayResults, name: string): Array<boolean | number | string> {
    return results.environment.filter((event) => event.name === name).map((event) => event.value);
}

export function environmentChecks(results: ReplayResults): Draft[] {
    const anyTrue = (name: string) => environmentValues(results, name).some((value) => value === true);
    const flag = (id: string, name: string, label: string, expected: string): Draft => {
        const values = environmentValues(results, name);
        return {
            id, section: 'environment', label,
            value: values.length ? (anyTrue(name) ? 'on during the run' : 'off') : 'not reported',
            expected,
            pass: values.length ? !anyTrue(name) : undefined,
        };
    };
    const mice = Math.max(0, ...environmentValues(results, 'mice').filter((value): value is number => typeof value === 'number'));
    const background = anyTrue('background');
    const problems = ['screenSizeMismatch', 'missingScreen', 'missingImage'].filter((name) => environmentValues(results, name).length);
    return [
        flag('screen-captured', 'screenCaptured', 'Screen recorded / mirrored (isCaptured)', 'off'),
        flag('scene-captured', 'sceneCaptured', 'Scene recorded / mirrored (sceneCaptureState)', 'off'),
        flag('assistive-touch', 'assistiveTouch', 'AssistiveTouch', 'off'),
        flag('voice-over', 'voiceOver', 'VoiceOver', 'off'),
        flag('switch-control', 'switchControl', 'Switch Control', 'off'),
        { id: 'mice', section: 'environment', label: 'Mice / trackpads connected', value: String(mice), expected: '0', pass: mice === 0 },
        flag('hardware-keyboard', 'hardwareKeyboard', 'Hardware keyboard connected', 'off'),
        { id: 'hover', section: 'environment', label: 'Hover events', value: String(results.counts.hoverEvents), expected: '0', pass: results.counts.hoverEvents === 0 },
        { id: 'key-presses', section: 'environment', label: 'Hardware key presses', value: String(results.counts.keyPresses), expected: '0', pass: results.counts.keyPresses === 0 },
        accessibilityReadsCheck(results),
        { id: 'foreground', section: 'environment', label: 'Farm Bench stayed in front', value: background ? 'went to the background' : 'yes', expected: 'yes', pass: !background },
        {
            id: 'scenario-ok', section: 'environment', label: 'Screens shown 1:1, none missing',
            value: problems.length ? problems.join(', ') : 'yes', expected: 'yes', pass: problems.length === 0,
        },
    ];
}

// ---------------------------------------------------------------------------
// Latency, from timings the bench took on the Mac

/** One capture through the farm's capture path (Date.now() before and after). */
export interface CaptureTiming { startedAt: number; endedAt: number }
/**
 * One touch request (Date.now() before and after), where the finger went down
 * first, every finger-down point and how far the finger moved while down
 * (older timings have only `first`).
 */
export type TouchTiming = TouchRequest;

export interface ActionLatency {
    gesture: number;
    /** The request's time beyond the touch itself (request time minus the phone's gesture duration). */
    overheadMs: number;
    /** Phone touch start minus Mac request start, with the clock difference the matcher found taken out. */
    startLagMs?: number;
}

/**
 * Pairs each touch request with the first gesture the phone recorded for it
 * (src/bench/touch-match.ts: same moment, roughly the same place and kind).
 */
export function actionLatencies(results: ReplayResults, touches: readonly TouchTiming[], match: TouchMatch = matchFarmTouches(results, touches)): ActionLatency[] {
    const started = Date.parse(results.startedAt);
    const byIndex = new Map(results.gestures.map((gesture) => [gesture.index, gesture]));
    const out: ActionLatency[] = [];
    touches.forEach((touch, touchIndex) => {
        if (touch.typing) return;
        const gesture = match.pairs
            .filter((pair) => pair.touch === touchIndex)
            .map((pair) => byIndex.get(pair.gesture)!)
            .filter((entry) => entry.kind !== 'double_tap')
            .sort((a, b) => a.startedAtMs - b.startedAtMs)[0];
        if (!gesture) return;
        out.push({
            gesture: gesture.index,
            overheadMs: Math.round(touch.endedAt - touch.startedAt - gesture.durationMs),
            ...(Number.isFinite(started) ? { startLagMs: Math.round(started + gesture.startedAtMs - (match.offsetMs ?? 0) - touch.startedAt) } : {}),
        });
    });
    return out;
}

function latencyChecks(captures: readonly CaptureTiming[], latencies: readonly ActionLatency[], thresholds: BenchThresholds): Draft[] {
    const captureMs = captures.map((capture) => capture.endedAt - capture.startedAt);
    const overhead = latencies.map((latency) => latency.overheadMs);
    const lags = latencies.flatMap((latency) => (latency.startLagMs === undefined ? [] : [latency.startLagMs]));
    const captureP90 = quantile(captureMs, 0.9);
    const overheadP90 = quantile(overhead, 0.9);
    return [
        {
            id: 'capture-latency', section: 'latency', label: 'Capture latency',
            value: `median ${fmt(median(captureMs), 0)} ms, p90 ${fmt(captureP90, 0)} ms, max ${fmt(captureMs.length ? Math.max(...captureMs) : undefined, 0)} ms (n=${captureMs.length})`,
            expected: `p90 ≤ ${thresholds.maxCaptureP90Ms} ms`,
            pass: captureP90 === undefined ? undefined : captureP90 <= thresholds.maxCaptureP90Ms,
        },
        {
            id: 'action-latency', section: 'latency', label: 'Action latency (request time beyond the touch)',
            value: `median ${fmt(median(overhead), 0)} ms, p90 ${fmt(overheadP90, 0)} ms (n=${overhead.length})`,
            expected: `p90 ≤ ${thresholds.maxActionOverheadP90Ms} ms`,
            pass: overheadP90 === undefined ? undefined : overheadP90 <= thresholds.maxActionOverheadP90Ms,
        },
        {
            id: 'action-start-lag', section: 'latency', label: 'Request → finger down (approximate)',
            value: `median ${fmt(median(lags), 0)} ms (n=${lags.length})`,
            expected: 'shown only: the Mac/phone clock difference is estimated',
            pass: undefined, info: true,
        },
    ];
}

// ---------------------------------------------------------------------------
// The whole scorecard

/** The screenshot-hiding check (src/bench/capture-leak.ts), as the scorecard needs it. */
export interface LeakSummary {
    drawings: 'off' | 'hidden' | 'visible';
    /** hidden: no drawing found in any capture; leaked: found in at least one; unchecked: nothing to compare. */
    verdict: 'hidden' | 'leaked' | 'unchecked';
    regionsChecked: number;
    regionsLeaked: number;
}

export interface ScorecardInput {
    backend: Backend;
    results: ReplayResults;
    rows: readonly FarmRow[];
    /** Screen id → its labelled decision. */
    labels: ReadonlyMap<string, string | undefined>;
    reference: FingerReference;
    captures?: readonly CaptureTiming[];
    touches?: readonly TouchTiming[];
    leak?: LeakSummary;
    /** Checks from outside (the offline suite). */
    extraChecks?: readonly Check[];
    thresholds?: BenchThresholds;
    /** The scripted run's plan: each planned action is checked against what the farm did. */
    plan?: ScriptedRunPlan;
}

export interface Scorecard {
    backend: Backend;
    thresholds: BenchThresholds;
    taps: TapScore[];
    swipes: SwipeScore[];
    typing: TypingScore[];
    decisions: DecisionScore[];
    touch: {
        farm: Record<string, Distribution>; finger: Record<string, Distribution>; fingerFiles: string[]; fingerSource?: FingerSource;
        /** The finger's swipes as (speed, curvature) pairs, for the report's chart. */
        fingerSwipes?: Array<{ speed: number; curvature: number }>;
    };
    latencies: ActionLatency[];
    /** Planned / done per action (scripted runs only). */
    actions?: ActionOutcome[];
    /** Which gestures the farm made; the others (a person's finger) are listed, never scored. */
    touchMatch: TouchMatch;
    checks: Check[];
    /** Numbers compared with the baseline (src/bench/baseline.ts). */
    metrics: Record<string, number>;
    /** No check failed. */
    pass: boolean;
}

export function buildScorecard(input: ScorecardInput): Scorecard {
    const thresholds = input.thresholds ?? BENCH_THRESHOLDS[input.backend];
    const { results } = input;
    const touchMatch = matchFarmTouches(results, input.touches ?? []);
    // Only the farm's own gestures are scored.
    const farmSet = new Set(touchMatch.farmGestures);
    const farmResults: ReplayResults = { ...results, gestures: results.gestures.filter((gesture) => farmSet.has(gesture.index)) };
    const taps = scoreTaps(farmResults);
    const swipes = scoreSwipes(farmResults);
    const typing = scoreTyping(results, input.rows);
    const decisions = scoreDecisions(input.rows, input.labels);
    const actions = input.plan ? actionOutcomes(input.plan, input.rows, typingSessions(results).map((session) => session.text)) : undefined;
    const planned = actions?.filter((entry) => entry.planned) ?? [];
    const plannedDone = planned.filter((entry) => entry.done).length;
    const stats = touchStats(farmResults);
    const latencies = actionLatencies(results, input.touches ?? [], touchMatch);
    const foreignCount = touchMatch.notFromFarm.length;

    const hits = taps.filter((tap) => tap.hit).length;
    const tapRate = taps.length ? hits / taps.length : undefined;
    const paged = swipes.filter((swipe) => swipe.paged).length;
    const swipeRate = swipes.length ? paged / swipes.length : undefined;
    const exactTyped = typing.filter((entry) => entry.exact).length;
    const judged = decisions.filter((entry) => entry.screenId);
    const decided = judged.filter((entry) => entry.pass).length;
    const missDistances = taps.flatMap((tap) => (tap.missDistancePt === undefined ? [] : [tap.missDistancePt]));

    const drafts: Draft[] = [
        {
            id: 'farm-acted', section: 'actions', label: 'The farm touched the replay screen',
            value: `${farmResults.gestures.length} gestures on ${results.visits.length} screens shown`, expected: 'at least one gesture',
            pass: farmResults.gestures.length > 0,
        },
        {
            id: 'not-from-farm', section: 'actions', label: 'Touches not from the farm (not scored)',
            value: touchMatch.method === 'none'
                ? 'not checked (no touch timings): every gesture counted as the farm\'s'
                : `${foreignCount} gesture${foreignCount === 1 ? '' : 's'}${foreignCount ? ` (#${touchMatch.notFromFarm.map((entry) => entry.gesture).join(', #')})` : ''}`,
            expected: 'shown only: a person touching the phone during the run',
            pass: undefined, info: true,
        },
        {
            id: 'tap-hits', section: 'actions', label: 'Taps in their button',
            value: `${hits}/${taps.length} (${pct(tapRate)}), worst miss ${fmt(missDistances.length ? Math.max(...missDistances) : undefined)} pt`,
            expected: `≥ ${pct(thresholds.minTapHitRate)}`,
            pass: tapRate === undefined ? undefined : tapRate >= thresholds.minTapHitRate,
        },
        {
            id: 'swipe-pages', section: 'actions', label: 'Swipes that paged',
            value: `${paged}/${swipes.length} (${pct(swipeRate)})`, expected: `≥ ${pct(thresholds.minSwipePageRate)}`,
            pass: swipeRate === undefined ? undefined : swipeRate >= thresholds.minSwipePageRate,
        },
        {
            id: 'typed-text', section: 'actions', label: 'Typed text exact',
            value: typing.length ? `${exactTyped}/${typing.length}` : 'no comment this run', expected: 'every comment exactly as meant',
            pass: typing.length ? exactTyped === typing.length : undefined,
        },
        ...(actions ? [{
            id: 'planned-actions', section: 'actions' as const, label: 'Planned actions done',
            value: `${plannedDone}/${planned.length}${planned.length - plannedDone ? ` (missing: ${planned.filter((entry) => !entry.done).map((entry) => entry.action).join(', ')})` : ''}; ${actions.length - planned.length} not possible with these screens`,
            expected: 'every planned action (not possible: shown only)',
            pass: planned.length ? plannedDone === planned.length : undefined,
        }] : []),
        {
            id: 'decisions', section: 'decisions', label: 'Decisions match the labels',
            value: `${decided}/${judged.length} (${input.rows.length - judged.length} videos not matched to a screen)`,
            expected: 'every recognised screen',
            pass: judged.length ? decided === judged.length : undefined,
        },
        ...realismChecks(stats, input.reference, thresholds),
        ...environmentChecks(results),
        ...latencyChecks(input.captures ?? [], latencies, thresholds),
    ];
    if (input.leak) {
        const { leak } = input;
        const verdict = leak.verdict === 'unchecked' ? 'not checked' : leak.verdict === 'hidden' ? 'yes' : 'no';
        drafts.push({
            id: 'drawings-hidden', section: 'capture', label: 'Drawings hidden from captures',
            value: `${verdict} (${leak.regionsLeaked} of ${leak.regionsChecked} regions showed drawings; drawings ${leak.drawings})`,
            expected: leak.drawings === 'hidden' ? 'yes' : 'shown only (drawings are not in hidden mode)',
            // Only the hidden mode claims to hide them; visible is the control case.
            pass: leak.drawings === 'hidden' && leak.verdict !== 'unchecked' ? leak.verdict === 'hidden' : undefined,
            info: leak.drawings !== 'hidden',
        });
    }
    const checks = [...drafts.map((draft) => finishCheck(draft, thresholds)), ...(input.extraChecks ?? [])];

    const metrics: Record<string, number> = {};
    const put = (key: string, value: number | undefined) => { if (value !== undefined && Number.isFinite(value)) metrics[key] = value; };
    put('tapHitRate', tapRate);
    put('meanMissPt', mean(missDistances));
    put('swipePageRate', swipeRate);
    put('typedExactRate', typing.length ? exactTyped / typing.length : undefined);
    put('decisionMatchRate', judged.length ? decided / judged.length : undefined);
    put('plannedActionsDoneRate', planned.length ? plannedDone / planned.length : undefined);
    put('captureP90Ms', quantile((input.captures ?? []).map((capture) => capture.endedAt - capture.startedAt), 0.9));
    put('actionOverheadP90Ms', quantile(latencies.map((latency) => latency.overheadMs), 0.9));
    put('realismPassed', checks.filter((check) => check.section === 'realism' && check.status === 'pass').length);

    const reference = input.reference;
    return {
        backend: input.backend,
        thresholds,
        taps, swipes, typing, decisions,
        touch: {
            farm: {
                radius: distribution(stats.radius), tolerance: distribution(stats.tolerance), tapDownMs: distribution(stats.tapDownMs),
                swipeSpeed: distribution(stats.swipeSpeed), swipeCurvature: distribution(stats.swipeCurvature), sampleDtMs: distribution(stats.sampleDtMs),
                swipeDurationMs: distribution(stats.swipeDurationMs), swipeDistance: distribution(stats.swipeDistance), swipePeakSpeed: distribution(stats.swipePeakSpeed),
                gapsMs: distribution(stats.gapsMs),
            },
            finger: {
                radius: distribution(reference.radius), tolerance: distribution(reference.tolerance), tapDownMs: distribution(reference.tapDownMs),
                swipeSpeed: distribution(reference.swipeSpeed), swipeCurvature: distribution(reference.swipeCurvature), sampleDtMs: distribution(reference.sampleDtMs),
                swipeDurationMs: distribution(reference.swipeDurationMs), swipeDistance: distribution(reference.swipeDistance),
                swipePeakSpeed: distribution(reference.swipePeakSpeed ?? []),
            },
            fingerFiles: reference.files,
            fingerSource: reference.source,
            fingerSwipes: (reference.swipePoints ?? []).map((point) => ({ speed: round(point.speed, 3), curvature: round(point.curvature, 4) })),
        },
        latencies,
        ...(actions ? { actions } : {}),
        touchMatch,
        checks,
        metrics,
        pass: !checks.some((check) => check.status === 'fail'),
    };
}
