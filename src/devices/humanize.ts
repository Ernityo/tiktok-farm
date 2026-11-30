// Human-like variation for taps and swipes. A bot that hits the exact same
// pixel with the exact same press length, and swipes a perfectly straight
// line at a perfectly constant speed every time, is easy to fingerprint.
// Everything here is pure (randomness is injectable) so it can be tested;
// automation (src/tiktok/actions.ts) and the dashboard remote control
// (wda-remote.ts) both build their gestures from it.

export type Random = () => number;

export interface Point { x: number; y: number }

/** One W3C pointer action, as played by WDA's /wda/absolute-actions route. */
export type PointerAction =
    | { type: 'pointerMove'; duration: number; x: number; y: number; pressure?: number }
    | { type: 'pointerDown'; button: 0; pressure?: number }
    | { type: 'pointerUp'; button: 0 }
    | { type: 'pause'; duration: number };

function uniform(min: number, max: number, random: Random): number {
    return min + random() * (max - min);
}

/** Standard normal sample (Box–Muller). */
function gaussian(random: Random): number {
    const u = Math.max(random(), Number.EPSILON);
    const v = random();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

/**
 * Offset a point by a normally distributed amount, most taps landing near
 * the centre and none further than `radius` points away.
 */
export function jitterPoint(point: Point, radius: number, random: Random = Math.random): Point {
    if (radius <= 0) return { x: Math.round(point.x), y: Math.round(point.y) };
    const sigma = radius / 2;
    return {
        x: Math.round(point.x + clamp(gaussian(random) * sigma, -radius, radius)),
        y: Math.round(point.y + clamp(gaussian(random) * sigma, -radius, radius)),
    };
}

export interface TapOptions {
    /** Max distance (points) from the target. Keep it below half the button size. */
    radius?: number;
}

export interface HumanTap {
    point: Point;
    actions: PointerAction[];
}

/** One screen refresh at 60 Hz: iOS reads the touch screen once per frame. */
export const FRAME_MS = 1000 / 60;
/** Shortest press: three frames (50 ms). Longest: ten frames (~167 ms). */
const HOLD_FRAMES: [number, number] = [3, 10];

/**
 * How long the finger stays down: a whole number of 60 Hz frames, as a real
 * press is seen by the screen (~95 ms typical, 50 ms minimum).
 */
export function tapHoldMs(random: Random = Math.random): number {
    const frames = clamp(Math.round((95 + gaussian(random) * 25) / FRAME_MS), HOLD_FRAMES[0], HOLD_FRAMES[1]);
    return Math.round(frames * FRAME_MS);
}

function roundPressure(value: number): number {
    return Math.round(clamp(value, 0.15, 0.85) * 1000) / 1000;
}

/** Realistic touch-down force for a tap (0..1 scale, ~0.36 typical). */
export function tapPressure(random: Random = Math.random): number {
    return roundPressure(clamp(0.36 + gaussian(random) * 0.07, 0.22, 0.55));
}

/**
 * Per-sample pressure curve for a swipe (`segments + 1` values: touch-down plus
 * each move segment). Ramps up from a lighter initial contact, wanders gently
 * through the middle of the flick, and eases slightly before lift-off.
 */
export function swipePressures(segments: number, random: Random = Math.random): number[] {
    const start = uniform(0.22, 0.34, random);
    const peak = uniform(0.42, 0.68, random);
    const end = uniform(0.20, 0.36, random);
    const values: number[] = [];
    for (let i = 0; i <= segments; i += 1) {
        const t = segments > 0 ? i / segments : 0;
        // Asymmetric envelope: rise quickly over the first ~35%, cruise, taper near lift.
        const base = t < 0.35
            ? start + (peak - start) * Math.sin((t / 0.35) * (Math.PI / 2))
            : peak - (peak - end) * Math.pow((t - 0.35) / 0.65, 1.4);
        const wander = i === 0 ? 0 : gaussian(random) * 0.025;
        values.push(roundPressure(base + wander));
    }
    return values;
}

/**
 * A tap that lands slightly off-target and is held for a variable time. The
 * finger stays still while it is down: measured on a real thumb, it almost
 * never moves during a tap, so a roll would stand out rather than blend in.
 */
export function humanTap(target: Point, options: TapOptions = {}, random: Random = Math.random): HumanTap {
    const point = jitterPoint(target, options.radius ?? 4, random);
    const actions: PointerAction[] = [
        { type: 'pointerMove', duration: 0, x: point.x, y: point.y },
        { type: 'pointerDown', button: 0, pressure: tapPressure(random) },
        { type: 'pause', duration: tapHoldMs(random) },
        { type: 'pointerUp', button: 0 },
    ];
    return { point, actions };
}

export interface SwipeOptions {
    /** Max offset (points) applied to the start point. */
    startRadius?: Point;
    /** Max offset (points) applied to the end point. */
    endRadius?: Point;
    /** Duration varies by ± this fraction (0.2 = ±20%). */
    durationJitter?: number;
    /** Max sideways bow of the path, as a fraction of its length. */
    maxCurve?: number;
    /** Fixed signed bow (fraction of length, + = toward +x). Overrides the random bow. */
    bow?: number;
    /** Fixed touch-down delay before the finger moves. Overrides the random one. */
    touchDownMs?: number;
}

export interface HumanSwipe {
    start: Point;
    end: Point;
    durationMs: number;
    actions: PointerAction[];
}

// Velocity of the swipe follows the rising part of a bell curve and the
// finger lifts while still moving (~70% of peak speed), the way a real flick
// does — never a constant-speed glide, and never slowing to a stop (which
// TikTok could read as a drag-and-release instead of a page flick).
const LIFT_PHASE = 0.75;
function swipeProgress(t: number): number {
    const ease = (u: number) => (1 - Math.cos(Math.PI * u)) / 2;
    return ease(t * LIFT_PHASE) / ease(LIFT_PHASE);
}

function quadraticBezier(a: Point, control: Point, b: Point, t: number): Point {
    const mt = 1 - t;
    return {
        x: mt * mt * a.x + 2 * mt * t * control.x + t * t * b.x,
        y: mt * mt * a.y + 2 * mt * t * control.y + t * t * b.y,
    };
}

/**
 * A swipe whose start, end, duration, path curvature and speed profile all
 * vary between calls. The path is a gentle arc (thumbs swing, they don't
 * slide on rails) split into several timed segments.
 */
export function humanSwipe(
    from: Point,
    to: Point,
    durationMs: number,
    options: SwipeOptions = {},
    random: Random = Math.random,
): HumanSwipe {
    const startRadius = options.startRadius ?? { x: 18, y: 12 };
    const endRadius = options.endRadius ?? { x: 30, y: 25 };
    const durationJitter = options.durationJitter ?? 0.2;
    const maxCurve = options.maxCurve ?? 0.08;

    const offset = (radius: Point): Point => ({
        x: clamp(gaussian(random) * radius.x / 2, -radius.x, radius.x),
        y: clamp(gaussian(random) * radius.y / 2, -radius.y, radius.y),
    });
    const startOffset = offset(startRadius);
    const endOffset = offset(endRadius);
    const start = { x: Math.round(from.x + startOffset.x), y: Math.round(from.y + startOffset.y) };
    const end = { x: Math.round(to.x + endOffset.x), y: Math.round(to.y + endOffset.y) };
    const totalMs = Math.max(120, Math.round(durationMs * (1 + uniform(-durationJitter, durationJitter, random))));

    // Bow the path sideways around a control point near the middle.
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const length = Math.hypot(dx, dy) || 1;
    const randomBow = uniform(-maxCurve, maxCurve, random) * length;
    // A bezier's peak deviation is half its control offset, so a measured
    // bow fraction `b` needs a control offset of 2b.
    const bow = options.bow !== undefined ? 2 * options.bow * length : randomBow;
    const along = uniform(0.35, 0.65, random);
    const control = {
        x: start.x + dx * along + (-dy / length) * bow,
        y: start.y + dy * along + (dx / length) * bow,
    };

    const segments = 6 + Math.floor(random() * 5); // 6–10
    const pressures = swipePressures(segments, random);
    const randomTouchDown = Math.round(clamp(80 + gaussian(random) * 30, 30, 160));
    const touchDownMs = options.touchDownMs !== undefined ? Math.round(options.touchDownMs) : randomTouchDown;
    const actions: PointerAction[] = [
        { type: 'pointerMove', duration: 0, x: start.x, y: start.y },
        { type: 'pointerDown', button: 0, pressure: pressures[0] },
        { type: 'pause', duration: touchDownMs },
    ];
    let elapsed = 0;
    for (let i = 1; i <= segments; i += 1) {
        const t = i / segments;
        const segmentEnd = Math.round(totalMs * t);
        const point = i === segments ? end : quadraticBezier(start, control, end, swipeProgress(t));
        actions.push({
            type: 'pointerMove',
            duration: segmentEnd - elapsed,
            x: Math.round(point.x),
            y: Math.round(point.y),
            pressure: pressures[i],
        });
        elapsed = segmentEnd;
    }
    actions.push({ type: 'pointerUp', button: 0 });
    return { start, end, durationMs: totalMs, actions };
}

/** A point along a gesture, `t` ms after the finger touched down. */
export interface TimedPoint { x: number; y: number; t: number }

/**
 * Where the finger is over time, for drawing the real trajectory on the live
 * screen overlay. Starts at touch-down (t = 0) and ends at lift-off.
 */
export function pathFromActions(actions: readonly PointerAction[]): TimedPoint[] {
    const path: TimedPoint[] = [];
    let current: Point = { x: 0, y: 0 };
    let down = false;
    let t = 0;
    for (const action of actions) {
        if (action.type === 'pointerMove') {
            current = { x: action.x, y: action.y };
            if (down) {
                t += action.duration;
                path.push({ ...current, t });
            }
        } else if (action.type === 'pointerDown') {
            down = true;
            path.push({ ...current, t });
        } else if (action.type === 'pause') {
            if (down && action.duration > 0) {
                t += action.duration;
                path.push({ ...current, t });
            }
        } else if (down) {
            break;
        }
    }
    return path;
}
