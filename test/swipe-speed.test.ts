import { test } from 'node:test';
import assert from 'node:assert/strict';

import { curvature, speed } from '../src/bench/finger-reference.js';
import { BENCH_THRESHOLDS, median } from '../src/bench/scorecard.js';
import { humanSwipe, pathFromActions, type HumanSwipe } from '../src/devices/humanize.js';
import { DEFAULT_SWIPE_STYLE, SWIPE_PROFILES, SwipeGenerator } from '../src/devices/swipe-profiles.js';
import { coordinatesForProfile } from '../src/tiktok/coordinates.js';

// Farm Bench measured the farm's swipes slower and straighter than a finger
// (docs/farm-bench-round-2-plan.md, step 2). These swipes are generated as
// they are sent to the phone and measured the way the scorecard measures the
// phone's recording (src/bench/scorecard.ts touchStats), with the same
// `speed` and `curvature` functions.
//
// Request → measured model: WDA plays the actions as one XCTest event path,
// moving in straight lines between the points, and the touch lasts the whole
// timeline (touch-down pause + moves) with nothing added: factor 1. Evidence
// in humanSwipe's comment (src/devices/humanize.ts).

/** The finger's quartiles (25 %, 75 %) in the swipe trainer recording (bench-app/recordings, not in git). */
const FINGER = { speed: [0.797, 1.2], curvature: [0.036, 0.074] } as const;

function seeded(start = 42) {
    let seed = start;
    return () => (seed = (seed * 16807) % 2147483647) / 2147483647;
}

/** What the phone would measure for a swipe: its path (the action points), finger down to lift. */
function measured(swipe: HumanSwipe): { speed: number; curvature: number; durationMs: number } {
    const path = pathFromActions(swipe.actions);
    const durationMs = path.at(-1)!.t - path[0]!.t;
    assert.equal(durationMs, swipe.durationMs, 'the swipe reports what the phone measures');
    return { speed: speed(path, durationMs)!, curvature: curvature(path), durationMs };
}

function medians(swipes: HumanSwipe[]) {
    const values = swipes.map(measured);
    return { speed: median(values.map((v) => v.speed))!, curvature: median(values.map((v) => v.curvature))! };
}

const inside = (value: number, [low, high]: readonly [number, number], margin = 0) => value >= low * (1 - margin) && value <= high * (1 + margin);

test('the default swipe style lands inside the finger quartiles on the phone', () => {
    const generator = new SwipeGenerator(DEFAULT_SWIPE_STYLE, seeded(3));
    const m = medians(Array.from({ length: 400 }, () => generator.next()));
    assert.ok(inside(m.speed, FINGER.speed), `speed median ${m.speed.toFixed(3)} pt/ms`);
    assert.ok(inside(m.curvature, FINGER.curvature), `curvature median ${m.curvature.toFixed(3)}`);
});

test('TikTok fixed and ad swipes land inside the finger quartiles on the phone', () => {
    // As src/tiktok/agent-adapter.ts fixedSwipe / adSwipe send them on the XR.
    const { x, startY, adStartY, endY, durationMs } = coordinatesForProfile('iphonexr').tiktok.swipe;
    const random = seeded(5);
    const adMs = Math.round(durationMs * (adStartY - endY) / (startY - endY));
    const ad = medians(Array.from({ length: 400 }, () => humanSwipe({ x, y: adStartY }, { x, y: endY }, adMs, { startRadius: { x: 18, y: 6 } }, random)));
    const fixed = medians(Array.from({ length: 400 }, () => humanSwipe({ x, y: startY }, { x, y: endY }, durationMs, {}, random)));
    for (const [name, m] of [['ad', ad], ['fixed', fixed]] as const) {
        assert.ok(inside(m.speed, FINGER.speed), `${name} speed median ${m.speed.toFixed(3)} pt/ms`);
        assert.ok(inside(m.curvature, FINGER.curvature), `${name} curvature median ${m.curvature.toFixed(3)}`);
    }
});

test('every recorded style passes the bench check (finger quartiles widened by rangeMargin)', () => {
    const margin = BENCH_THRESHOLDS.wda.rangeMargin;
    for (const profile of SWIPE_PROFILES) {
        const generator = new SwipeGenerator(profile, seeded(9));
        const m = medians(Array.from({ length: 300 }, () => generator.next()));
        assert.ok(inside(m.speed, FINGER.speed, margin), `${profile} speed median ${m.speed.toFixed(3)} pt/ms`);
        assert.ok(inside(m.curvature, FINGER.curvature, margin), `${profile} curvature median ${m.curvature.toFixed(3)}`);
    }
});

test('the touch-down pause is part of the duration, not added on top', () => {
    const swipe = humanSwipe({ x: 200, y: 600 }, { x: 200, y: 300 }, 300, { durationJitter: 0, touchDownMs: 60 }, seeded(1));
    assert.equal(swipe.durationMs, 300);
    assert.equal(measured(swipe).durationMs, 300);
    const moveMs = swipe.actions.reduce((sum, action) => sum + (action.type === 'pointerMove' ? action.duration : 0), 0);
    assert.equal(moveMs, 240);
});
