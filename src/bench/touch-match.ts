// Which recorded gestures did the farm make? Farm Bench records every touch on
// the replay screen, including a person's finger (someone touching the phone
// while the farm runs). Only the farm's own touches may be scored, so each
// recorded gesture is matched to one of the touch requests the bench timed on
// the Mac (BenchRecorder in ./e2e.ts): same moment, roughly the same place,
// same kind (a tap or a move). Gestures no request explains are "not from the
// farm": listed, counted, never scored.
//
// Contact size is deliberately NOT used: a BLE finger will look like a finger.
//
// Clocks: the same alignment as the capture-leak check (./capture-leak.ts): a
// Mac time minus the results' `startedAt` is "ms into the run". The phone
// writes `startedAt` to the whole second and its clock isn't the Mac's, so the
// remaining offset (up to a couple of seconds) is found from the data: the
// offset most compatible (request, gesture) pairs agree on.

import type { ReplayGesture, ReplayResults } from './replay-results.js';

/** A gesture starts within this many points of where the request put a finger down. */
export const MATCH_POSITION_PT = 40;
/** Margin around the request's (offset-corrected) time span, ms. */
export const MATCH_WINDOW_MS = 600;
/** Pairs whose offsets are this close agree on the clock offset, ms. */
const OFFSET_CLUSTER_MS = 250;
/** Offsets larger than this are not considered (clocks this far apart: nothing matches). */
const MAX_OFFSET_MS = 120_000;
/** Under this many points of travel a touch is tap-like (replay's own tap limit). */
const TAP_TRAVEL_PT = 30;

/** What the bench knows about one touch request (TouchTiming in ./scorecard.ts). */
export interface TouchRequest {
    startedAt: number;
    endedAt: number;
    first?: { x: number; y: number };
    /** Where each finger-down happened (a double tap has two). */
    points?: Array<{ x: number; y: number }>;
    /** Largest distance the finger moved while down, points. Absent in older timings: kind not checked. */
    travelPt?: number;
    /**
     * A typing request (the comment flow's remoteControl.typeText): its one tap on the
     * text box comes somewhere inside it, after keyboard checks. Matched like a tap, never
     * used for action latency.
     */
    typing?: boolean;
}

/** A recorded gesture no farm touch explains. */
export interface ForeignGesture {
    gesture: number;
    kind: string;
    screenId: string;
    /** ms since the replay run started. */
    atMs: number;
    durationMs: number;
    fingers: number;
    start: { x: number; y: number };
    end: { x: number; y: number };
    /** Contact size of the first touch sample (shown, never used to decide). */
    radius?: number;
    radiusTolerance?: number;
}

export interface TouchMatch {
    /** timing: matched on the Mac's touch timings. none: no timings, every gesture counts as the farm's. */
    method: 'timing' | 'none';
    /** Phone gesture start minus (Mac request start − results.startedAt), ms. */
    offsetMs?: number;
    /** Each farm gesture and the touch request (index) that made it. */
    pairs: Array<{ gesture: number; touch: number }>;
    /** Indexes of the gestures counted as the farm's. */
    farmGestures: number[];
    notFromFarm: ForeignGesture[];
    /** Touch requests no gesture was found for. */
    unmatchedTouches: number[];
}

const travel = (gesture: ReplayGesture) => Math.hypot(gesture.end.x - gesture.start.x, gesture.end.y - gesture.start.y);

function gestureTapLike(gesture: ReplayGesture): boolean {
    if (gesture.kind === 'tap' || gesture.kind === 'double_tap' || gesture.kind === 'long_press') return true;
    if (gesture.kind === 'other') return travel(gesture) < TAP_TRAVEL_PT;
    return false;
}

/** Same rough place and same kind (when the request says what kind it was). */
export function compatible(gesture: ReplayGesture, touch: TouchRequest): boolean {
    const points = touch.points?.length ? touch.points : touch.first ? [touch.first] : [];
    if (points.length && !points.some((point) => Math.hypot(gesture.start.x - point.x, gesture.start.y - point.y) <= MATCH_POSITION_PT)) return false;
    if (touch.travelPt !== undefined && (touch.travelPt < TAP_TRAVEL_PT) !== gestureTapLike(gesture)) return false;
    return true;
}

function foreign(gesture: ReplayGesture): ForeignGesture {
    const first = gesture.samples[0];
    return {
        gesture: gesture.index, kind: gesture.kind, screenId: gesture.screenId, atMs: gesture.startedAtMs, durationMs: gesture.durationMs,
        fingers: gesture.fingers, start: gesture.start, end: gesture.end,
        ...(first ? { radius: first.radius, radiusTolerance: first.radiusTolerance } : {}),
    };
}

/** The clock offset most compatible pairs agree on (ties: the smallest), refined to their median. */
export function consensusOffset(deltas: readonly number[]): number | undefined {
    let best: { count: number; delta: number } | undefined;
    for (const delta of deltas) {
        const count = deltas.filter((other) => Math.abs(other - delta) <= OFFSET_CLUSTER_MS).length;
        if (!best || count > best.count || (count === best.count && Math.abs(delta) < Math.abs(best.delta))) best = { count, delta };
    }
    if (!best) return undefined;
    const cluster = deltas.filter((other) => Math.abs(other - best!.delta) <= OFFSET_CLUSTER_MS).sort((a, b) => a - b);
    const middle = Math.floor(cluster.length / 2);
    return cluster.length % 2 ? cluster[middle]! : (cluster[middle - 1]! + cluster[middle]!) / 2;
}

/** Matches every recorded gesture to a farm touch request; the rest are not from the farm. */
export function matchFarmTouches(results: ReplayResults, touches: readonly TouchRequest[]): TouchMatch {
    const all = results.gestures.map((gesture) => gesture.index);
    const started = Date.parse(results.startedAt);
    if (!touches.length || !Number.isFinite(started)) {
        return { method: 'none', pairs: [], farmGestures: all, notFromFarm: [], unmatchedTouches: [] };
    }
    const rel = (at: number) => at - started;
    const deltas: number[] = [];
    for (const gesture of results.gestures) {
        for (const touch of touches) {
            const delta = gesture.startedAtMs - rel(touch.startedAt);
            if (Math.abs(delta) <= MAX_OFFSET_MS && compatible(gesture, touch)) deltas.push(delta);
        }
    }
    const offset = consensusOffset(deltas);
    const pairs: TouchMatch['pairs'] = [];
    const notFromFarm: ForeignGesture[] = [];
    for (const gesture of [...results.gestures].sort((a, b) => a.startedAtMs - b.startedAtMs)) {
        let best: { touch: number; distance: number } | undefined;
        if (offset !== undefined) {
            touches.forEach((touch, index) => {
                const from = rel(touch.startedAt) + offset;
                const until = rel(touch.endedAt) + offset;
                if (gesture.startedAtMs < from - MATCH_WINDOW_MS || gesture.startedAtMs > until + MATCH_WINDOW_MS) return;
                if (!compatible(gesture, touch)) return;
                const distance = Math.abs(gesture.startedAtMs - from);
                if (!best || distance < best.distance) best = { touch: index, distance };
            });
        }
        if (best) pairs.push({ gesture: gesture.index, touch: best.touch });
        else notFromFarm.push(foreign(gesture));
    }
    const used = new Set(pairs.map((pair) => pair.touch));
    return {
        method: 'timing',
        ...(offset !== undefined ? { offsetMs: Math.round(offset) } : {}),
        pairs,
        farmGestures: all.filter((index) => pairs.some((pair) => pair.gesture === index)),
        notFromFarm,
        unmatchedTouches: touches.map((_, index) => index).filter((index) => !used.has(index)),
    };
}

/** Where a list of pointer actions puts fingers down, and how far a finger moves while down. */
export function touchShape(actions: ReadonlyArray<{ type: string; x?: number; y?: number }>): { points: Array<{ x: number; y: number }>; travelPt: number } {
    const points: Array<{ x: number; y: number }> = [];
    let at: { x: number; y: number } | undefined;
    let down: { x: number; y: number } | undefined;
    let travelPt = 0;
    for (const action of actions) {
        if (action.type === 'pointerMove' && action.x !== undefined && action.y !== undefined) {
            at = { x: action.x, y: action.y };
            if (down) travelPt = Math.max(travelPt, Math.hypot(at.x - down.x, at.y - down.y));
        } else if (action.type === 'pointerDown' && at) {
            down = at;
            points.push(at);
        } else if (action.type === 'pointerUp') {
            down = undefined;
        }
    }
    return { points, travelPt: Math.round(travelPt * 10) / 10 };
}
