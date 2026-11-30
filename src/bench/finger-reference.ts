// What a real finger looks like to an app, from the Farm Bench recordings in
// bench-app/recordings/ (bench-app/README.md):
//
// - swipe trainer sessions `trainer-<udid>-<time>.json` (bench-app/FarmBench/Trainer.swift):
//   gestures with samples { tMs, x, y, nx, ny, radius, force?, radiusTolerance?, touchType? };
// - contact size checks `touchcheck-<udid>-<time>.json` (TouchCheck.swift): taps with a
//   `tapper` ("me" = a finger, "wda" = WDA), same samples.
//
// The scorecard (src/bench/scorecard.ts) compares the farm's touches with these.

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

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
}

export interface RecordedGesture {
    kind: string;
    durationMs: number;
    startedAtMs?: number;
    samples: RecordedSample[];
}

/** Finger values, flattened for comparisons. Empty arrays: nothing recorded. */
export interface FingerReference {
    /** The files read. */
    files: string[];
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

const isSwipe = (kind: string) => kind.startsWith('swipe');

/** Builds the reference from recorded gestures (pure). */
export function buildFingerReference(gestures: readonly RecordedGesture[], files: string[] = []): FingerReference {
    const reference: FingerReference = {
        files, gestures: gestures.length, radius: [], tolerance: [], force: [], touchTypes: [],
        tapDownMs: [], swipeSpeed: [], swipeCurvature: [], sampleDtMs: [],
    };
    for (const gesture of gestures) {
        // The last sample is the lift (radius 0); the others are the finger down.
        const down = gesture.samples.length > 1 ? gesture.samples.slice(0, -1) : gesture.samples;
        for (const sample of down) {
            if (finite(sample.radius) && sample.radius > 0) reference.radius.push(sample.radius);
            if (finite(sample.radiusTolerance)) reference.tolerance.push(sample.radiusTolerance);
            if (finite(sample.force)) reference.force.push(sample.force);
            if (sample.touchType) reference.touchTypes.push(sample.touchType);
        }
        if (gesture.kind === 'tap' && finite(gesture.durationMs)) reference.tapDownMs.push(gesture.durationMs);
        if (isSwipe(gesture.kind)) {
            const v = speed(gesture.samples, gesture.durationMs);
            if (v !== undefined) reference.swipeSpeed.push(v);
            reference.swipeCurvature.push(curvature(gesture.samples));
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

/** Reads every recording in `directory`. Unreadable files are skipped. */
export async function loadFingerReference(directory = RECORDINGS_DIR): Promise<FingerReference> {
    const names = (await readdir(directory).catch(() => [] as string[]))
        .filter((name) => /^(trainer|touchcheck)-.+\.json$/.test(name))
        .sort();
    const gestures: RecordedGesture[] = [];
    const files: string[] = [];
    for (const name of names) {
        try {
            const found = fingerGestures(JSON.parse(await readFile(path.join(directory, name), 'utf8')));
            if (found.length) {
                gestures.push(...found);
                files.push(name);
            }
        } catch {
            // not a recording
        }
    }
    return buildFingerReference(gestures, files);
}
