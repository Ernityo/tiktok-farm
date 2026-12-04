// BleHands: the hands of a phone driven with the ESP32 BLE HID mouse + AssistiveTouch, with WebDriverAgent fully
// stopped (docs/control-hardening-and-ble-plan.md step 2.5, docs/ble-backend.md, docs/hands-eyes-brain-plan.md).
// It implements Hands (phone.ts): perform() plays humanize.ts pointer actions with the pointer, apps go through
// devicectl (apps/devicectl.ts). A mouse has no buttons to press and cannot read the lock state (`can`).
// Extras for the BLE tools: tap, doubleTap, longPress, swipe, relocate, aimAt, captureWithPointer.
// openBlePhone (open-phone.ts) builds the Phone on these hands and the phone's eyes.
//
// How a gesture becomes mouse reports
// -----------------------------------
// Every gesture is a list of humanize.ts PointerActions (the same lists WDA plays), split into strokes: the
// moves/pauses with the button up, then one pointerDown .. pointerUp.
// - pointerMove, button up: a curved glide (pointer-planner.ts planPointerMove), dead-reckoned.
// - pointerDown: the verify/press policy below, settle 80-140 ms, link health check, press.
// - pause / pointerMove, button down: the down phase is resampled on the link's report clock and replayed as
//   relative reports (a press-drag: AssistiveTouch turns a held button + movement into a finger drag).
// - pointerUp: release, settle 60-100 ms.
// So a swipe is: glide to the start -> settle -> press -> drag along the humanSwipe / swipe-profile path ->
// release (still moving: the finger lifts mid-flick) -> settle.
//
// Verify / press policy (when to pay for a CoreDevice frame, ~0.5-1.5 s each)
// ---------------------------------------------------------------------------
// The pointer estimate carries an uncertainty, in points, that grows with every dead-reckoned move
// (driftBasePt + driftPerPt x distance per glide, dragDriftPerPt x length per drag; measured: up to 6.4 pt per
// move) and drops to syncedUncertaintyPt after the pointer is seen in a frame. Before a press, a frame is grabbed
// (CoreDevice, the only capture that draws the pointer) when any of these holds:
// - the position is lost (link opened / reconnected / a report dropped) - always;
// - uncertainty > the press's tolerance (pressTolerancePt for taps, keyTolerancePt for keys,
//   swipeTolerancePt for a swipe's start);
// - movesSinceSync >= maxMovesWithoutSync;
// - verifyEveryPress (ble:tap-check).
// After the frame: re-sync, and while the pointer is > correctionThresholdPt (2 pt) off the target, make a
// corrective move and look again (at most maxCorrections, 3); a correction that cannot be planned or does not
// show up in the next frame is recorded in lastVerify.problem, never reported as done. A pointer that is not found is woken (iOS hides an idle one)
// with a tiny out-and-back nudge and looked for again. Still not found: if the position is lost, fail
// (cursor-lost); otherwise press on dead reckoning only while uncertainty <= blindPressLimitPt.
// Never homes inside apps: homing (planSpringBoardHoming) only runs from relocate({ onSpringBoard: true }), when
// the caller states the phone is on the Home screen and visual relocation failed.
//
// Link errors: a BleLinkError (recovered hiccup, nothing pressed) re-runs the stroke via link.runGesture (with a
// visual relocation first, as the position is then lost); BlePressUncertainError is never retried and surfaces
// as BleRemoteError kind 'press-uncertain'; BleLinkDownError surfaces as kind 'link-down' and drops the link so
// the next call reopens it.
//
// Captures: pointer frames come from a HelperEyes on the 'coredevice' service (the only capture that always draws
// the pointer), private to these hands; the brain never asks for them. The phone's own eyes (DVT) belong to the
// Phone. The serial port is opened on the first input and closed after idleCloseMs without input, so a
// dashboard process taking frames never holds it.

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { DevicectlApps, type DevicectlRunner } from '../apps/devicectl.js';
import { openDevicectlAppSession } from '../apps/devicectl-app-session.js';
import { planTouchGesture } from '../gestures.js';
import type { Point, PointerAction, Random } from '../humanize.js';
import {
    RemoteDeviceError,
    type AppSession,
    type AppSessionOptions,
    type AppState,
    type Eyes,
    type Hands,
    type PerformHint,
    type PhoneButton,
    type ScreenInfo,
    type ScreenOcclusion,
    type ScreenSize,
} from '../phone.js';
import { HelperEyes } from '../eyes/helper-eyes.js';
import { openLockScreenHelper, type LockScreenHelper } from '../helper/lock-screen-helper.js';
import { withLastFrame } from '../eyes/with-last-frame.js';
import { CursorTracker, type CursorObservation, type PressCorrection, type VerifyOptions } from './cursor-tracker.js';
import {
    BLE_REST_MS,
    DEFAULT_BLE_CALIBRATION,
    executePointerPlan,
    idealReportFor,
    nearestReachable,
    planPointerMove,
    planSpringBoardHoming,
    predictPositions,
    reportDisplacement,
    resolveCalibration,
    type BleCalibration,
    type PointerLink,
    type ResolvedBleCalibration,
    type ScreenBounds,
} from './pointer-planner.js';
import { BleLinkDownError, BleLinkError, BlePressUncertainError, openBleSerialLink } from './serial-link.js';

// ---- injectable parts

/** The part of BleSerialLink the hands use (a fake in tests). */
export interface BleLink extends PointerLink {
    /** Optional: send several move reports in one go, paced by the ESP32 (gapsMs[i] after report i). */
    moveBatch?(reports: ReadonlyArray<{ dx: number; dy: number }>, gapsMs: ReadonlyArray<number>, options?: { releaseAfterMs?: number }): Promise<void>;
    buttonDown(): Promise<void>;
    buttonUp(): Promise<void>;
    preClickCheck(): Promise<boolean>;
    runGesture<T>(fn: () => Promise<T>, tries?: number): Promise<T>;
    close(options?: { release?: boolean }): Promise<void>;
}

/** The pointer-frame source: eyes of which only frame() is used (a HelperEyes, or a fake). */
export type PointerEyes = Pick<Eyes, 'frame' | 'close'>;

/** The part of CursorTracker the hands use. */
export interface PointerTracker {
    readonly position: Point | null;
    readonly lost: boolean;
    predict(p: Point): void;
    reset(): void;
    observe(png: Buffer): Promise<CursorObservation>;
    correctionTo(target: Point, options?: VerifyOptions): PressCorrection;
}

/** The AssistiveTouch pointer's look (devices.json blePointer). */
export interface BlePointerLook {
    radiusPt: number;
    border?: { color: [number, number, number]; widthPt?: number; tolerance?: number };
}

export interface BleVerifyPolicy {
    /** Largest acceptable pointer uncertainty before a plain tap, points (buttons are >= ~28 pt). */
    pressTolerancePt: number;
    /** ... before a key press while typing (keys are ~31 x 42 pt). */
    keyTolerancePt: number;
    /** After a frame, correct a key press only when farther than this, points: the typing engine already aims
     * ~+-5 pt around the key centre on purpose, and each correction costs another frame (~1 s). */
    keyCorrectionPt: number;
    /** ... before the press that starts a swipe. */
    swipeTolerancePt: number;
    /** After a frame, correct when the pointer is farther than this from the target, points. */
    correctionThresholdPt: number;
    /** ... for the press that starts a drag (a swipe start a few points off changes nothing). */
    swipeCorrectionPt: number;
    /** Corrective moves before a press, each re-observed in a fresh frame. */
    maxCorrections: number;
    /** Grab a frame after this many dead-reckoned moves even if the uncertainty looks fine. */
    maxMovesWithoutSync: number;
    /** Uncertainty added per glide, points, plus driftPerPt per point travelled. */
    driftBasePt: number;
    driftPerPt: number;
    /** Uncertainty added per point dragged (drag reports are bigger and less predictable). */
    dragDriftPerPt: number;
    /** Uncertainty right after the pointer was seen in a frame. */
    syncedUncertaintyPt: number;
    /** Pointer not found but the position is not lost: still press when the uncertainty is at most this. */
    blindPressLimitPt: number;
    /** Wait between the last report and a pointer frame, ms. */
    grabSettleMs: number;
    /** Wait after a wake nudge before a frame, ms (iOS fades the pointer back in). */
    wakeSettleMs: number;
    /** Nudge-and-look attempts before the pointer counts as not found (iOS can ignore the first nudge). */
    wakeAttempts: number;
    /** No report for this long: the pointer may be hidden, nudge it before a frame. */
    wakeIdleMs: number;
    /** Grab a frame before every press (slow; ble:tap-check). */
    verifyEveryPress: boolean;
    /**
     * After a tap or swipe released right of this share of the screen width, glide the pointer back toward the middle
     * (x 42-62 %): iOS draws the pointer into every frame for ~15 s, and resting on TikTok's / Reels' right rail it
     * hides the buttons the flows look for (seen: the rail detector picked a wrong column). Not while typing.
     * 0 or >= 1 turns it off.
     */
    restOffRightShare: number;
    /** Largest drag report (vector length, units). Default: the calibration's maxStep (linear range, ~1240 pt/s
     * at 17 ms per report with the default 1.09 x 22 - 2.8 pt). Clamped to BLE_ACCELERATION_ONSET_UNITS (26):
     * iOS accelerates from ~28 units, where the model no longer predicts the drag. */
    dragMaxStep?: number;
    /** Time between drag reports when the link batches them (ESP32-paced), ms. Default BLE_DRAG_BATCH_INTERVAL_MS. */
    dragIntervalMs?: number;
}

export const DEFAULT_BLE_VERIFY_POLICY: BleVerifyPolicy = {
    pressTolerancePt: 6,
    keyTolerancePt: 8,
    keyCorrectionPt: 5,
    swipeTolerancePt: 15,
    correctionThresholdPt: 2,
    swipeCorrectionPt: 8,
    maxMovesWithoutSync: 6,
    driftBasePt: 2,
    // 1% was the quiet-radio drift. When iOS rations the link (clumps of ~3 connection events, then ~85 ms
    // gaps; seen 2026-12-01 in bluetoothd's per-link stats) reports arrive bunched, iOS accelerates the bunches and
    // a 209 pt glide landed 17 pt past the target. 4% verifies taps after glides over ~100 pt.
    driftPerPt: 0.04,
    dragDriftPerPt: 0.05,
    syncedUncertaintyPt: 1,
    blindPressLimitPt: 10,
    grabSettleMs: 250,
    wakeSettleMs: 800,
    wakeAttempts: 3,
    maxCorrections: 3,
    wakeIdleMs: 1500,
    verifyEveryPress: false,
    restOffRightShare: 0.72,
};

export type BleRemoteErrorKind = 'press-uncertain' | 'link-down' | 'link-unstable' | 'cursor-lost' | 'unsupported';

/** A RemoteDeviceError with the BLE failure kind; `cause` is the serial-link error when there is one. */
export class BleRemoteError extends RemoteDeviceError {
    constructor(readonly kind: BleRemoteErrorKind, message: string, options?: { cause?: unknown }) {
        super(message, options);
        this.name = 'BleRemoteError';
    }
}

export interface BleRemoteStats {
    strokes: number;
    presses: number;
    /** Pointer frames grabbed / pointer found and re-synced / corrective moves / wake nudges. */
    grabs: number;
    syncs: number;
    corrections: number;
    nudges: number;
    /** Presses made without a fresh frame while one was due (pointer not visible). */
    blindPresses: number;
    relocations: number;
    homings: number;
    /** Strokes re-run after a recovered link hiccup. */
    retries: number;
    /** Glides off the right rail after a press (policy.restOffRightShare). */
    rests: number;
}

export interface BleVerifyRecord {
    target: Point;
    /** Dead-reckoned position when the frame was taken. */
    predicted: Point | null;
    /** Where the frame showed the pointer. */
    detected: Point | null;
    /** Distance detected -> target before any correction, points. */
    missPt: number;
    /** At least one corrective move was made. */
    corrected: boolean;
    /** Corrective moves made (each one re-observed in a fresh frame). */
    corrections: number;
    /** Each correction: the miss before it, the move planned, and what the next frame showed. */
    attempts: Array<{ fromPt: number; planned: { dx: number; dy: number } | null; reports: number; observed: Point | null; movedPt: number | null; error?: string }>;
    /** Last frame's position after the corrections (null when the pointer was not found in it). */
    final: Point | null;
    /** Distance final -> target, points (null when not found). */
    finalMissPt: number | null;
    /** Ended within correctionThresholdPt of the target. */
    withinTolerance: boolean;
    /** Why the corrections stopped short, when they did. */
    problem?: string;
}

export interface BleHandsOptions {
    udid: string;
    /** ESP32 serial port (devices.json bleSerialPort, else env BLE_SERIAL_PORT). */
    serialPort?: string;
    calibration?: BleCalibration;
    pointer?: BlePointerLook;
    policy?: Partial<BleVerifyPolicy>;
    /** Screen in points; default: asked from `readScreen` on first use. */
    screen?: ScreenInfo;
    /** Reads the screen size when `screen` is not given (openBlePhone reads it off a DVT frame and gives `screen`). */
    readScreen?: () => Promise<ScreenInfo>;
    /** Rounded-corner radius for the pointer bounds, points; default the calibration's homeX. */
    cornerRadiusPt?: number;
    /** Close the serial port after this long without input, ms (0 = keep it open). Default 20 s. */
    idleCloseMs?: number;
    openLink?: () => Promise<BleLink>;
    /** CoreDevice frames (pointer drawn), private to these hands. Default: a HelperEyes on the 'coredevice' service. */
    pointerEyes?: PointerEyes;
    tracker?: PointerTracker;
    /** Tests: a fake devicectl runner (apps/devicectl.ts). */
    devicectl?: DevicectlRunner;
    /**
     * Opens the hands that work the lock screen (withLockScreenHands). Default: the phone's device helper
     * over the USB cable (helper/lock-screen-helper.ts). null: none, the phone is then unlocked by hand.
     */
    lockScreenHelper?: (() => Promise<LockScreenHelper>) | null;
    random?: Random;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    log?: (message: string) => void;
}

interface Stroke {
    /** Moves and pauses with the button up, before the press. */
    lead: PointerAction[];
    /** pointerDown .. pointerUp (inclusive); undefined for trailing moves with no press. */
    down?: PointerAction[];
}

/** Splits pointer actions into strokes (one press each). A pointerDown without its pointerUp is closed. */
export function splitStrokes(actions: readonly PointerAction[]): Stroke[] {
    const strokes: Stroke[] = [];
    let current: Stroke = { lead: [] };
    for (const action of actions) {
        if (current.down) {
            current.down.push(action);
            if (action.type === 'pointerUp') {
                strokes.push(current);
                current = { lead: [] };
            }
        } else if (action.type === 'pointerDown') {
            current.down = [action];
        } else if (action.type !== 'pointerUp') {
            current.lead.push(action);
        }
    }
    if (current.down) {
        current.down.push({ type: 'pointerUp', button: 0 });
        strokes.push(current);
    } else if (current.lead.length) {
        strokes.push(current);
    }
    return strokes;
}

/** Timed keyframes of a down phase: where the finger should be `t` ms after the press. */
export function downPhaseKeyframes(down: readonly PointerAction[], start: Point): Array<Point & { t: number }> {
    const frames: Array<Point & { t: number }> = [{ ...start, t: 0 }];
    let t = 0;
    let at = { ...start };
    for (const action of down) {
        if (action.type === 'pause') {
            if (action.duration > 0) {
                t += action.duration;
                frames.push({ ...at, t });
            }
        } else if (action.type === 'pointerMove') {
            t += Math.max(0, action.duration);
            at = { x: action.x, y: action.y };
            frames.push({ ...at, t });
        }
    }
    return frames;
}

function keyframeAt(frames: ReadonlyArray<Point & { t: number }>, t: number): Point {
    if (t <= frames[0]!.t) return { x: frames[0]!.x, y: frames[0]!.y };
    for (let i = 1; i < frames.length; i += 1) {
        const a = frames[i - 1]!;
        const b = frames[i]!;
        if (t <= b.t) {
            const u = b.t === a.t ? 1 : (t - a.t) / (b.t - a.t);
            return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
        }
    }
    const last = frames.at(-1)!;
    return { x: last.x, y: last.y };
}

/** Distance along `frames` at each frame (0 at the first). */
function arcLengths(frames: ReadonlyArray<Point>): number[] {
    const arc = [0];
    for (let i = 1; i < frames.length; i += 1) arc.push(arc[i - 1]! + Math.hypot(frames[i]!.x - frames[i - 1]!.x, frames[i]!.y - frames[i - 1]!.y));
    return arc;
}

/** Distance along timed `frames` at time `t` (linear between frames, like keyframeAt). */
function arcAtTime(frames: ReadonlyArray<Point & { t: number }>, arc: readonly number[], t: number): number {
    if (t <= frames[0]!.t) return 0;
    for (let i = 1; i < frames.length; i += 1) {
        const a = frames[i - 1]!;
        const b = frames[i]!;
        if (t <= b.t) return arc[i - 1]! + (arc[i]! - arc[i - 1]!) * (b.t === a.t ? 1 : (t - a.t) / (b.t - a.t));
    }
    return arc.at(-1)!;
}

/** The point `s` along `frames`. */
function pointAtArc(frames: ReadonlyArray<Point>, arc: readonly number[], s: number): Point {
    for (let i = 1; i < frames.length; i += 1) {
        if (s <= arc[i]!) {
            const a = frames[i - 1]!;
            const b = frames[i]!;
            const u = arc[i] === arc[i - 1] ? 1 : (s - arc[i - 1]!) / (arc[i]! - arc[i - 1]!);
            return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
        }
    }
    const last = frames.at(-1)!;
    return { x: last.x, y: last.y };
}

function pathLength(frames: ReadonlyArray<Point>): number {
    let total = 0;
    for (let i = 1; i < frames.length; i += 1) total += Math.hypot(frames[i]!.x - frames[i - 1]!.x, frames[i]!.y - frames[i - 1]!.y);
    return total;
}

/**
 * Integer report for one drag tick that moves about `want` points, honouring cal.minStep like glides do (reports
 * under 8 units long are erratic on hardware). 'vector' model: both components are simply rounded, and the
 * report's length must be >= minStep (pointer-planner.ts, 2026-12-02 hardware update), so a bowed swipe follows
 * its curve. 'axis' model: every non-zero component is >= minStep; a minor component that would be under minStep
 * becomes 0, or +-minStep once the wanted one reaches half of it. The error is carried to the next tick. The
 * vector length is kept <= maxStep. Null when the wanted move is below the smallest linear report.
 */
export function quantizeDragReport(cal: ResolvedBleCalibration, want: Point, maxStep: number): { dx: number; dy: number } | null {
    const ideal = idealReportFor(cal, want);
    if (cal.gainModel === 'vector') {
        let dx = Math.round(ideal.x);
        let dy = Math.round(ideal.y);
        if (Math.hypot(dx, dy) < cal.minStep) return null;
        // Shrink the major component until the report is back inside the linear range.
        while (Math.hypot(dx, dy) > maxStep) {
            if (Math.abs(dx) >= Math.abs(dy)) dx -= Math.sign(dx); else dy -= Math.sign(dy);
        }
        if (Math.hypot(dx, dy) < cal.minStep) return null;
        const moved = reportDisplacement(cal, dx, dy);
        if (Math.hypot(want.x - moved.x, want.y - moved.y) >= Math.hypot(want.x, want.y)) return null;
        return { dx, dy };
    }
    const snap = (c: number) => {
        const r = Math.round(c);
        if (Math.abs(r) >= cal.minStep) return r;
        return Math.abs(c) >= cal.minStep / 2 ? Math.sign(c) * cal.minStep : 0;
    };
    let dx = snap(ideal.x);
    let dy = snap(ideal.y);
    if (Math.max(Math.abs(dx), Math.abs(dy)) < cal.minStep) return null;
    // Shrink the major component (never below minStep) until the report is back inside the linear range.
    while (Math.hypot(dx, dy) > maxStep) {
        const majorX = Math.abs(dx) >= Math.abs(dy);
        const major = majorX ? dx : dy;
        if (Math.abs(major) <= cal.minStep) {
            // Both components at minStep and still too long (tiny maxStep): drop the minor one.
            if (majorX) dy = 0; else dx = 0;
            continue;
        }
        if (majorX) dx -= Math.sign(dx); else dy -= Math.sign(dy);
    }
    if (dx === 0 && dy === 0) return null;
    // Sending it must get closer than skipping the tick (no overshooting a small want with a minStep report).
    const d = reportDisplacement(cal, dx, dy);
    if (Math.hypot(want.x - d.x, want.y - d.y) >= Math.hypot(want.x, want.y)) return null;
    return { dx, dy };
}

/**
 * Shortest feed swipe on a BLE phone, points. AssistiveTouch drags top out at ~1.4 pt/ms (one linear report per
 * ~17 ms) and TikTok ignored a share of the right-thumb profile's 110-190 pt flicks (11 Pro Max, 2026-11-30: 6/8
 * and 5/6 paged), while straight drags of 160 pt and more always paged.
 */
export const BLE_MIN_SWIPE_TRAVEL_PT = 200;

/**
 * Lowest feed-swipe start on a BLE phone, points (414 x 896 screens). The right-thumb profile starts at y 568-677;
 * the lower starts pressed TikTok's caption block, where a location pill ("Paris") opened instead of the feed moving
 * (seen 2026-11-30). With 200+ pt of travel a start at <= 600 still ends well inside the video.
 */
export const BLE_MAX_SWIPE_START_Y_PT = 600;

/** iOS accelerates the pointer from about 28 units per report (11 Pro Max: 28u moved 32.4 pt, 30u 37.9 pt). */
export const BLE_ACCELERATION_ONSET_UNITS = 26;

/** Drag report spacing on a batching link: the 15 ms connection interval iOS grants (one report per event). */
export const BLE_DRAG_BATCH_INTERVAL_MS = 15;

function uniform(min: number, max: number, random: Random): number {
    return min + random() * (max - min);
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** Points-per-pixel from a screenshot width: every 3x iPhone captures >= 1080 px wide, 2x ones <= 828. */
export function screenInfoFromPixels(width: number, height: number): ScreenInfo {
    const scale = width >= 1000 ? 3 : 2;
    return { screenSize: { width: Math.round(width / scale), height: Math.round(height / scale) }, scale };
}

export class BleHands implements Hands {
    /**
     * A mouse presses no hardware button and reads no lock state. With a lock screen helper (the default),
     * the lock state is read and the phone is unlocked and locked through it (withLockScreenHands).
     */
    readonly can: { buttons: boolean; lockState: boolean; unlock: boolean };
    /** Feed swipes: at least this long, starting no lower than this (see the two constants). */
    readonly limits = { minSwipeTravelPt: BLE_MIN_SWIPE_TRAVEL_PT, maxSwipeStartYPt: BLE_MAX_SWIPE_START_Y_PT };
    readonly udid: string;
    readonly calibration: ResolvedBleCalibration;
    readonly policy: BleVerifyPolicy;
    readonly stats: BleRemoteStats = {
        strokes: 0, presses: 0, grabs: 0, syncs: 0, corrections: 0, nudges: 0, blindPresses: 0, relocations: 0, homings: 0, retries: 0, rests: 0,
    };
    /** The last verify frame before a press (what dead reckoning said, what the frame showed, the miss). */
    lastVerify: BleVerifyRecord | undefined;
    /** The last drag as sent: planned length (ms) of the down phase, reports sent, and how long sending them took. */
    lastDrag: { plannedMs: number; reports: number; sentMs: number; lengthPt: number } | undefined;
    /** Pointer uncertainty, points (see the header). */
    uncertaintyPt = Number.POSITIVE_INFINITY;
    movesSinceSync = 0;
    /** Apps over devicectl. */
    readonly apps: DevicectlApps;
    /** The random source of every move and timing here (gesture plans for these hands should use it too). */
    readonly random: Random;

    private readonly serialPort: string | undefined;
    private readonly openLinkImpl: () => Promise<BleLink>;
    private readonly pointerEyes: PointerEyes;
    private trackerImpl: PointerTracker | undefined;
    private readonly pointerLook: BlePointerLook | undefined;
    private readonly sleep: (ms: number) => Promise<void>;
    private readonly now: () => number;
    private readonly log: (message: string) => void;
    private readonly idleCloseMs: number;
    private readonly cornerRadiusPt: number | undefined;
    private readonly readScreen: (() => Promise<ScreenInfo>) | undefined;
    private readonly lockScreenHelper: (() => Promise<LockScreenHelper>) | undefined;
    private screen: ScreenInfo | undefined;
    private link: BleLink | undefined;
    private opening: Promise<BleLink> | undefined;
    private idleTimer: NodeJS.Timeout | undefined;
    private lastReportAt = Number.NEGATIVE_INFINITY;
    private queue: Promise<unknown> = Promise.resolve();

    constructor(options: BleHandsOptions) {
        this.udid = options.udid;
        this.calibration = resolveCalibration(options.calibration ?? DEFAULT_BLE_CALIBRATION);
        this.policy = { ...DEFAULT_BLE_VERIFY_POLICY, ...options.policy };
        this.serialPort = options.serialPort ?? process.env.BLE_SERIAL_PORT;
        this.random = options.random ?? Math.random;
        this.sleep = options.sleep ?? ((ms) => delay(ms).then(() => undefined));
        this.now = options.now ?? Date.now;
        this.log = options.log ?? ((message) => console.log(`[ble] ${message}`));
        this.idleCloseMs = options.idleCloseMs ?? 20_000;
        this.cornerRadiusPt = options.cornerRadiusPt;
        this.screen = options.screen;
        this.readScreen = options.readScreen;
        this.openLinkImpl = options.openLink ?? (() => openBleSerialLink(this.serialPort, { log: this.log }));
        // The pointer frames are kept as the last frame for the dashboard, as before.
        this.pointerEyes = options.pointerEyes
            ?? withLastFrame(new HelperEyes({ udid: options.udid, service: 'coredevice' }), options.udid);
        this.pointerLook = options.pointer;
        this.trackerImpl = options.tracker;
        this.apps = new DevicectlApps(options.udid, { run: options.devicectl, sleep: this.sleep });
        this.lockScreenHelper = options.lockScreenHelper === null
            ? undefined
            : options.lockScreenHelper ?? (() => openLockScreenHelper(options.udid));
        const helper = Boolean(this.lockScreenHelper);
        this.can = { buttons: false, lockState: helper, unlock: helper };
        if (!helper) this.withLockScreenHands = undefined;
    }

    /** The pointer estimate (built once the screen width is known: it sets the frames' px per point). */
    get tracker(): PointerTracker {
        this.trackerImpl ??= new CursorTracker({
            screenWidthPt: this.screen?.screenSize.width ?? 414,
            ...(this.pointerLook ? { radiusPt: this.pointerLook.radiusPt } : {}),
            ...(this.pointerLook?.border ? { border: this.pointerLook.border } : {}),
        });
        return this.trackerImpl;
    }

    // ---- screen

    /** The screen in points: given at build time, else read once through `readScreen`. */
    async screenInfo(): Promise<ScreenInfo> {
        if (this.screen) return this.screen;
        if (!this.readScreen) throw new RemoteDeviceError('The BLE hands were not told the screen size');
        this.screen = await this.readScreen();
        return this.screen;
    }

    /** A CoreDevice frame (pointer drawn). Re-syncs the pointer estimate on the way when no gesture runs. */
    async captureWithPointer(): Promise<{ frame: Buffer; observation?: CursorObservation }> {
        await this.screenInfo();
        return this.exclusive(async () => {
            const frame = await this.pointerEyes.frame();
            this.stats.grabs += 1;
            const observation = await this.tracker.observe(frame);
            if (observation.resynced) {
                this.markSynced();
                if (this.link?.positionLost) this.link.markPositionKnown();
            }
            return { frame, observation };
        });
    }

    // ---- Hands

    /**
     * Plays one planned gesture with the pointer: a tap's tolerance before each press, then rests off the right
     * rail. With the hint `press: 'key'`: the key tolerance and correction threshold, and no rest glide.
     */
    perform(actions: readonly PointerAction[], hint?: PerformHint): Promise<void> {
        return this.exclusive(() => this.playHinted(actions, hint));
    }

    private playHinted(actions: readonly PointerAction[], hint?: PerformHint): Promise<void> {
        if (hint?.press === 'key') return this.performKey(actions);
        return this.play(actions, { tolerancePt: this.policy.pressTolerancePt, rest: true });
    }

    /** Like perform, with the pointer tolerance of the gesture's press (policy.swipeTolerancePt for a swipe start). */
    async performWith(actions: readonly PointerAction[], tolerancePt: number): Promise<void> {
        await this.screenInfo();
        await this.exclusive(() => this.play(actions, { tolerancePt, rest: true }));
    }

    /**
     * One key press while typing: the key tolerance and correction threshold, no rest glide. Not queued by
     * itself: call it inside exclusive(), which the whole typing run holds.
     */
    performKey(actions: readonly PointerAction[]): Promise<void> {
        return this.play(actions, { tolerancePt: this.policy.keyTolerancePt, correctAbovePt: this.policy.keyCorrectionPt });
    }

    /**
     * Runs `fn` alone: gestures queue behind it (typing holds it for a whole text). `fn` gets the hands to
     * use meanwhile: the same hands, whose perform plays at once instead of queueing behind `fn` itself.
     */
    exclusive<T>(fn: (held: Hands) => Promise<T>): Promise<T> {
        const run = () => fn(this.heldHands());
        const result = this.queue.then(run, run);
        this.queue = result.catch(() => undefined);
        return result;
    }

    private held: Hands | undefined;

    private heldHands(): Hands {
        this.held ??= new Proxy(this, {
            get: (target, property) => {
                if (property === 'perform') return (actions: readonly PointerAction[], hint?: PerformHint) => target.playHinted(actions, hint);
                if (property === 'exclusive') return <T>(fn: (held: Hands) => Promise<T>) => fn(target.heldHands());
                const value = Reflect.get(target, property, target) as unknown;
                return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
            },
        }) as Hands;
        return this.held;
    }

    /** Where the pointer may be drawn in a frame now (points), for matchers that must look past it. */
    occlusion(): ScreenOcclusion[] {
        const at = this.tracker.position;
        if (!at) return [];
        const radius = this.pointerLook?.radiusPt ?? 10;
        const slack = Number.isFinite(this.uncertaintyPt) ? Math.min(this.uncertaintyPt, 20) : 20;
        return [{ x: at.x, y: at.y, radiusPt: radius + slack + 2 }];
    }

    async button(name: PhoneButton): Promise<void> {
        throw new BleRemoteError('unsupported', `${name} needs a hardware button press; a BLE mouse can't press it (no WDA on this phone)`);
    }

    async goHome(): Promise<void> {
        throw new BleRemoteError('unsupported', 'Going to the Home Screen needs a hardware button press; a BLE mouse can\'t press it (no WDA on this phone)');
    }

    /** Read through the lock screen helper (opened for this one question, then closed). */
    async isLocked(): Promise<boolean> {
        if (!this.withLockScreenHands) {
            throw new BleRemoteError('unsupported', 'Lock state needs the lock screen helper; this BLE phone has none. Unlock it by hand before automation');
        }
        return this.withLockScreenHands((hands) => hands.isLocked());
    }

    /**
     * Lends the hands of the lock screen helper (buttons, lock state, touches on the lock screen) for the
     * time of `fn`. The helper is opened here and closed completely before this returns; pointer gestures
     * wait meanwhile. Undefined when these hands were built without a helper.
     */
    withLockScreenHands: (<T>(fn: (hands: Hands) => Promise<T>) => Promise<T>) | undefined = (fn) => this.exclusive(async () => {
        let helper: LockScreenHelper;
        try {
            helper = await this.lockScreenHelper!();
        } catch (error) {
            throw new RemoteDeviceError(`Could not open the lock screen helper: ${errorMessage(error)}`, { cause: error });
        }
        try {
            return await fn(helper.hands);
        } finally {
            await helper.close();
            // A wake or an unlock shows the pointer again, and helper touches may have moved it: the next
            // press looks for it in a frame first.
            this.uncertaintyPt = Number.POSITIVE_INFINITY;
        }
    });

    // ---- gestures for the BLE tools

    /** One tap at (x, y), points. `humanize` varies the press length (same as WDA). */
    async tap(point: Point, options: { humanize?: boolean; tolerancePt?: number } = {}): Promise<void> {
        await this.performWith(planTouchGesture({ type: 'tap', ...point, humanize: options.humanize }, await this.screenSize(), this.random).actions,
            options.tolerancePt ?? this.policy.pressTolerancePt);
    }

    /** Two taps at the same spot within iOS's double-tap window (press 50-90 ms, 90-150 ms between). */
    async doubleTap(point: Point, options: { tolerancePt?: number } = {}): Promise<void> {
        await this.screenSize();
        const target = this.reachable(point);
        await this.exclusive(() => this.withLink(async (link) => {
            await link.runGesture(async () => {
                await this.glideTo(link, target);
                await this.preparePress(link, target, options.tolerancePt ?? this.policy.pressTolerancePt);
                await this.pressHold(link, uniform(50, 90, this.random));
            });
            // From here a press has landed: a link hiccup must not re-run the gesture (that would be a third tap).
            try {
                await this.sleep(uniform(90, 150, this.random));
                await link.buttonDown();
                this.stats.presses += 1;
                await this.pressHold(link, uniform(50, 90, this.random));
            } catch (error) {
                if (error instanceof BleLinkError) throw new BlePressUncertainError(`double tap cut after the first tap: ${error.message}`);
                throw error;
            }
            await this.sleep(uniform(60, 100, this.random));
            this.scheduleIdleClose();
        }));
    }

    /** Press and hold at (x, y): default hold 600-900 ms. */
    async longPress(point: Point, options: { holdMs?: number; tolerancePt?: number } = {}): Promise<void> {
        const hold = Math.max(300, options.holdMs ?? uniform(600, 900, this.random));
        await this.performWith([
            { type: 'pointerMove', duration: 0, x: point.x, y: point.y },
            { type: 'pointerDown', button: 0 },
            { type: 'pause', duration: Math.round(hold) },
            { type: 'pointerUp', button: 0 },
        ], options.tolerancePt ?? this.policy.pressTolerancePt);
    }

    /** Press-drag from `from` to `to` over ~durationMs (humanize like WDA: undefined = straight, 'path', 'full'). */
    async swipe(from: Point, to: Point, durationMs: number, options: { humanize?: 'path' | 'full' } = {}): Promise<void> {
        const screen = await this.screenSize();
        const { actions } = planTouchGesture({
            type: 'swipe', startX: from.x, startY: from.y, endX: to.x, endY: to.y, durationMs, humanize: options.humanize,
        }, screen, this.random);
        await this.performWith(actions, this.policy.swipeTolerancePt);
    }

    /**
     * Find the pointer again (wake nudge + full-frame search, twice). Only with `onSpringBoard: true` (the
     * caller states the phone shows the Home screen) does it fall back to homing into the top-left corner.
     */
    async relocate(options: { onSpringBoard?: boolean } = {}): Promise<Point> {
        await this.screenSize();
        return this.exclusive(() => this.withLink(async (link) => {
            await this.relocateOn(link, options.onSpringBoard === true);
            this.scheduleIdleClose();
            return this.tracker.position!;
        }));
    }

    /**
     * Everything a tap does except the press: glide to `target`, then the verify/correct step when the policy
     * says a frame is due. For ble:tap-check's dry run. Returns the dead-reckoned position and lastVerify.
     */
    async aimAt(target: Point, options: { tolerancePt?: number } = {}): Promise<{ predicted: Point; verify?: BleVerifyRecord }> {
        await this.screenSize();
        const point = this.reachable(target);
        return this.exclusive(() => this.withLink(async (link) => {
            let predicted = point;
            this.lastVerify = undefined;
            await link.runGesture(async () => {
                await this.glideTo(link, point);
                predicted = this.tracker.position!;
                if (this.verifyDue(link, options.tolerancePt ?? this.policy.pressTolerancePt)) await this.verify(link, point);
            });
            this.scheduleIdleClose();
            return { predicted, ...(this.lastVerify ? { verify: this.lastVerify } : {}) };
        }));
    }

    // ---- apps (devicectl)

    /** Opens the app: `launch` = cold relaunch, else attach (launch if not running, bring to the front). */
    openApp(bundleId: string, options: AppSessionOptions): Promise<AppSession> {
        return openDevicectlAppSession(this.apps, this.udid, bundleId, options);
    }

    /** unknown (not installed), notRunning or running; running counts as foreground when these hands brought it to the front last. */
    appState(bundleId: string): Promise<AppState> {
        return this.apps.appState(bundleId);
    }

    /** Cold start (terminates a running copy first). */
    launchApp(bundleId: string): Promise<void> {
        return this.apps.launchApp(bundleId);
    }

    /** Brings the app to the front, launching it if needed. */
    activateApp(bundleId: string): Promise<void> {
        return this.apps.activateApp(bundleId);
    }

    /** Closes the app; false when it wasn't running. */
    terminateApp(bundleId: string): Promise<boolean> {
        return this.apps.terminateApp(bundleId);
    }

    /** Opens a URL in `bundleId` (an http(s) URL without one opens in Safari). */
    async openUrl(url: string, options: { bundleId?: string } = {}): Promise<void> {
        if (!options.bundleId && !/^https?:/i.test(url)) {
            throw new BleRemoteError('unsupported', 'Opening this URL over CoreDevice needs the bundle id of the app that handles it');
        }
        await this.apps.openUrl(url, options);
    }

    /** Release the button, close the serial port and the pointer-frame helper. */
    async close(): Promise<void> {
        if (this.idleTimer) clearTimeout(this.idleTimer);
        await this.dropLink();
        await this.pointerEyes.close();
    }

    // ---- internals

    private async screenSize(): Promise<ScreenSize> {
        return (await this.screenInfo()).screenSize;
    }

    private bounds(): ScreenBounds {
        const size = this.screen?.screenSize ?? { width: 414, height: 896 };
        return { width: size.width, height: size.height, cornerRadius: Math.max(0, this.cornerRadiusPt ?? this.calibration.homeX) };
    }

    private reachable(p: Point): Point {
        return nearestReachable(p, this.bounds(), 1);
    }

    /** Planner options for a move starting now: the rest bonus applies when the pointer has been still. */
    private moveOptions(link: BleLink) {
        return {
            random: this.random, reportIntervalMs: link.reportIntervalMs, bounds: this.bounds(),
            fromRest: this.now() - this.lastReportAt >= BLE_REST_MS,
        };
    }

    /** Play pointer actions stroke by stroke; each stroke is retried on a recovered link hiccup. */
    private async play(actions: readonly PointerAction[], options: { tolerancePt: number; rest?: boolean; correctAbovePt?: number }): Promise<void> {
        if (!this.screen) await this.screenInfo();
        await this.withLink(async (link) => {
            const strokes = splitStrokes(actions);
            for (const stroke of strokes) {
                let attempt = 0;
                await link.runGesture(async () => {
                    if (attempt++ > 0) this.stats.retries += 1;
                    await this.playStroke(link, stroke, options.tolerancePt, options.correctAbovePt);
                });
            }
            // The press has landed: a hiccup while resting must not replay the gesture, so it is best effort.
            if (options.rest && strokes.at(-1)?.down) {
                await this.restOffRail(link).catch((error: unknown) => this.log(`resting the pointer failed: ${errorMessage(error)}`));
            }
        });
        this.scheduleIdleClose();
    }

    private async playStroke(link: BleLink, stroke: Stroke, tolerancePt: number, correctAbovePt = this.policy.correctionThresholdPt): Promise<void> {
        this.stats.strokes += 1;
        let target: Point | undefined;
        for (const action of stroke.lead) {
            if (action.type === 'pointerMove') {
                target = this.reachable(action);
                await this.glideTo(link, target);
            } else if (action.type === 'pause' && action.duration > 0) {
                await this.sleep(action.duration);
            }
        }
        if (!stroke.down) return;
        if (!target) {
            await this.ensureKnown(link);
            target = this.tracker.position!;
        }
        // A stroke whose button-down phase moves is a drag (a swipe, also when it comes through touch()): its start
        // only needs the swipe tolerance, not a tap's.
        const drag = pathLength(downPhaseKeyframes(stroke.down, target)) > 10;
        await this.preparePress(link, target, drag ? Math.max(tolerancePt, this.policy.swipeTolerancePt) : tolerancePt,
            drag ? this.policy.swipeCorrectionPt : correctAbovePt);
        await this.dragAndRelease(link, stroke.down);
    }

    /** Verify (per the policy), settle 80-140 ms, health check, press. */
    private async preparePress(link: BleLink, target: Point, tolerancePt: number, correctAbovePt = this.policy.correctionThresholdPt): Promise<void> {
        if (this.verifyDue(link, tolerancePt)) await this.verify(link, target, correctAbovePt);
        await this.sleep(uniform(80, 140, this.random));
        if (!(await link.preClickCheck())) {
            throw new BleLinkError('link health check failed before the press (pointer position unknown)');
        }
        await link.buttonDown();
        this.stats.presses += 1;
    }

    /** Hold (already pressed) then release twice (idempotent) so a press never outlives the tap. */
    private async pressHold(link: BleLink, holdMs: number): Promise<void> {
        try {
            await this.sleep(holdMs);
        } finally {
            await link.buttonUp();
        }
    }

    private verifyDue(link: BleLink, tolerancePt: number): boolean {
        return this.policy.verifyEveryPress
            || link.positionLost
            || this.tracker.lost
            || this.uncertaintyPt > tolerancePt
            || this.movesSinceSync >= this.policy.maxMovesWithoutSync;
    }

    /** Grab a pointer frame, re-sync, correct toward `target` when > correctionThresholdPt off. */
    private async verify(link: BleLink, target: Point, correctAbovePt = this.policy.correctionThresholdPt): Promise<void> {
        const predicted = this.tracker.position;
        const uncertainty = this.uncertaintyPt;
        const moves = this.movesSinceSync;
        this.lastVerify = undefined;
        if (this.now() - this.lastReportAt > this.policy.wakeIdleMs) {
            await this.wakeNudge(link);
            await this.sleep(this.policy.wakeSettleMs);
        } else {
            await this.sleep(this.policy.grabSettleMs);
        }
        let observation = await this.observeFrame(link);
        // iOS sometimes keeps the pointer hidden after one nudge: nudge again (wakeAttempts in all).
        for (let attempt = 1; !observation.resynced && attempt < this.policy.wakeAttempts; attempt += 1) {
            await this.wakeNudge(link);
            await this.sleep(this.policy.wakeSettleMs);
            observation = await this.observeFrame(link);
        }
        if (observation.resynced && !link.positionLost) {
            this.lastVerify = await this.correctLoop(link, target, predicted, observation, correctAbovePt);
            if (process.env.BLE_VERIFY_LOG) {
                const v = this.lastVerify;
                this.log(`verify (${target.x.toFixed(0)},${target.y.toFixed(0)}): miss ${v.missPt.toFixed(1)} pt (expected <= ${uncertainty.toFixed(1)} after ${moves} moves), ${v.corrections} corrections, final ${v.finalMissPt?.toFixed(1) ?? '-'} pt`);
            }
            return;
        }
        if (link.positionLost || this.tracker.lost) {
            throw new BleRemoteError('cursor-lost', 'The pointer position is unknown and the pointer was not found on screen; not pressing blind (no homing inside apps)');
        }
        if (this.uncertaintyPt <= this.policy.blindPressLimitPt) {
            this.stats.blindPresses += 1;
            this.log(`pointer not visible; pressing on dead reckoning (uncertainty ${this.uncertaintyPt.toFixed(1)} pt)`);
            return;
        }
        throw new BleRemoteError('cursor-lost', `The pointer was not found on screen and dead reckoning is too uncertain (${this.uncertaintyPt.toFixed(1)} pt) to press`);
    }

    /**
     * Correct toward `target` until a fresh frame shows the pointer within correctionThresholdPt, at most
     * maxCorrections times. Every correction is re-observed (never trusted blind), and a correction that could
     * not be planned, or that did not visibly move the pointer, is recorded instead of being reported as done.
     */
    private async correctLoop(link: BleLink, target: Point, predicted: Point | null, first: CursorObservation, tolerance = this.policy.correctionThresholdPt): Promise<BleVerifyRecord> {
        const detected = first.detection ? { x: first.detection.x, y: first.detection.y } : null;
        let at = this.tracker.position!;
        const missPt = Math.hypot(target.x - at.x, target.y - at.y);
        const attempts: BleVerifyRecord['attempts'] = [];
        let seen: Point | null = at;
        let problem: string | undefined;
        while (Math.hypot(target.x - at.x, target.y - at.y) > tolerance) {
            if (attempts.length >= this.policy.maxCorrections) {
                problem = `still ${Math.hypot(target.x - at.x, target.y - at.y).toFixed(1)} pt off after ${attempts.length} corrections`;
                break;
            }
            const fromPt = Math.hypot(target.x - at.x, target.y - at.y);
            let plan;
            try {
                plan = planPointerMove(this.reachable(at), target, this.calibration, this.moveOptions(link));
            } catch (error) {
                problem = `correction could not be planned: ${errorMessage(error)}`;
                attempts.push({ fromPt, planned: null, reports: 0, observed: null, movedPt: null, error: problem });
                break;
            }
            if (plan.reports.length === 0) {
                problem = `no correction plan for a ${fromPt.toFixed(1)} pt miss`;
                attempts.push({ fromPt, planned: { dx: 0, dy: 0 }, reports: 0, observed: null, movedPt: null, error: problem });
                break;
            }
            this.tracker.predict(await executePointerPlan(link, plan, { sleep: this.sleep }));
            this.lastReportAt = this.now();
            this.stats.corrections += 1;
            await this.sleep(this.policy.grabSettleMs);
            const observation = await this.observeFrame(link);
            const observed = observation.resynced ? this.tracker.position : null;
            const movedPt = observed ? Math.hypot(observed.x - at.x, observed.y - at.y) : null;
            attempts.push({ fromPt, planned: { dx: plan.end.x - plan.from.x, dy: plan.end.y - plan.from.y }, reports: plan.reports.length, observed, movedPt });
            if (!observed) {
                // Not seen after the move: keep the dead-reckoned estimate, but say so.
                seen = null;
                problem = 'pointer not found in the frame after a correction';
                break;
            }
            seen = observed;
            if (movedPt !== null && movedPt < 0.5) this.log(`correction of ${fromPt.toFixed(1)} pt did not visibly move the pointer`);
            at = observed;
        }
        if (problem) this.log(`correction toward (${target.x.toFixed(1)}, ${target.y.toFixed(1)}): ${problem}`);
        const final = seen;
        const finalMissPt = final ? Math.hypot(target.x - final.x, target.y - final.y) : null;
        this.uncertaintyPt = final ? this.policy.syncedUncertaintyPt : this.policy.syncedUncertaintyPt + 2;
        return {
            target: { ...target }, predicted, detected, missPt,
            corrected: attempts.some((a) => a.reports > 0), corrections: attempts.filter((a) => a.reports > 0).length,
            attempts, final, finalMissPt, withinTolerance: finalMissPt !== null && finalMissPt <= tolerance,
            ...(problem ? { problem } : {}),
        };
    }

    private async observeFrame(link: BleLink): Promise<CursorObservation> {
        const frame = await this.pointerEyes.frame();
        this.stats.grabs += 1;
        const observation = await this.tracker.observe(frame);
        await this.debugFrame(frame, observation);
        if (observation.resynced) {
            this.markSynced();
            // The tracker isn't bound to the link (it is built before the link opens), so tell the link here.
            if (link.positionLost) link.markPositionKnown();
        }
        return observation;
    }

    /** BLE_FRAME_DIR=<dir>: keep every pointer frame, named by what the tracker made of it (debugging). */
    private async debugFrame(frame: Buffer, observation: CursorObservation): Promise<void> {
        const dir = process.env.BLE_FRAME_DIR;
        if (!dir) return;
        const d = observation.detection;
        const at = d ? `${d.x.toFixed(0)}-${d.y.toFixed(0)}` : 'none';
        const name = `${String(this.stats.grabs).padStart(3, '0')}-ptr-${at}.png`;
        await mkdir(dir, { recursive: true }).then(() => writeFile(path.join(dir, name), frame)).catch(() => undefined);
    }

    private markSynced(): void {
        this.uncertaintyPt = this.policy.syncedUncertaintyPt;
        this.movesSinceSync = 0;
        this.stats.syncs += 1;
    }

    /**
     * Small out-and-back move that makes iOS show a hidden pointer: (minStep+2, minStep+2) then (-minStep, -minStep), signs per axis
     * toward the screen centre (net ~2 pt). Raw reports, so it works while the position is lost.
     */
    private async wakeNudge(link: BleLink): Promise<void> {
        const pos = this.tracker.position;
        const size = this.bounds();
        const sx = pos ? (pos.x > size.width / 2 ? -1 : 1) : (this.random() < 0.5 ? -1 : 1);
        const sy = pos ? (pos.y > size.height / 2 ? -1 : 1) : (this.random() < 0.5 ? -1 : 1);
        // Both legs >= minStep (smaller reports are erratic): (10, 10) out, (-8, -8) back, ~2 pt net.
        const m = this.calibration.minStep;
        const out = { dx: (m + 2) * sx, dy: (m + 2) * sy };
        const back = { dx: -m * sx, dy: -m * sy };
        const fromRest = this.now() - this.lastReportAt >= BLE_REST_MS;
        await link.move(out.dx, out.dy);
        await link.move(back.dx, back.dy);
        this.lastReportAt = this.now();
        this.stats.nudges += 1;
        if (pos) {
            const [, end] = predictPositions(this.calibration, pos, [out, back], { fromRest });
            this.tracker.predict(end!);
        }
    }

    /**
     * Glide ~60 pt toward the screen centre (signs per axis from the last estimate; down-right without one, away from
     * the top-left homing corner) so a pointer clipped by a screen edge comes fully into view. Raw reports, no press.
     */
    private async inwardGlide(link: BleLink): Promise<void> {
        const pos = this.tracker.position;
        const size = this.bounds();
        const sx = pos && pos.x > size.width / 2 ? -1 : 1;
        const sy = pos && pos.y > size.height / 2 ? -1 : 1;
        const m = this.calibration.maxStep;
        const reports = [0, 1, 2].map(() => ({ dx: m * sx, dy: m * sy }));
        const fromRest = this.now() - this.lastReportAt >= BLE_REST_MS;
        for (const report of reports) await link.move(report.dx, report.dy);
        this.lastReportAt = this.now();
        if (pos) {
            const end = predictPositions(this.calibration, pos, reports, { fromRest }).at(-1)!;
            this.tracker.predict(end);
        }
    }

    /** Relocate visually when the position is lost (never homes: that needs relocate({ onSpringBoard })). */
    private async ensureKnown(link: BleLink): Promise<void> {
        if (link.positionLost || this.tracker.lost) await this.relocateOn(link, false);
    }

    private async relocateOn(link: BleLink, onSpringBoard: boolean): Promise<void> {
        this.stats.relocations += 1;
        for (let attempt = 0; attempt < this.policy.wakeAttempts; attempt += 1) {
            // A pointer resting in a corner (e.g. after a homing) is mostly off screen and the detector needs the
            // whole disc: after the first miss, glide well inside before nudging again.
            if (attempt > 0) await this.inwardGlide(link);
            await this.wakeNudge(link);
            await this.sleep(this.policy.wakeSettleMs);
            const observation = await this.observeFrame(link);
            if (observation.resynced) return;
        }
        if (onSpringBoard) {
            if (link.buttonState === 'down') await link.buttonUp();
            const plan = planSpringBoardHoming(this.calibration, { random: this.random, reportIntervalMs: link.reportIntervalMs });
            this.tracker.predict(await executePointerPlan(link, plan, { onSpringBoard: true, sleep: this.sleep }));
            this.lastReportAt = this.now();
            this.uncertaintyPt = 3;
            this.movesSinceSync = 0;
            this.stats.homings += 1;
            this.log('pointer not found on screen: homed once into the top-left corner (Home screen)');
            return;
        }
        throw new BleRemoteError('cursor-lost', 'Could not find the AssistiveTouch pointer on screen (woken twice). Check Pointer Control settings (devices.json blePointer), that the Developer Disk Image is mounted (CoreDevice frames), and that AssistiveTouch is on');
    }

    /** After a press released on the right rail, glide back toward the middle (policy.restOffRightShare). */
    private async restOffRail(link: BleLink): Promise<void> {
        const share = this.policy.restOffRightShare;
        const at = this.tracker.position;
        if (!at || share <= 0 || share >= 1 || link.positionLost) return;
        const { width, height } = this.bounds();
        if (at.x <= width * share) return;
        await this.sleep(uniform(120, 320, this.random));
        const rest = this.reachable({
            x: width * uniform(0.42, 0.62, this.random),
            y: Math.min(height * 0.8, Math.max(height * 0.2, at.y + uniform(-40, 40, this.random))),
        });
        await this.glideTo(link, rest);
        this.stats.rests += 1;
    }

    private async glideTo(link: BleLink, target: Point): Promise<void> {
        await this.ensureKnown(link);
        const from = this.tracker.position!;
        const distance = Math.hypot(target.x - from.x, target.y - from.y);
        if (distance <= 0.5) return;
        const plan = planPointerMove(this.reachable(from), target, this.calibration, this.moveOptions(link));
        this.tracker.predict(await executePointerPlan(link, plan, { sleep: this.sleep }));
        this.lastReportAt = this.now();
        this.uncertaintyPt += this.policy.driftBasePt + this.policy.driftPerPt * distance;
        this.movesSinceSync += 1;
    }

    /** The button is down: replay the down phase on the report clock, then release and settle. */
    private async dragAndRelease(link: BleLink, down: readonly PointerAction[]): Promise<void> {
        const start = this.tracker.position!;
        const frames = downPhaseKeyframes(down, start).map((f) => ({ ...this.reachable(f), t: f.t }));
        frames[0] = { ...start, t: 0 };
        const total = frames.at(-1)!.t;
        const length = pathLength(frames);
        let pred = { ...start };
        try {
            if (length < 0.5) {
                if (total > 0) await this.sleep(total);
            } else {
                const batch = typeof link.moveBatch === 'function';
                // A batching link is paced by the ESP32 (no USB round trip per report, no host throttling).
                const interval = Math.max(1, batch ? (this.policy.dragIntervalMs ?? BLE_DRAG_BATCH_INTERVAL_MS) : link.reportIntervalMs);
                const plan = this.planDragReports(frames, interval);
                const dragStart = this.now();
                if (batch) {
                    // Release 0-5 ms after the last move: same connection event, so the lift-off keeps the speed.
                    await link.moveBatch!(plan.reports, plan.gapsMs, { releaseAfterMs: uniform(0, 5, this.random) });
                } else {
                    for (const [i, r] of plan.reports.entries()) {
                        await link.move(r.dx, r.dy);
                        const extra = (plan.gapsMs[i] ?? 0) - link.reportIntervalMs;
                        if (i < plan.reports.length - 1 && extra > 0) await this.sleep(extra);
                    }
                }
                pred = plan.end;
                const reportCount = plan.reports.length;
                this.tracker.predict(pred);
                this.lastDrag = { plannedMs: total, reports: reportCount, sentMs: this.now() - dragStart, lengthPt: length };
                this.lastReportAt = this.now();
                this.uncertaintyPt += this.policy.dragDriftPerPt * length;
                this.movesSinceSync += 1;
            }
        } finally {
            await link.buttonUp();
        }
        await this.sleep(uniform(60, 100, this.random));
    }

    /**
     * The reports of a drag along `frames` (t from 0), one per tick of >= intervalMs, each <= the linear maxStep.
     * Built from the END backwards: the rounding remainder and the catch-up of capped reports land at the start of
     * the drag, where a finger is slow anyway, so the drag ends on full-size reports and iOS sees a flick at the
     * release (built forwards, the last report was a small remainder and the release speed fell to ~0.5 pt/ms).
     * gapsMs[i] is the wait after report i.
     */
    planDragReports(frames: ReadonlyArray<Point & { t: number }>, intervalMs: number): { reports: Array<{ dx: number; dy: number }>; gapsMs: number[]; end: Point } {
        const total = frames.at(-1)!.t;
        const length = pathLength(frames);
        const start = frames[0]!;
        const end = frames.at(-1)!;
        const maxStep = Math.min(BLE_ACCELERATION_ONSET_UNITS, this.policy.dragMaxStep ?? this.calibration.maxStep);
        const perTickPt = Math.max(1, reportDisplacement(this.calibration, maxStep, 0).x);
        const ticks = Math.max(1, Math.ceil(total / intervalMs), Math.ceil(length / perTickPt));
        const tickMs = Math.max(intervalMs, total / ticks);
        // Reverse walk: from the end point back to the start, at reverse times k * tickMs.
        const reversed = frames.map((f) => ({ x: f.x, y: f.y, t: total - f.t })).reverse();
        const history: Array<{ dx: number; dy: number }> = [];
        const at: number[] = []; // forward send time of each (reverse-order) report
        let pos = { x: end.x, y: end.y };
        const step = (want: Point, forwardT: number): boolean => {
            let report = quantizeDragReport(this.calibration, want, maxStep);
            if (!report) return false;
            report = this.varyDragReport(report, want, history, maxStep);
            history.push(report);
            at.push(forwardT);
            const d = reportDisplacement(this.calibration, report.dx, report.dy);
            pos = { x: pos.x + d.x, y: pos.y + d.y };
            return true;
        };
        // The target moves along the path by distance, never more than one report can cover per tick. Sampled by
        // time alone, a flick faster than the reports (most feed swipes) left the pointer chasing a target that
        // ran ahead along the curve: it cut straight up, then turned hard at the top, and the phone measured the
        // bow ~1.7x the planned one (11 Pro Max, 2026-12-04: median 0.11 against 0.08 planned and a finger's 0.08).
        const arc = arcLengths(reversed);
        const reach = perTickPt * 0.95;
        let s = 0;
        for (let k = 1; k <= ticks; k += 1) {
            s = Math.min(arcAtTime(reversed, arc, (k * total) / ticks), s + reach);
            const ideal = pointAtArc(reversed, arc, s);
            // This reverse step is the forward report that arrives at the point of reverse time (k-1)*tick.
            step({ x: ideal.x - pos.x, y: ideal.y - pos.y }, total - (k - 1) * tickMs);
        }
        // Still short of the start (the path held back by the reach): keep following it, then close the gap.
        const maxExtra = 6 + Math.ceil(ticks * 0.1);
        for (let extra = 1; extra <= maxExtra && (s < length - 0.5 || Math.hypot(start.x - pos.x, start.y - pos.y) > 2.5); extra += 1) {
            s = Math.min(length, s + reach);
            const ideal = s >= length - 0.5 ? start : pointAtArc(reversed, arc, s);
            if (!step({ x: ideal.x - pos.x, y: ideal.y - pos.y }, total - (ticks - 1 + extra) * tickMs) && s >= length - 0.5) break;
        }
        // Forward order: reverse the list and negate each report (it was walked end -> start).
        const reports = history.reverse().map((r) => ({ dx: -r.dx, dy: -r.dy }));
        const times = at.reverse();
        const gapsMs = times.map((t, i) => (i < times.length - 1 ? Math.max(intervalMs, times[i + 1]! - t) : 0));
        let x = start.x;
        let y = start.y;
        for (const r of reports) {
            const d = reportDisplacement(this.calibration, r.dx, r.dy);
            x += d.x;
            y += d.y;
        }
        return { reports, gapsMs, end: { x, y } };
    }

    /** Stealth rules for drag reports: never 3 identical in a row, never 3 axis-only in a row. */
    private varyDragReport(report: { dx: number; dy: number }, want: Point, history: ReadonlyArray<{ dx: number; dy: number }>, maxStep: number): { dx: number; dy: number } {
        const [a, b] = [history.at(-1), history.at(-2)];
        let { dx, dy } = report;
        void want;
        const majorX = Math.abs(dx) >= Math.abs(dy);
        // Axis-only runs are allowed in drags: sideways reports come from the bowed path itself (quantizeDragReport).
        if (a && b && a.dx === dx && a.dy === dy && b.dx === dx && b.dy === dy) {
            const major = majorX ? dx : dy;
            // +-1 on the major component, the report staying >= minStep long and inside maxStep.
            let bump = this.random() < 0.5 ? -1 : 1;
            if (Math.abs(major) + bump < this.calibration.minStep) bump = 1;
            const next = { dx: majorX ? dx + Math.sign(dx) * bump : dx, dy: majorX ? dy : dy + Math.sign(dy) * bump };
            if (Math.hypot(next.dx, next.dy) > maxStep) {
                const down = { dx: majorX ? dx - Math.sign(dx) : dx, dy: majorX ? dy : dy - Math.sign(dy) };
                if (Math.abs(majorX ? down.dx : down.dy) >= this.calibration.minStep) return down;
                return { dx, dy };
            }
            return next;
        }
        return { dx, dy };
    }

    private async ensureLink(): Promise<BleLink> {
        if (this.link) return this.link;
        this.opening ??= this.openLinkImpl().then((link) => {
            this.link = link;
            this.opening = undefined;
            // A (re)opened link: iOS may have hidden the pointer and nothing is known about it.
            this.uncertaintyPt = Number.POSITIVE_INFINITY;
            return link;
        }, (error: unknown) => {
            this.opening = undefined;
            throw error;
        });
        return this.opening;
    }

    private async dropLink(): Promise<void> {
        const link = this.link;
        this.link = undefined;
        if (link) await link.close().catch(() => undefined);
    }

    private scheduleIdleClose(): void {
        if (this.idleCloseMs <= 0) return;
        if (this.idleTimer) clearTimeout(this.idleTimer);
        this.idleTimer = setTimeout(() => {
            this.idleTimer = undefined;
            void this.exclusive(() => this.dropLink());
        }, this.idleCloseMs);
        this.idleTimer.unref?.();
    }

    /** Run with the link, mapping serial-link errors to BleRemoteError. */
    private async withLink<T>(fn: (link: BleLink) => Promise<T>): Promise<T> {
        if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = undefined;
        }
        let link: BleLink;
        try {
            link = await this.ensureLink();
        } catch (error) {
            throw new BleRemoteError('link-down', `Could not open the BLE mouse on ${this.serialPort ?? '(no port: set bleSerialPort in devices.json)'}: ${errorMessage(error)}. Check npm run ble:ping`, { cause: error });
        }
        try {
            return await fn(link);
        } catch (error) {
            if (error instanceof BleRemoteError) throw error;
            if (error instanceof BlePressUncertainError) {
                throw new BleRemoteError('press-uncertain', `The BLE link reset while the button was down, so that press may or may not have landed; not redoing it (check the screen before going on): ${error.message}`, { cause: error });
            }
            if (error instanceof BleLinkDownError) {
                await this.dropLink();
                throw new BleRemoteError('link-down', `The BLE mouse link is down: ${error.message}. Check the ESP32 is plugged in and the phone is paired (npm run ble:ping)`, { cause: error });
            }
            if (error instanceof BleLinkError) {
                throw new BleRemoteError('link-unstable', `The BLE link kept failing; gave up after retries: ${error.message}`, { cause: error });
            }
            if (error instanceof RemoteDeviceError) throw error;
            throw new RemoteDeviceError(errorMessage(error), { cause: error });
        }
    }
}
