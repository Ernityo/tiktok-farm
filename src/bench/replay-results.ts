// The results file the Farm Bench app's replay mode writes into its Documents:
// `results-<yyyyMMdd-HHmmss>.json` (docs/bench-replay.md). The Swift side is
// bench-app/FarmBench/ReplayModels.swift (`ReplayResults`); field names are the
// same on both sides. test/replay-results.test.ts parses a sample written from
// the Swift structs, so a field renamed on one side only fails the tests.
//
// Swift leaves out optional fields that are nil, so they are optional here.
// The file is rewritten while the run goes on: `finished` is false until the
// person (or the farm) leaves replay mode.

import { readFile } from 'node:fs/promises';

import { z } from 'zod';

const point = z.strictObject({ x: z.number(), y: z.number() });

/** A coalesced or predicted touch sample. */
const subSample = z.strictObject({
    /** ms since the gesture's first touch. */
    tMs: z.number(),
    /** UITouch.timestamp: seconds since the phone booted. */
    timestamp: z.number(),
    x: z.number(),
    y: z.number(),
    preciseX: z.number(),
    preciseY: z.number(),
    radius: z.number(),
    radiusTolerance: z.number(),
    /** Absent when the phone has no pressure sensor (the XR has none). */
    force: z.number().optional(),
});

export const TOUCH_PHASES = ['began', 'moved', 'stationary', 'ended', 'cancelled', 'regionEntered', 'regionMoved', 'regionExited', 'unknown'] as const;
export const TOUCH_TYPES = ['direct', 'indirect', 'pencil', 'pointer', 'unknown'] as const;

const sample = z.strictObject({
    /** 0 = the gesture's first finger. */
    finger: z.number().int().min(0),
    phase: z.enum(TOUCH_PHASES),
    tMs: z.number(),
    timestamp: z.number(),
    /** Points, from the top-left corner of the screen. */
    x: z.number(),
    y: z.number(),
    preciseX: z.number(),
    preciseY: z.number(),
    /** UITouch.majorRadius and majorRadiusTolerance. */
    radius: z.number(),
    radiusTolerance: z.number(),
    force: z.number().optional(),
    maximumPossibleForce: z.number(),
    altitudeAngle: z.number(),
    azimuthAngle: z.number(),
    type: z.enum(TOUCH_TYPES),
    tapCount: z.number().int(),
    coalesced: z.array(subSample),
    predicted: z.array(subSample),
});

export const GESTURE_KINDS = ['tap', 'double_tap', 'long_press', 'swipe_up', 'swipe_down', 'swipe_side', 'other'] as const;

const match = z.strictObject({
    /** The button the tap landed in, or the nearest one. */
    control: z.string(),
    hit: z.boolean(),
    /** 0 for a hit; else points from the tap to the button box's edge. */
    missDistancePt: z.number().min(0),
    centreDistancePt: z.number().min(0),
});

const action = z.strictObject({
    /** A control name, swipeUp, swipeDown, doubleTap, back, tapPast, or end (swiped past the last screen). */
    name: z.string(),
    /** The screen shown next; absent for `end`. */
    target: z.string().optional(),
});

const gesture = z.strictObject({
    index: z.number().int().min(0),
    kind: z.enum(GESTURE_KINDS),
    screenId: z.string(),
    /** ms since the run started. */
    startedAtMs: z.number(),
    durationMs: z.number(),
    fingers: z.number().int().min(1),
    start: point,
    end: point,
    samples: z.array(sample),
    /** Taps and double taps on a screen with buttons. */
    match: match.optional(),
    /** What replay did; absent when nothing happened. */
    action: action.optional(),
});

const visit = z.strictObject({
    index: z.number().int().min(0),
    screenId: z.string(),
    atMs: z.number(),
    /** `start`, or the action that led here. */
    reason: z.string(),
    fromScreenId: z.string().optional(),
    gestureIndex: z.number().int().optional(),
    /** Frame sequence changes while the screen was shown. */
    frames: z.array(z.strictObject({ atMs: z.number(), frame: z.number().int().min(0) })),
});

const typing = z.strictObject({
    screenId: z.string(),
    atMs: z.number(),
    /** The whole text field after the change. */
    text: z.string(),
    /** The change: the range replaced and the new text (0, 0, "" for a change seen only afterwards, like autocorrect). */
    location: z.number().int(),
    length: z.number().int(),
    replacement: z.string(),
});

export const ENVIRONMENT_EVENTS = [
    'screenCaptured', 'sceneCaptured', 'assistiveTouch', 'voiceOver', 'switchControl', 'mice', 'hardwareKeyboard', 'hover', 'keyPress',
    'accessibilityRead', 'background', 'keyboardOpened', 'textReturn', 'screenSizeMismatch', 'secureLayerUnavailable',
    'missingScreen', 'missingImage',
] as const;

const environmentEvent = z.strictObject({
    atMs: z.number(),
    /** One of ENVIRONMENT_EVENTS (kept open so a newer app still parses). */
    name: z.string(),
    value: z.union([z.boolean(), z.number(), z.string()]),
});

const counts = z.strictObject({
    taps: z.number().int(),
    hits: z.number().int(),
    misses: z.number().int(),
    swipes: z.number().int(),
    screensShown: z.number().int(),
    accessibilityReads: z.number().int(),
    hoverEvents: z.number().int(),
    keyPresses: z.number().int(),
});

export const replayResultsSchema = z.strictObject({
    version: z.literal(1),
    phoneUDID: z.string(),
    scenario: z.strictObject({ name: z.string(), createdAt: z.string(), verifiedOnly: z.boolean() }),
    startedAt: z.string(),
    /** ProcessInfo.systemUptime at the start: subtract from a sample's `timestamp` to get seconds into the run. */
    startedUptime: z.number(),
    updatedAt: z.string(),
    endedAt: z.string().optional(),
    finished: z.boolean(),
    /** human-exit (three fingers), finger-time-up (a finger recording's time ran out). */
    endReason: z.string().optional(),
    /** "finger": a person's finger reference recording (npm run bench:finger); absent: the farm. */
    recordedBy: z.literal('finger').optional(),
    screen: z.strictObject({ width: z.number(), height: z.number(), scale: z.number(), nativeScale: z.number() }),
    drawings: z.enum(['off', 'hidden', 'visible']),
    /** The hide-from-screenshots layer was set up (drawings: hidden). */
    secureLayer: z.boolean(),
    boxes: z.boolean(),
    autostart: z.boolean(),
    visits: z.array(visit),
    gestures: z.array(gesture),
    typing: z.array(typing),
    environment: z.array(environmentEvent),
    /** When each accessibility read happened (ms since the start; the first 5000). Absent from older builds of the app. */
    accessibilityReadTimes: z.array(z.number()).optional(),
    counts,
});

export type ReplayResults = z.infer<typeof replayResultsSchema>;
export type ReplayGesture = ReplayResults['gestures'][number];
export type ReplaySample = ReplayGesture['samples'][number];
export type ReplayVisit = ReplayResults['visits'][number];
export type ReplayEnvironmentEvent = ReplayResults['environment'][number];

/** Checks a parsed results file. Throws with every problem listed. */
export function parseReplayResults(value: unknown): ReplayResults {
    const parsed = replayResultsSchema.safeParse(value);
    if (parsed.success) return parsed.data;
    const problems = parsed.error.issues.map((issue) => `${issue.path.length ? issue.path.join('.') : 'results'}: ${issue.message}`);
    throw new Error(`Not a valid replay results file:\n- ${problems.join('\n- ')}`);
}

export async function readReplayResults(file: string): Promise<ReplayResults> {
    return parseReplayResults(JSON.parse(await readFile(file, 'utf8')));
}

/** The text typed on a screen: the last change's text. */
export function typedText(results: ReplayResults, screenId?: string): string {
    const changes = results.typing.filter((change) => !screenId || change.screenId === screenId);
    return changes.at(-1)?.text ?? '';
}
