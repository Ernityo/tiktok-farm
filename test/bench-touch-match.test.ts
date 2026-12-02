// Which recorded gestures the farm made (src/bench/touch-match.ts), on the
// first real bench:e2e run (.bench-runs/2026-11-30T09-56-03-438, trimmed into
// test/fixtures/bench-e2e-run/): a finger touched the phone ~4.5 s after launch
// (gestures 0 and 1) and must not be scored; the farm's 7 touches must be.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { touchesFromLatencies } from '../src/bench/e2e.js';
import { buildFingerReference } from '../src/bench/finger-reference.js';
import { parseReplayResults, type ReplayResults } from '../src/bench/replay-results.js';
import { buildScorecard } from '../src/bench/scorecard.js';
import { matchFarmTouches, sharedOffset, touchShape, type TouchRequest } from '../src/bench/touch-match.js';

const DIR = path.resolve('test/fixtures/bench-e2e-run');

async function recordedRun(): Promise<{ results: ReplayResults; touches: TouchRequest[] }> {
    const results = parseReplayResults(JSON.parse(await readFile(path.join(DIR, 'results-20261130-105605.json'), 'utf8')));
    const { latencies } = JSON.parse(await readFile(path.join(DIR, 'latencies.json'), 'utf8'));
    return { results, touches: touchesFromLatencies(results, latencies) };
}

const reference = buildFingerReference([
    { kind: 'tap', durationMs: 80, samples: [{ tMs: 0, x: 1, y: 1, radius: 40, radiusTolerance: 6.69 }, { tMs: 80, x: 1, y: 1, radius: 0 }] },
]);

test('the recorded run: the finger\'s gestures 0-1 are not from the farm, the rest are matched', async () => {
    const { results, touches } = await recordedRun();
    assert.equal(touches.length, 7);
    const match = matchFarmTouches(results, touches);
    assert.equal(match.method, 'timing');
    assert.deepEqual(match.notFromFarm.map((entry) => entry.gesture), [0, 1]);
    assert.deepEqual(match.farmGestures, [2, 3, 4, 5, 6, 7, 8]);
    assert.deepEqual(match.unmatchedTouches, []);
    // The phone writes startedAt to the second, and its clock isn't the Mac's: the offset is found from the data.
    assert.ok(Math.abs(match.offsetMs! + 1448) < 400, `offset ${match.offsetMs}`);
    assert.deepEqual(match.notFromFarm[0], {
        gesture: 0, kind: 'tap', screenId: 'tiktok-account-own-profile', atMs: results.gestures[0]!.startedAtMs,
        durationMs: results.gestures[0]!.durationMs, fingers: 1, start: { x: 25, y: 876.5 }, end: { x: 31.5, y: 874.5 },
        radius: 40.11328125, radiusTolerance: 6.685546875,
    });
});

test('the recorded run, with the touch kinds the bench now saves: same answer', async () => {
    const { results, touches } = await recordedRun();
    const withKinds = touches.map((touch) => {
        const gesture = results.gestures.find((entry) => entry.start.x === touch.first!.x && entry.start.y === touch.first!.y)!;
        return { ...touch, points: [touch.first!], travelPt: Math.hypot(gesture.end.x - gesture.start.x, gesture.end.y - gesture.start.y) };
    });
    const match = matchFarmTouches(results, withKinds);
    assert.deepEqual(match.notFromFarm.map((entry) => entry.gesture), [0, 1]);
    assert.deepEqual(match.farmGestures, [2, 3, 4, 5, 6, 7, 8]);
});

test('re-scored, the recorded run no longer fails on the finger\'s 763 pt "miss"', async () => {
    const { results, touches } = await recordedRun();
    const card = buildScorecard({ backend: 'wda', results, rows: [], labels: new Map(), reference, touches });
    const check = (id: string) => card.checks.find((entry) => entry.id === id)!;
    assert.equal(check('tap-hits').status, 'pass');
    assert.equal(check('tap-hits').value, '1/1 (100%), worst miss 0.0 pt');
    assert.deepEqual(card.taps.map((tap) => tap.gesture), [3]);
    assert.equal(card.swipes.length, 6);
    assert.equal(check('not-from-farm').status, 'info');
    assert.match(check('not-from-farm').value, /2 gestures \(#0, #1\)/);
    assert.equal(check('farm-acted').value, '7 gestures on 8 screens shown');
    // The finger's 40.11 pt contact isn't scored: WDA's fixed contact size, like the reference finger's, never changes.
    assert.match(check('radius-variation').value, /^0% of 7 touches differ from the most common 24\.19 pt$/);
    assert.equal(check('radius-variation').status, 'pass');
    assert.equal(card.latencies.length, 7);
    assert.deepEqual(card.touchMatch.notFromFarm.map((entry) => entry.gesture), [0, 1]);
});

test('timing and place decide, not contact size; with no timings every gesture counts', async () => {
    const { results, touches } = await recordedRun();
    // A farm touch that looks exactly like a finger (BLE) is still the farm's.
    const fingerLike = structuredClone(results);
    for (const gesture of fingerLike.gestures) for (const sample of gesture.samples) Object.assign(sample, { radius: 40.11, radiusTolerance: 6.69 });
    assert.deepEqual(matchFarmTouches(fingerLike, touches).farmGestures, [2, 3, 4, 5, 6, 7, 8]);
    // A tap made at the right moment but far from where the farm touched is not the farm's.
    const moved = structuredClone(results);
    moved.gestures[3]!.start = { x: 40, y: 120 };
    moved.gestures[3]!.end = { x: 40, y: 120 };
    assert.deepEqual(matchFarmTouches(moved, touches).notFromFarm.map((entry) => entry.gesture), [0, 1, 3]);
    // A request that tapped can't explain a swipe in the same place.
    const kinds = touches.map((touch) => ({ ...touch, travelPt: 0 }));
    assert.deepEqual(matchFarmTouches(results, kinds).farmGestures, [3]);
    // No timings: nothing to match against, nothing excluded.
    const none = matchFarmTouches(results, []);
    assert.equal(none.method, 'none');
    assert.equal(none.farmGestures.length, 9);
    assert.equal(buildScorecard({ backend: 'wda', results, rows: [], labels: new Map(), reference }).checks.find((entry) => entry.id === 'tap-hits')!.status, 'fail');
});

test('a BLE run: each touch comes at the end of a request that first glides the pointer for seconds', () => {
    // Phone clock 31 650 ms behind the Mac; the glide before each touch lasts 0.3 to 11 s.
    const started = Date.parse('2026-12-02T15:16:25Z');
    const glides = [7900, 2700, 5700, 3000, 300, 10900, 2000];
    const gestures = glides.map((_, index) => {
        const swipe = index % 2 === 1;
        const start = { x: 200 + index, y: 600 };
        return {
            index, kind: swipe ? 'swipe_up' : 'tap', screenId: 's', startedAtMs: 20_000 + index * 25_000, durationMs: swipe ? 300 : 110, fingers: 1,
            start, end: swipe ? { x: start.x, y: 250 } : start, samples: [],
        };
    });
    const results = { startedAt: '2026-12-02T15:16:25Z', gestures } as unknown as ReplayResults;
    const touches: TouchRequest[] = gestures.map((gesture, index) => {
        const downAt = started + gesture.startedAtMs + 31_650;
        return { startedAt: downAt - glides[index]!, endedAt: downAt + gesture.durationMs + 20, points: [gesture.start], travelPt: index % 2 === 1 ? 350 : 0 };
    });
    const match = matchFarmTouches(results, touches);
    assert.deepEqual(match.notFromFarm, []);
    assert.deepEqual(match.pairs, glides.map((_, index) => ({ gesture: index, touch: index })));
    assert.ok(Math.abs(match.offsetMs! + 31_650) < 300, `offset ${match.offsetMs}`);
});

test('shared offset and touch shapes', () => {
    assert.equal(sharedOffset([]), undefined);
    // Three gestures allow -1500..-1400; the fourth's span is elsewhere.
    assert.equal(sharedOffset([
        { gesture: 0, from: -1600, until: -1400 }, { gesture: 1, from: -1500, until: -1300 }, { gesture: 2, from: -9000, until: -1000 },
        { gesture: 3, from: 2900, until: 3100 },
    ]), -1450);
    // One gesture that fits two requests counts once; a tie goes to the offset nearest zero.
    assert.equal(sharedOffset([{ gesture: 0, from: 800, until: 1000 }, { gesture: 0, from: 850, until: 950 }, { gesture: 1, from: 0, until: 200 }]), 100);
    assert.deepEqual(touchShape([
        { type: 'pointerMove', x: 200, y: 650 }, { type: 'pointerDown' }, { type: 'pointerMove', x: 205, y: 500 },
        { type: 'pointerMove', x: 210, y: 300 }, { type: 'pointerUp' },
    ]), { points: [{ x: 200, y: 650 }], travelPt: 350.1 });
    assert.deepEqual(touchShape([
        { type: 'pointerMove', x: 10, y: 20 }, { type: 'pointerDown' }, { type: 'pointerUp' }, { type: 'pause' },
        { type: 'pointerMove', x: 12, y: 21 }, { type: 'pointerDown' }, { type: 'pointerUp' },
    ]), { points: [{ x: 10, y: 20 }, { x: 12, y: 21 }], travelPt: 0 });
});
