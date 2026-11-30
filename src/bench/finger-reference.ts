// What a real finger looks like to an app, from the Farm Bench recordings in
// bench-app/recordings/ (bench-app/README.md):
//
// - swipe trainer sessions `trainer-<udid>-<time>.json` (bench-app/FarmBench/Trainer.swift):
//   gestures with samples { tMs, x, y, nx, ny, radius, force?, radiusTolerance?, touchType? };
// - contact size checks `touchcheck-<udid>-<time>.json` (TouchCheck.swift): taps with a
//   `tapper` ("me" = a finger, "wda" = WDA), same samples;
// - replay finger recordings `finger-<app>-<udid>-<time>.json` (npm run bench:finger,
//   docs/bench-replay.md "Recording your finger"): a replay results file with
//   `recordedBy: "finger"`, made by scrolling the bench screens by hand.
//
// When at least one replay finger recording exists, only those are used (they
// are a finger on a feed, not on the trainer's blank pad); the trainer and the
// contact size checks are the fallback.
//
// The scorecard (src/bench/scorecard.ts) compares the farm's touches with these.

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { parseReplayResults, type ReplayGesture } from './replay-results.js';

export const RECORDINGS_DIR = path.resolve('bench-app/recordings');

/** One recorded touch sample (the trainer's TouchSample). */
export interface RecordedSample {
    tMs: number;
    x: number;
    y: number;
    radius?: number | null;
    force?: number | null;
    radiusTolerance?: number | null;
    touchType?: string | null;
    /** Replay recordings only: the UITouch phase. With it, "down" means began/moved/stationary; without it, every sample but the last (the lift). */
    phase?: string;
}

export interface RecordedGesture {
    kind: string;
    durationMs: number;
    startedAtMs?: number;
    samples: RecordedSample[];
}

/** Where the reference came from: replay finger recordings, the trainer / contact size checks, or nothing. */
export type FingerSource = 'replay-finger' | 'trainer' | 'none';

/** Finger values, flattened for comparisons. Empty arrays: nothing recorded. */
export interface FingerReference {
    /** The files read. */
    files: string[];
    source: FingerSource;
    gestures: number;
    /** Contact radius (majorRadius) while the finger was down. */
    radius: number[];
    /** majorRadiusTolerance while down (contact size checks and newer trainer files only). */
    tolerance: number[];
    /** Pressure while down; empty on phones without a pressure sensor (the XR). */
    force: number[];
    touchTypes: string[];
    /** How long a tap's finger stays down. */
    tapDownMs: number[];
    /** Swipe speed: straight distance / duration, points per ms. */
    swipeSpeed: number[];
    /** Swipe curvature: furthest point from the straight line / straight distance. */
    swipeCurvature: number[];
    /** Time between consecutive samples of a swipe. */
    sampleDtMs: number[];
    /** Per touch (gesture): the distinct contact radii (0.01 pt) while down; touches with no radius are left out. */
    touchRadiusSets: number[][];
    /** Per swipe: duration (ms) and straight distance (pt). */
    swipeDurationMs: number[];
    swipeDistance: number[];
    /** Per swipe: the fastest stretch of the path (peakSpeed), points per ms. */
    swipePeakSpeed: number[];
    /** Per swipe with a speed: its speed and curvature together (the report's scatter chart). */
    swipePoints: Array<{ speed: number; curvature: number }>;
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** Furthest distance of `points` from the line first → last, over that line's length; 0 when too short. */
export function curvature(points: ReadonlyArray<{ x: number; y: number }>): number {
    if (points.length < 3) return 0;
    const a = points[0]!;
    const b = points.at(-1)!;
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    if (length < 1) return 0;
    let furthest = 0;
    for (const point of points) {
        const distance = Math.abs((b.x - a.x) * (a.y - point.y) - (a.x - point.x) * (b.y - a.y)) / length;
        furthest = Math.max(furthest, distance);
    }
    return furthest / length;
}

/** Straight distance over duration, in points per ms; undefined for a zero duration. */
export function speed(points: ReadonlyArray<{ x: number; y: number }>, durationMs: number): number | undefined {
    if (points.length < 2 || durationMs <= 0) return undefined;
    const a = points[0]!;
    const b = points.at(-1)!;
    return Math.hypot(b.x - a.x, b.y - a.y) / durationMs;
}

/** Shortest stretch peakSpeed measures over: two 120 Hz samples, so one noisy sample can't make a peak. */
export const PEAK_WINDOW_MS = 16;

/**
 * The fastest the finger went along the path: the largest distance over time
 * between two points at least PEAK_WINDOW_MS apart (the shortest such stretch
 * from each point), points per ms; undefined when the path is shorter than that.
 */
export function peakSpeed(points: ReadonlyArray<{ x: number; y: number; tMs: number }>): number | undefined {
    let peak: number | undefined;
    let j = 0;
    for (let i = 0; i < points.length; i++) {
        if (j <= i) j = i + 1;
        while (j < points.length && points[j]!.tMs - points[i]!.tMs < PEAK_WINDOW_MS) j++;
        if (j >= points.length) break;
        const a = points[i]!;
        const b = points[j]!;
        const v = Math.hypot(b.x - a.x, b.y - a.y) / (b.tMs - a.tMs);
        if (peak === undefined || v > peak) peak = v;
    }
    return peak;
}

const isSwipe = (kind: string) => kind.startsWith('swipe');

const DOWN_PHASES = new Set(['began', 'moved', 'stationary']);

/** A touch's distinct contact radii, rounded to 0.01 pt (zeros, the lift, left out). */
export function radiusSet(radii: Iterable<number>): number[] {
    const set = new Set<number>();
    for (const radius of radii) if (Number.isFinite(radius) && radius > 0) set.add(Math.round(radius * 100) / 100);
    return [...set].sort((a, b) => a - b);
}

/**
 * The share of touches whose contact radius ever differs from the most common
 * radius of all the touches. A real finger on the XR stays on one quantized
 * value (40.11 pt) almost always; this is compared between the farm and the finger.
 * Undefined for no touches.
 */
export function radiusVariation(sets: readonly number[][]): { share: number; mode: number; touches: number; differing: number } | undefined {
    const touches = sets.filter((set) => set.length > 0);
    if (!touches.length) return undefined;
    const counts = new Map<number, number>();
    for (const set of touches) for (const value of set) counts.set(value, (counts.get(value) ?? 0) + 1);
    let mode = 0;
    let best = -1;
    for (const [value, count] of counts) {
        if (count > best || (count === best && value < mode)) {
            mode = value;
            best = count;
        }
    }
    const differing = touches.filter((set) => set.some((value) => value !== mode)).length;
    return { share: differing / touches.length, mode, touches: touches.length, differing };
}

/** Builds the reference from recorded gestures (pure). */
export function buildFingerReference(gestures: readonly RecordedGesture[], files: string[] = [], source?: FingerSource): FingerReference {
    const reference: FingerReference = {
        files, source: source ?? (gestures.length ? 'trainer' : 'none'), gestures: gestures.length, radius: [], tolerance: [], force: [], touchTypes: [],
        tapDownMs: [], swipeSpeed: [], swipeCurvature: [], sampleDtMs: [], touchRadiusSets: [], swipeDurationMs: [], swipeDistance: [],
        swipePeakSpeed: [], swipePoints: [],
    };
    for (const gesture of gestures) {
        // Replay samples carry their phase; trainer files don't, and their last sample is the lift (radius 0).
        const down = gesture.samples.some((sample) => sample.phase !== undefined)
            ? gesture.samples.filter((sample) => sample.phase !== undefined && DOWN_PHASES.has(sample.phase))
            : gesture.samples.length > 1 ? gesture.samples.slice(0, -1) : gesture.samples;
        const radii = radiusSet(down.flatMap((sample) => (finite(sample.radius) ? [sample.radius] : [])));
        if (radii.length) reference.touchRadiusSets.push(radii);
        for (const sample of down) {
            if (finite(sample.radius) && sample.radius > 0) reference.radius.push(sample.radius);
            if (finite(sample.radiusTolerance)) reference.tolerance.push(sample.radiusTolerance);
            if (finite(sample.force)) reference.force.push(sample.force);
            if (sample.touchType) reference.touchTypes.push(sample.touchType);
        }
        if (gesture.kind === 'tap' && finite(gesture.durationMs)) reference.tapDownMs.push(gesture.durationMs);
        if (isSwipe(gesture.kind)) {
            const v = speed(gesture.samples, gesture.durationMs);
            const bend = curvature(gesture.samples);
            if (v !== undefined) {
                reference.swipeSpeed.push(v);
                reference.swipePoints.push({ speed: v, curvature: bend });
            }
            reference.swipeCurvature.push(bend);
            const peak = peakSpeed(gesture.samples);
            if (peak !== undefined) reference.swipePeakSpeed.push(peak);
            reference.swipeDurationMs.push(gesture.durationMs);
            const first = gesture.samples[0];
            const last = gesture.samples.at(-1);
            if (first && last) reference.swipeDistance.push(Math.hypot(last.x - first.x, last.y - first.y));
            for (let index = 1; index < gesture.samples.length; index++) {
                const dt = gesture.samples[index]!.tMs - gesture.samples[index - 1]!.tMs;
                if (dt > 0) reference.sampleDtMs.push(dt);
            }
        }
    }
    return reference;
}

/** The finger's gestures in one recording file (trainer or contact size check); [] for anything else. */
export function fingerGestures(file: unknown): RecordedGesture[] {
    if (!file || typeof file !== 'object') return [];
    const value = file as Record<string, unknown>;
    const valid = (gesture: unknown): gesture is RecordedGesture => {
        if (!gesture || typeof gesture !== 'object') return false;
        const entry = gesture as Record<string, unknown>;
        return typeof entry.kind === 'string' && finite(entry.durationMs) && Array.isArray(entry.samples)
            && entry.samples.every((sample) => sample && typeof sample === 'object' && finite((sample as RecordedSample).tMs)
                && finite((sample as RecordedSample).x) && finite((sample as RecordedSample).y));
    };
    if (Array.isArray(value.gestures)) return value.gestures.filter(valid);
    // Contact size check: only the finger's taps ("me"), not WDA's.
    if (Array.isArray(value.taps)) return value.taps.filter((tap) => (tap as { tapper?: string }).tapper === 'me').filter(valid);
    return [];
}

/**
 * The finger's gestures in a replay results file recorded with `recordedBy: "finger"`
 * (npm run bench:finger); [] for anything else, including the farm's own runs.
 * Only the first finger's samples are kept (coalesced points included, as the
 * scorecard measures the farm's swipes); a double tap is left out because its
 * two taps are saved on their own too.
 */
export function replayFingerGestures(file: unknown): RecordedGesture[] {
    if (!file || typeof file !== 'object' || (file as { recordedBy?: unknown }).recordedBy !== 'finger') return [];
    let results;
    try {
        results = parseReplayResults(file);
    } catch {
        return [];
    }
    return results.gestures.filter((gesture) => gesture.kind !== 'double_tap').map((gesture) => replayGesture(gesture));
}

function replayGesture(gesture: ReplayGesture): RecordedGesture {
    const samples: RecordedSample[] = [];
    for (const sample of gesture.samples.filter((entry) => entry.finger === 0)) {
        const shared = { phase: sample.phase, touchType: sample.type };
        const subs = sample.coalesced.length ? sample.coalesced : [sample];
        for (const sub of subs) {
            samples.push({
                tMs: sub.tMs, x: sub.preciseX, y: sub.preciseY, radius: sub.radius, radiusTolerance: sub.radiusTolerance,
                ...(sub.force !== undefined ? { force: sub.force } : {}), ...shared,
            });
        }
    }
    return { kind: gesture.kind, durationMs: gesture.durationMs, startedAtMs: gesture.startedAtMs, samples };
}

export const isReplayFingerFileName = (name: string) => /^finger-.+\.json$/.test(name);
const isTrainerFileName = (name: string) => /^(trainer|touchcheck)-.+\.json$/.test(name);

/**
 * Reads the recordings in `directory`: the replay finger recordings when there
 * is at least one, else the trainer and contact size checks. Unreadable files are skipped.
 */
export async function loadFingerReference(directory = RECORDINGS_DIR): Promise<FingerReference> {
    const names = (await readdir(directory).catch(() => [] as string[])).sort();
    const read = async (files: string[], pick: (file: unknown) => RecordedGesture[]) => {
        const gestures: RecordedGesture[] = [];
        const used: string[] = [];
        for (const name of files) {
            try {
                const found = pick(JSON.parse(await readFile(path.join(directory, name), 'utf8')));
                if (found.length) {
                    gestures.push(...found);
                    used.push(name);
                }
            } catch {
                // not a recording
            }
        }
        return { gestures, used };
    };
    const replay = await read(names.filter(isReplayFingerFileName), replayFingerGestures);
    if (replay.used.length) return buildFingerReference(replay.gestures, replay.used, 'replay-finger');
    const trainer = await read(names.filter(isTrainerFileName), fingerGestures);
    return buildFingerReference(trainer.gestures, trainer.used, trainer.used.length ? 'trainer' : 'none');
}
