import { humanSwipe, type HumanSwipe, type Random } from './humanize.js';
import { SWIPE_PROFILE_DATA, SWIPE_PROFILE_RULES } from './swipe-profile-data.js';

// Swipe styles learned from real recordings (bench-app). Each profile is a
// thumb side: which finger swipes decides where on the screen the swipe
// happens and how much it curves. Every swipe goes bottom-left → top-right and
// bows toward the upper left (humanSwipe), like all the right-hand recordings:
// the left-hand ones drifted left and bowed right, so their sideways drift is
// mirrored (its size kept) and only their bow size is used.
//
// Rules: every value a profile produces stays inside the range its recordings
// showed. Within those rules each
// swipe is randomized a little, so no two swipes are the same.

export type SwipeProfile = keyof typeof SWIPE_PROFILE_DATA;
export const SWIPE_PROFILES = Object.keys(SWIPE_PROFILE_DATA) as SwipeProfile[];

/** Move `value` by up to `spread` of the rule range, then keep it inside the range. */
function wiggle(value: number, [lo, hi]: readonly [number, number], random: Random, spread = 0.1): number {
    const moved = value + (random() * 2 - 1) * spread * (hi - lo);
    return Math.min(hi, Math.max(lo, moved));
}

/** Share of the previous swipe's value carried into the next one: people settle into a rhythm. */
export const SWIPE_MEMORY = { duration: 0.3, travel: 0.2 } as const;

/**
 * A drawn swipe closer than this to a recorded swipe, or to the previous swipe,
 * is thrown away and drawn again: the style is learned, recordings are never
 * replayed. Root-mean-square distance over the features below, each scaled to
 * its profile range (0 = identical, 1 = a full range apart on every feature).
 */
export const MIN_SWIPE_DISTANCE = 0.06;
/** Draws before giving up and keeping the one furthest from everything. */
const MAX_DRAWS = 40;

/** What a swipe is made of, before it becomes pointer actions. `bow` is the curve's size; it always bows toward the upper left. */
interface SwipeDraw { startX: number; startY: number; endX: number; travel: number; duration: number; touchDown: number; bow: number }
const FEATURES = ['startX', 'startY', 'endX', 'travel', 'duration', 'touchDown', 'bow'] as const;

function rangesOf(profile: SwipeProfile): Record<keyof SwipeDraw, readonly [number, number]> {
    const rules = SWIPE_PROFILE_RULES[profile]!;
    const r = rules.ranges;
    return { startX: r.startX, startY: r.startY, endX: r.endX, travel: r.travel, duration: r.duration, touchDown: r.touchDown, bow: rules.bowMagnitude };
}

export function swipeDistance(a: SwipeDraw, b: SwipeDraw, ranges: Record<keyof SwipeDraw, readonly [number, number]>): number {
    let sum = 0;
    for (const key of FEATURES) {
        const [lo, hi] = ranges[key];
        const d = (a[key] - b[key]) / ((hi - lo) || 1);
        sum += d * d;
    }
    return Math.sqrt(sum / FEATURES.length);
}

/** The recorded swipes of a profile, as draws. */
const recorded = new Map<SwipeProfile, SwipeDraw[]>();
function recordedDraws(profile: SwipeProfile): SwipeDraw[] {
    let draws = recorded.get(profile);
    if (!draws) {
        draws = SWIPE_PROFILE_DATA[profile]!.map((row) => ({
            startX: row.startX, startY: row.startY, endX: row.endX, travel: row.travel,
            duration: row.duration, touchDown: row.touchDown, bow: Math.abs(row.bow),
        }));
        recorded.set(profile, draws);
    }
    return draws;
}

/**
 * A fresh set of swipe values: a random blend of two recorded swipes (so the
 * values keep the way they go together in a real thumb), then nudged. Every
 * value stays inside the profile's range.
 */
function drawSwipe(profile: SwipeProfile, random: Random, minTravel: number | undefined): SwipeDraw {
    const rows = recordedDraws(profile);
    const ranges = rangesOf(profile);
    const a = rows[Math.floor(random() * rows.length)]!;
    const b = rows[Math.floor(random() * rows.length)]!;
    const w = random();
    const blend = (key: keyof SwipeDraw) => a[key] + (b[key] - a[key]) * w;
    const [travelLo, travelHi] = ranges.travel;
    let travel = wiggle(blend('travel'), ranges.travel, random);
    if (minTravel !== undefined && minTravel > travelLo && minTravel < travelHi) {
        travel = minTravel + ((travel - travelLo) / (travelHi - travelLo)) * (travelHi - minTravel);
    } else if (minTravel !== undefined && minTravel >= travelHi && travelHi > travelLo) {
        // Longer than anything recorded (BLE phones, where AssistiveTouch drags need more travel): keep the profile's
        // spread, over half its range, starting at minTravel.
        travel = minTravel + ((travel - travelLo) / (travelHi - travelLo)) * 0.5 * (travelHi - travelLo);
    }
    return {
        startX: wiggle(blend('startX'), ranges.startX, random, 0.05),
        startY: wiggle(blend('startY'), ranges.startY, random, 0.05),
        endX: wiggle(blend('endX'), ranges.endX, random, 0.05),
        travel,
        duration: wiggle(blend('duration'), ranges.duration, random),
        touchDown: wiggle(blend('touchDown'), ranges.touchDown, random, 0.15),
        bow: wiggle(blend('bow'), ranges.bow, random, 0.15),
    };
}

/**
 * A recorded `duration` is the finger's whole touch (down to lift) and its
 * `touchDown` is the first part of it, before the finger moved; humanSwipe takes
 * the duration the same way (pause included), so the phone measures the
 * recorded speed. (It used to add the touch-down on top, and the 120 ms floor
 * stretched the quickest flicks: the right thumb came out at ~0.6 pt/ms on the
 * phone instead of its recorded ~0.83.)
 */
function toSwipe(profile: SwipeProfile, draw: SwipeDraw, random: Random): HumanSwipe {
    const rules = SWIPE_PROFILE_RULES[profile]!;
    return humanSwipe({ x: draw.startX, y: draw.startY }, { x: draw.endX, y: draw.startY - draw.travel }, draw.duration, {
        durationJitter: 0,
        // Only the curve's size comes from the profile: humanSwipe always bows it toward the upper left,
        // and mirrors a leftward drift (left-thumb, left-index) so the swipe still goes up and right.
        bow: draw.bow,
        touchDownMs: draw.touchDown,
        startRadius: { x: 0, y: 0 },
        endRadius: { x: 0, y: 0 },
        // The profile's own drift (from the recordings) is the drift.
        drift: false,
    }, random);
}

/**
 * Upward swipes in the style of `profile`, one per `next()`. Each one carries
 * a little of the previous swipe's duration and length (SWIPE_MEMORY), and a
 * draw too close to a recorded swipe or to the previous one is drawn again
 * (MIN_SWIPE_DISTANCE). `minTravel` (points) rescales the profile's travel
 * range to start there, for apps that ignore short flicks; the spread of
 * lengths is kept. Use one generator per session.
 */
export class SwipeGenerator {
    private previous: SwipeDraw | undefined;
    /** Draws thrown away for being too close, and times no draw was far enough (for tests and logs). */
    readonly stats = { rejected: 0, fallbacks: 0 };

    /**
     * `maxStartY` (points): a draw that would start lower is moved up (shape and length kept) to start 0-25 pt above
     * it. BLE phones: a press low in TikTok's caption block can land on a location / music pill and open it.
     */
    constructor(readonly profile: SwipeProfile, private readonly random: Random = Math.random, private readonly minTravel?: number, private readonly maxStartY?: number) {
        if (!SWIPE_PROFILE_DATA[profile]?.length || !SWIPE_PROFILE_RULES[profile]) throw new Error(`No swipe data for profile "${profile}"`);
    }

    next(): HumanSwipe {
        const ranges = rangesOf(this.profile);
        const avoid = this.previous ? [...recordedDraws(this.profile), this.previous] : recordedDraws(this.profile);
        let best: { draw: SwipeDraw; distance: number } | undefined;
        for (let attempt = 0; attempt < MAX_DRAWS; attempt++) {
            const draw = drawSwipe(this.profile, this.random, this.minTravel);
            if (this.previous) {
                draw.duration = (1 - SWIPE_MEMORY.duration) * draw.duration + SWIPE_MEMORY.duration * this.previous.duration;
                draw.travel = (1 - SWIPE_MEMORY.travel) * draw.travel + SWIPE_MEMORY.travel * this.previous.travel;
            }
            const distance = Math.min(...avoid.map((other) => swipeDistance(draw, other, ranges)));
            if (!best || distance > best.distance) best = { draw, distance };
            if (distance >= MIN_SWIPE_DISTANCE) break;
            this.stats.rejected += 1;
        }
        if (best!.distance < MIN_SWIPE_DISTANCE) this.stats.fallbacks += 1;
        this.previous = best!.draw;
        let draw = best!.draw;
        if (this.maxStartY !== undefined && draw.startY > this.maxStartY) draw = { ...draw, startY: this.maxStartY - this.random() * 25 };
        return toSwipe(this.profile, draw, this.random);
    }
}

/** One swipe in the style of `profile`, with no memory of earlier swipes (see SwipeGenerator). */
export function profileSwipe(profile: SwipeProfile, random: Random = Math.random, minTravel?: number): HumanSwipe {
    return new SwipeGenerator(profile, random, minTravel).next();
}

/** The phone the swipe profiles were recorded on. Their coordinates are points on this screen. */
export const SWIPE_STYLE_COORDINATE_PROFILE = 'iphonexr';

/** Used when a run does not ask for a style. */
export const DEFAULT_SWIPE_STYLE: SwipeProfile = 'right-thumb';

/** Every style a caller may ask for. 'fixed' is the old fixed-coordinate swipe. */
export const SWIPE_STYLES = ['right-thumb', 'left-thumb', 'left-index', 'right-index', 'fixed'] as const;
export type SwipeStyle = (typeof SWIPE_STYLES)[number];

/**
 * The style a run uses. Nothing requested means the default, which on phones
 * without recordings quietly falls back to the fixed swipe. Asking for a
 * recorded style on such a phone is an error.
 */
export function resolveSwipeStyle(requested: SwipeStyle | undefined, coordinateProfileName: string): SwipeProfile | undefined {
    const style = requested ?? DEFAULT_SWIPE_STYLE;
    if (style === 'fixed') return undefined;
    if (coordinateProfileName !== SWIPE_STYLE_COORDINATE_PROFILE) {
        if (requested !== undefined) {
            throw new Error(`swipe style ${style} is only recorded for ${SWIPE_STYLE_COORDINATE_PROFILE} phones; this device uses ${coordinateProfileName}`);
        }
        return undefined;
    }
    return style;
}
