import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SWIPE_STYLE, MIN_SWIPE_DISTANCE, profileSwipe, resolveSwipeStyle, SwipeGenerator, swipeDistance, SWIPE_PROFILES, type SwipeProfile } from '../src/devices/swipe-profiles.js';
import type { PointerAction } from '../src/devices/humanize.js';
import { seededRandom } from '../src/bench/feed-order.js';
import { SWIPE_PROFILE_DATA, SWIPE_PROFILE_RULES } from '../src/devices/swipe-profile-data.js';

// Signed sideways bow of a swipe's path, as a fraction of its length (same measure as the builder).
function bowOf(actions: readonly PointerAction[]): number {
    const pts = actions.filter((a): a is Extract<PointerAction, { type: 'pointerMove' }> => a.type === 'pointerMove');
    const a = pts[0], b = pts[pts.length - 1];
    const dx = b.x - a.x, dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    let best = 0;
    for (const p of pts) {
        const t = (p.y - a.y) / (dy || 1);
        const off = p.x - (a.x + t * dx);
        if (Math.abs(off) > Math.abs(best)) best = off;
    }
    return best / len;
}

function seeded(start = 42) {
    let seed = start;
    return () => (seed = (seed * 16807) % 2147483647) / 2147483647;
}

function sample(profile: SwipeProfile, n: number) {
    const generator = new SwipeGenerator(profile, seeded());
    return Array.from({ length: n }, () => generator.next());
}

test('every profile has real swipes behind it', () => {
    assert.deepEqual(SWIPE_PROFILES.sort(), ['left-index', 'left-thumb', 'right-index', 'right-thumb']);
});

test('every profile goes up and right and bows to the upper left, never the lower right', () => {
    for (const profile of SWIPE_PROFILES) {
        const swipes = sample(profile, 300);
        // bowOf < 0: the path sits left of the straight line, i.e. above it on an up-right swipe.
        const lowerRight = swipes.filter(s => bowOf(s.actions) >= 0).length;
        const leftward = swipes.filter(s => s.end.x < s.start.x).length;
        assert.equal(lowerRight, 0, `${profile} bowed to the lower right ${lowerRight} times`);
        assert.equal(leftward, 0, `${profile} drifted left ${leftward} times`);
    }
});

test('right-hand recordings already go up-right and bow up-left, like the generated swipes', () => {
    for (const profile of ['right-thumb', 'right-index'] as const) {
        for (const row of SWIPE_PROFILE_DATA[profile]!) {
            assert.ok(row.endX > row.startX, `${profile} recording drifts right`);
            assert.ok(row.bow < 0, `${profile} recording bows left of the line`);
        }
    }
});

test('swipes stay upward and close to the profile travel', () => {
    for (const s of sample('right-thumb', 200)) {
        assert.ok(s.end.y < s.start.y, 'swipe goes up');
        const travel = s.start.y - s.end.y;
        assert.ok(travel > 40 && travel < 300, `travel ${travel} pt is in the range of real swipes`);
        assert.ok(s.durationMs >= 60 && s.durationMs <= 300, `duration ${s.durationMs} ms is in the range of real swipes`);
    }
});

test('thumb side sets the screen side where the swipe happens', () => {
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    const startX = (profile: SwipeProfile) => mean(sample(profile, 200).map(s => s.start.x));
    assert.ok(startX('right-thumb') > 207, 'right thumb works the right side');
    assert.ok(startX('left-thumb') < 207, 'left thumb works the left side');
    assert.ok(startX('left-index') < startX('right-index'), 'left index starts left of right index');
});

test('every swipe stays inside its profile rules and bows to the upper left', () => {
    for (const profile of SWIPE_PROFILES) {
        const rules = SWIPE_PROFILE_RULES[profile];
        const r = rules.ranges;
        const swipes = sample(profile, 300);
        for (const s of swipes) {
            const travel = s.start.y - s.end.y;
            const bow = bowOf(s.actions);
            assert.ok(s.start.x >= r.startX[0] - 1 && s.start.x <= r.startX[1] + 1, `${profile} start x ${s.start.x}`);
            assert.ok(s.start.y >= r.startY[0] - 1 && s.start.y <= r.startY[1] + 1, `${profile} start y ${s.start.y}`);
            // Left-hand recordings drifted left; that drift is mirrored, so check its size instead of the end x.
            const maxDrift = Math.max(r.endX[1] - r.startX[0], r.startX[1] - r.endX[0]);
            const drift = s.end.x - s.start.x;
            assert.ok(drift >= 0 && drift <= maxDrift + 1, `${profile} drift ${drift}`);
            if (profile.startsWith('right')) assert.ok(s.end.x >= r.endX[0] - 1 && s.end.x <= r.endX[1] + 1, `${profile} end x ${s.end.x}`);
            assert.ok(travel >= r.travel[0] - 2 && travel <= r.travel[1] + 2, `${profile} travel ${travel}`);
            assert.ok(s.durationMs >= r.duration[0] - 1 && s.durationMs <= r.duration[1] + 1, `${profile} duration ${s.durationMs}`);
            assert.equal(Math.sign(bow), -1, `${profile} bows to the upper left`);
        }
        const xs = new Set(swipes.map(s => s.start.x));
        assert.ok(xs.size > 20, `${profile} start points vary (${xs.size} distinct)`);
    }
});

test('the default style is right-thumb and needs no setting', () => {
    assert.equal(DEFAULT_SWIPE_STYLE, 'right-thumb');
    assert.equal(resolveSwipeStyle(undefined, 'iphonexr'), 'right-thumb');
    assert.equal(resolveSwipeStyle('left-thumb', 'iphonexr'), 'left-thumb');
    assert.equal(resolveSwipeStyle('fixed', 'iphonexr'), undefined);
});

test('phones without recordings fall back to the fixed swipe by default, but refuse an explicit style', () => {
    assert.equal(resolveSwipeStyle(undefined, 'iphone8'), undefined);
    assert.throws(() => resolveSwipeStyle('left-thumb', 'iphone8'), /only recorded for iphonexr/);
});

test('a minimum travel lifts short swipes but keeps their spread', () => {
    let seed = 7;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const hi = SWIPE_PROFILE_RULES['right-thumb'].ranges.travel[1];
    const travels = Array.from({ length: 300 }, () => {
        const s = profileSwipe('right-thumb', random, 110);
        return s.start.y - s.end.y;
    });
    for (const travel of travels) assert.ok(travel >= 109.5 && travel <= hi + 0.5, `travel ${travel} pt is between 110 and ${hi}`);
    const distinct = new Set(travels.map((t) => Math.round(t))).size;
    assert.ok(distinct > 50, `lengths stay varied (${distinct} distinct)`);
});

test('no swipe is a near-copy of a recorded swipe or of the one before', () => {
    for (const profile of SWIPE_PROFILES) {
        const rules = SWIPE_PROFILE_RULES[profile]!;
        const r = rules.ranges;
        const ranges = { startX: r.startX, startY: r.startY, endX: r.endX, travel: r.travel, duration: r.duration, touchDown: r.touchDown, bow: rules.bowMagnitude };
        const recorded = SWIPE_PROFILE_DATA[profile]!.map((row) => ({ ...row, bow: Math.abs(row.bow) }));
        const generator = new SwipeGenerator(profile, seeded(7));
        let previous: { startX: number; startY: number; endX: number; travel: number; duration: number; touchDown: number; bow: number } | undefined;
        for (let i = 0; i < 300; i++) {
            const s = generator.next();
            const pause = s.actions.find((a) => a.type === 'pause') as { duration: number };
            // Rounded to whole points/ms by humanSwipe, so allow a hair under the limit.
            const draw = { startX: s.start.x, startY: s.start.y, endX: s.end.x, travel: s.start.y - s.end.y, duration: s.durationMs, touchDown: pause.duration, bow: Math.abs(bowOf(s.actions)) };
            const nearest = Math.min(...recorded.map((row) => swipeDistance(draw, row, ranges)));
            assert.ok(nearest > MIN_SWIPE_DISTANCE * 0.7, `${profile} swipe ${i} is ${nearest.toFixed(3)} from a recording`);
            if (previous) assert.ok(swipeDistance(draw, previous, ranges) > MIN_SWIPE_DISTANCE * 0.7, `${profile} swipe ${i} repeats the previous one`);
            previous = draw;
        }
        assert.equal(generator.stats.fallbacks, 0, `${profile} always found a far-enough draw`);
    }
});

test('a swipe carries some of the previous one: durations of neighbours go together', () => {
    const generator = new SwipeGenerator('right-thumb', seeded(11));
    const durations = Array.from({ length: 2000 }, () => generator.next().durationMs);
    const mean = durations.reduce((a, b) => a + b, 0) / durations.length;
    let cov = 0;
    let variance = 0;
    for (let i = 0; i < durations.length; i++) {
        variance += (durations[i]! - mean) ** 2;
        if (i > 0) cov += (durations[i]! - mean) * (durations[i - 1]! - mean);
    }
    const lag1 = cov / variance;
    assert.ok(lag1 > 0.15 && lag1 < 0.5, `lag-1 correlation ${lag1.toFixed(2)} reflects a 0.3 memory`);
    // A one-off swipe has nothing to remember.
    assert.ok(profileSwipe('right-thumb', seeded(3)).durationMs > 0);
});

test('a minimum travel above the recorded range (BLE phones) keeps the spread and never goes under it', () => {
    const generator = new SwipeGenerator('right-thumb', seededRandom(11), 200);
    const travels = Array.from({ length: 200 }, () => {
        const swipe = generator.next();
        return Math.hypot(swipe.end.x - swipe.start.x, swipe.end.y - swipe.start.y);
    });
    assert.ok(Math.min(...travels) >= 195, `shortest ${Math.min(...travels).toFixed(0)} pt`);
    assert.ok(Math.max(...travels) - Math.min(...travels) >= 25, 'still varied');
    assert.ok(Math.max(...travels) <= 270, `longest ${Math.max(...travels).toFixed(0)} pt`);
});

test('maxStartY moves low starts up and keeps the length (BLE phones: no press on the caption block)', () => {
    const generator = new SwipeGenerator('right-thumb', seededRandom(5), 200, 600);
    for (let i = 0; i < 100; i += 1) {
        const swipe = generator.next();
        assert.ok(swipe.start.y <= 600.5, `start y ${swipe.start.y}`);
        assert.ok(Math.hypot(swipe.end.x - swipe.start.x, swipe.end.y - swipe.start.y) >= 195);
        assert.ok(swipe.end.y >= 300, `ends inside the video (y ${swipe.end.y})`);
    }
});
