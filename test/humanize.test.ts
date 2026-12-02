import assert from 'node:assert/strict';
import test from 'node:test';

import {
    FRAME_MS,
    humanSwipe,
    humanTap,
    jitterPoint,
    pathFromActions,
    swipePressures,
    tapPressure,
    type PointerAction,
} from '../src/devices/humanize.js';
import { planTouchGesture } from '../src/devices/gestures.js';

// Small deterministic PRNG so failures are reproducible.
function seeded(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function moves(actions: PointerAction[]) {
    return actions.filter((action) => action.type === 'pointerMove');
}

test('jitterPoint stays within the radius and actually varies', () => {
    const random = seeded(1);
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i += 1) {
        const point = jitterPoint({ x: 100, y: 200 }, 4, random);
        assert.ok(Math.abs(point.x - 100) <= 4 && Math.abs(point.y - 200) <= 4);
        seen.add(`${point.x},${point.y}`);
    }
    assert.ok(seen.size > 20);
});

test('humanTap presses down once near the target, finger still, held for whole frames', () => {
    const random = seeded(2);
    const holds = new Set<number>();
    for (let i = 0; i < 500; i += 1) {
        const { point, actions } = humanTap({ x: 50, y: 60 }, { radius: 3 }, random);
        assert.ok(Math.abs(point.x - 50) <= 3 && Math.abs(point.y - 60) <= 3);
        assert.equal(actions.filter((a) => a.type === 'pointerDown').length, 1);
        assert.equal(actions.at(-1)?.type, 'pointerUp');
        // One move (to the touch point) before the press, none while the finger is down.
        assert.equal(moves(actions).length, 1);
        assert.equal(actions[0]?.type, 'pointerMove');
        const hold = actions.reduce((sum, a) => sum + (a.type === 'pause' ? a.duration : 0), 0);
        assert.ok(hold >= 50 && hold <= 167, `hold ${hold}`);
        const frames = hold / FRAME_MS;
        assert.ok(Math.abs(frames - Math.round(frames)) * FRAME_MS <= 0.5, `hold ${hold} ms is a whole number of frames`);
        holds.add(hold);
    }
    assert.ok(holds.size >= 5, `holds vary (${holds.size} distinct)`);
});

test('humanSwipe varies endpoints, duration and path, within bounds', () => {
    const random = seeded(3);
    const durations = new Set<number>();
    let curved = 0;
    for (let i = 0; i < 500; i += 1) {
        const swipe = humanSwipe({ x: 187, y: 550 }, { x: 187, y: 150 }, 450, {}, random);
        // The jitter radii, plus up to half the 60 pt drift on each end (start to the left, end to the right).
        assert.ok(swipe.start.x >= 187 - 18 - 30 && swipe.start.x <= 187 + 18 && Math.abs(swipe.start.y - 550) <= 12);
        assert.ok(swipe.end.x >= 187 - 30 && swipe.end.x <= 187 + 30 + 30 && Math.abs(swipe.end.y - 150) <= 25);
        assert.ok(swipe.durationMs >= 360 && swipe.durationMs <= 540);
        durations.add(swipe.durationMs);

        const path = moves(swipe.actions);
        assert.deepEqual({ x: path[0].x, y: path[0].y }, swipe.start);
        assert.deepEqual({ x: path.at(-1)!.x, y: path.at(-1)!.y }, swipe.end);
        assert.ok(path.length >= 7 && path.length <= 11);
        // The touch-down pause and the segments add up to the swipe duration (finger down to lift, as the phone measures it).
        const pause = swipe.actions.reduce((sum, action) => sum + (action.type === 'pause' ? action.duration : 0), 0);
        assert.equal(pause + path.slice(1).reduce((sum, move) => sum + move.duration, 0), swipe.durationMs);
        assert.ok(pause <= swipe.durationMs * 0.4 + 1, `pause ${pause} ms of ${swipe.durationMs}`);
        // Always moving upward, never doubling back.
        for (let j = 1; j < path.length; j += 1) assert.ok(path[j].y <= path[j - 1].y);
        // Finger is still moving fast when it lifts (flick, not a stop).
        const last = path.at(-1)!;
        const prev = path.at(-2)!;
        const avgSpeed = (swipe.start.y - swipe.end.y) / (swipe.durationMs - pause);
        assert.ok((prev.y - last.y) / last.duration > avgSpeed * 0.6);

        const xs = path.map((move) => move.x);
        const straightX = (y: number) => swipe.start.x + (swipe.end.x - swipe.start.x) * (y - swipe.start.y) / (swipe.end.y - swipe.start.y);
        if (path.some((move) => Math.abs(move.x - straightX(move.y)) >= 5)) curved += 1;
        assert.ok(xs.every((x) => Number.isInteger(x)));
    }
    assert.ok(durations.size > 50);
    assert.ok(curved > 100, `curved ${curved}`);
});

// Signed distance of each path point from the start→end line, positive on its upper-left side.
function upperLeftOffsets(swipe: { actions: readonly PointerAction[] }): number[] {
    const path = swipe.actions.filter((a): a is Extract<PointerAction, { type: 'pointerMove' }> => a.type === 'pointerMove');
    const a = path[0]!, b = path.at(-1)!;
    const dx = b.x - a.x, dy = b.y - a.y;
    const length = Math.hypot(dx, dy) || 1;
    // Unit normal pointing up-left: (dy, -dx) for an up-right swipe, flipped for a down-left one.
    const sign = dy - dx < 0 ? 1 : -1;
    return path.map((p) => sign * ((p.x - a.x) * dy - (p.y - a.y) * dx) / length);
}

test('humanSwipe goes bottom-left → top-right, or that path reversed, bowing to the upper left', () => {
    const random = seeded(7);
    for (let i = 0; i < 400; i += 1) {
        const up = i % 2 === 0;
        // Straight up/down, up-left and down-right requests: all come out going right on the way up.
        const lean = [0, -60, 60][i % 3]!;
        const low = { x: 200, y: 650 }, high = { x: 200 + (up ? lean : -lean), y: 200 };
        const swipe = humanSwipe(up ? low : high, up ? high : low, 300, i % 5 === 0 ? { bow: -0.08 } : {}, random);
        if (up) assert.ok(swipe.end.x >= swipe.start.x, `up swipe ${i} drifted left (${swipe.start.x} → ${swipe.end.x})`);
        else assert.ok(swipe.end.x <= swipe.start.x, `down swipe ${i} drifted right (${swipe.start.x} → ${swipe.end.x})`);
        const offsets = upperLeftOffsets(swipe);
        assert.ok(Math.min(...offsets) >= -1, `swipe ${i} bowed to the lower right (${Math.min(...offsets).toFixed(1)})`);
        assert.ok(Math.max(...offsets) > 3, `swipe ${i} still curves`);
    }
});

test('a straight up or down swipe drifts like a finger (25-60 pt), centred where it was asked; drift: false keeps it straight', () => {
    const random = seeded(5);
    const exact = { startRadius: { x: 0, y: 0 }, endRadius: { x: 0, y: 0 }, durationJitter: 0 };
    const drifts: number[] = [];
    for (let i = 0; i < 300; i += 1) {
        const up = i % 2 === 0;
        const swipe = humanSwipe({ x: 207, y: up ? 700 : 190 }, { x: 207, y: up ? 190 : 700 }, 380, exact, random);
        const drift = (swipe.end.x - swipe.start.x) * (up ? 1 : -1);
        assert.ok(drift >= 24 && drift <= 61, `swipe ${i} drift ${drift}`);
        assert.ok(Math.abs((swipe.start.x + swipe.end.x) / 2 - 207) <= 1, `swipe ${i} stays centred`);
        drifts.push(drift);
        const straight = humanSwipe({ x: 207, y: 700 }, { x: 207, y: 190 }, 380, { ...exact, drift: false }, random);
        assert.equal(straight.end.x, straight.start.x);
    }
    assert.ok(new Set(drifts).size > 10, 'drift varies'); // both ends round around one centre, so drifts come out even
});

test('humanSwipe keeps sideways swipes going where they were asked', () => {
    const random = seeded(3);
    for (let i = 0; i < 100; i += 1) {
        const left = i % 2 === 0;
        const swipe = humanSwipe({ x: left ? 350 : 60, y: 400 }, { x: left ? 60 : 350, y: 400 }, 300, {}, random);
        assert.equal(Math.sign(swipe.end.x - swipe.start.x), left ? -1 : 1);
    }
});

test('humanTap and humanSwipe attach varying pressure profiles', () => {
    const random = seeded(42);
    const tapPressures = new Set<number>();
    for (let i = 0; i < 100; i += 1) {
        const { actions } = humanTap({ x: 100, y: 200 }, {}, random);
        const down = actions.find((a) => a.type === 'pointerDown');
        assert.ok(down && down.type === 'pointerDown' && typeof down.pressure === 'number');
        assert.ok(down.pressure >= 0.22 && down.pressure <= 0.55, `tap pressure ${down.pressure}`);
        tapPressures.add(down.pressure);
    }
    assert.ok(tapPressures.size > 20, 'tap pressures vary');

    const swipe = humanSwipe({ x: 200, y: 650 }, { x: 200, y: 200 }, 380, {}, random);
    const down = swipe.actions.find((a) => a.type === 'pointerDown');
    const dragMoves = swipe.actions.filter((a) => a.type === 'pointerMove').slice(1);
    assert.ok(down && down.type === 'pointerDown' && typeof down.pressure === 'number');
    assert.ok(dragMoves.length >= 6);
    const series = [down.pressure, ...dragMoves.map((m) => (m.type === 'pointerMove' ? m.pressure : undefined))];
    assert.ok(series.every((p): p is number => typeof p === 'number' && p >= 0.15 && p <= 0.85));
    assert.ok(new Set(series).size >= 4, 'swipe pressure varies across samples');

    // Direct helper sanity check: ramp up above start pressure then taper toward end.
    const curve = swipePressures(8, seeded(7));
    assert.equal(curve.length, 9);
    assert.ok(Math.max(...curve) > curve[0]!);
    assert.ok(tapPressure(seeded(9)) >= 0.22);
});

test('pathFromActions tracks the finger from touch-down to lift-off', () => {
    const path = pathFromActions([
        { type: 'pointerMove', duration: 0, x: 10, y: 100 },
        { type: 'pointerDown', button: 0 },
        { type: 'pause', duration: 80 },
        { type: 'pointerMove', duration: 50, x: 12, y: 60 },
        { type: 'pointerMove', duration: 40, x: 15, y: 20 },
        { type: 'pointerUp', button: 0 },
    ]);
    assert.deepEqual(path, [
        { x: 10, y: 100, t: 0 }, { x: 10, y: 100, t: 80 }, { x: 12, y: 60, t: 130 }, { x: 15, y: 20, t: 170 },
    ]);
});

const screen = { width: 375, height: 667 };

test('planTouchGesture keeps calibration/plugin input exact', () => {
    const tap = planTouchGesture({ type: 'tap', x: 100, y: 200 }, screen, seeded(4));
    assert.deepEqual(tap.actions, [
        { type: 'pointerMove', duration: 0, x: 100, y: 200 },
        { type: 'pointerDown', button: 0 },
        { type: 'pause', duration: 80 },
        { type: 'pointerUp', button: 0 },
    ]);
    const swipe = planTouchGesture({ type: 'swipe', startX: 187, startY: 500, endX: 187, endY: 150, durationMs: 300 }, screen, seeded(4));
    assert.equal(moves(swipe.actions).length, 2);
    assert.deepEqual(swipe.touch, {
        type: 'swipe', startX: 187, startY: 500, endX: 187, endY: 150, durationMs: 300,
        path: [{ x: 187, y: 500, t: 0 }, { x: 187, y: 500, t: 100 }, { x: 187, y: 150, t: 400 }],
    });
});

test('planTouchGesture humanizes dashboard taps without moving them', () => {
    const random = seeded(5);
    const holds = new Set<number>();
    for (let i = 0; i < 200; i += 1) {
        const { actions, touch } = planTouchGesture({ type: 'tap', x: 100, y: 200, humanize: true }, screen, random);
        assert.deepEqual(touch, { type: 'tap', x: 100, y: 200 });
        assert.deepEqual(moves(actions)[0], { type: 'pointerMove', duration: 0, x: 100, y: 200 });
        holds.add(actions.reduce((sum, a) => sum + ('duration' in a ? a.duration : 0), 0));
    }
    assert.ok(holds.size >= 5);
});

test("planTouchGesture 'path' keeps endpoints and duration, 'full' varies them", () => {
    const random = seeded(6);
    const base = { type: 'swipe' as const, startX: 187, startY: 500, endX: 187, endY: 150, durationMs: 300 };
    let fullMoved = 0;
    for (let i = 0; i < 200; i += 1) {
        const path = planTouchGesture({ ...base, humanize: 'path' }, screen, random).touch;
        assert.equal(path.type, 'swipe');
        if (path.type !== 'swipe') return;
        assert.deepEqual([path.startX, path.startY, path.endX, path.endY, path.durationMs], [187, 500, 187, 150, 300]);
        assert.ok(path.path!.length >= 8);

        const full = planTouchGesture({ ...base, humanize: 'full' }, screen, random).touch;
        if (full.type !== 'swipe') return;
        if (full.startX !== 187 || full.endY !== 150 || full.durationMs !== 300) fullMoved += 1;
    }
    assert.ok(fullMoved > 150);
});

test('planTouchGesture never sends points off screen', () => {
    const random = seeded(7);
    for (let i = 0; i < 200; i += 1) {
        const { actions } = planTouchGesture(
            { type: 'swipe', startX: 0, startY: 667, endX: 375, endY: 0, durationMs: 300, humanize: 'full' }, screen, random);
        for (const move of moves(actions)) {
            assert.ok(move.x >= 0 && move.x <= 375 && move.y >= 0 && move.y <= 667);
        }
    }
});
