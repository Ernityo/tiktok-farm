// The Farm Bench scorecard, baseline comparison, screenshot-hiding check,
// scripted decider and finger reference, on synthetic data.

import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import sharp from 'sharp';

import { compareWithBaseline, readBaseline, writeBaseline, type BaselineEntry } from '../src/bench/baseline.js';
import { changedShare, checkCaptureLeaks, counterBox, leakVerdict, persistentDots, rawImage } from '../src/bench/capture-leak.js';
import { fingerprint, fingerprintDistance, matchFingerprint, scenarioFingerprints } from '../src/bench/fingerprint.js';
import { buildFingerReference, curvature, fingerGestures, loadFingerReference, speed, type FingerReference } from '../src/bench/finger-reference.js';
import type { ReplayGesture, ReplayResults, ReplaySample } from '../src/bench/replay-results.js';
import type { Scenario, ScenarioScreen } from '../src/bench/scenario.js';
import {
    accessibilityReads,
    actionLatencies, BENCH_THRESHOLDS, buildScorecard, exactCadenceShare, farmDecision, inFingerRange, quantile, scoreDecisions,
    scoreSwipes, scoreTaps, scoreTyping, touchStats, typingSessions, type FarmRow,
} from '../src/bench/scorecard.js';
import { planScriptedRun } from '../src/bench/action-plan.js';
import { canCommentOn, SCRIPTED_COMMENT, ScriptedDecider, scriptedPlan } from '../src/bench/scripted-decider.js';

// ---------------------------------------------------------------------------
// Synthetic results

type SampleOptions = Partial<ReplaySample>;

function sample(phase: ReplaySample['phase'], tMs: number, x: number, y: number, options: SampleOptions = {}): ReplaySample {
    return {
        finger: 0, phase, tMs, timestamp: 1000 + tMs / 1000, x, y, preciseX: x, preciseY: y,
        radius: phase === 'ended' ? 0 : 40.11, radiusTolerance: 6.69, maximumPossibleForce: 0, altitudeAngle: Math.PI / 2, azimuthAngle: 0,
        type: 'direct', tapCount: 1, coalesced: [], predicted: [], ...options,
    };
}

let index = 0;
function tap(screenId: string, at: { x: number; y: number }, startedAtMs: number, extra: Partial<ReplayGesture> = {}, options: SampleOptions = {}): ReplayGesture {
    return {
        index: index++, kind: 'tap', screenId, startedAtMs, durationMs: 80, fingers: 1, start: at, end: at,
        samples: [sample('began', 0, at.x, at.y, options), sample('ended', 80, at.x, at.y, options)], ...extra,
    };
}

function swipe(screenId: string, startedAtMs: number, extra: Partial<ReplayGesture> = {}, options: SampleOptions = {}): ReplayGesture {
    const points = [[300, 650], [305, 560], [312, 470], [318, 380]] as const;
    const samples = points.map(([x, y], k) => sample(k === 0 ? 'began' : k === points.length - 1 ? 'ended' : 'moved', k * 16.67 + (k === 2 ? 0.6 : 0), x, y, {
        ...(k > 0 && k < points.length - 1 ? { predicted: [{ tMs: k * 16.67 + 8, timestamp: 1000 + (startedAtMs + k * 16.67) / 1000, x, y: y - 10, preciseX: x, preciseY: y - 10, radius: 40, radiusTolerance: 6.69 }] } : {}),
        ...options,
    }));
    return {
        index: index++, kind: 'swipe_up', screenId, startedAtMs, durationMs: 160, fingers: 1, start: { x: 300, y: 650 }, end: { x: 318, y: 380 },
        samples, action: { name: 'swipeUp', target: 'next' }, ...extra,
    };
}

function results(gestures: ReplayGesture[], overrides: Partial<ReplayResults> = {}): ReplayResults {
    return {
        version: 1, phoneUDID: 'u', scenario: { name: 's', createdAt: '2026-11-30T12:00:00Z', verifiedOnly: true },
        startedAt: '2026-11-30T12:00:00.000Z', startedUptime: 1000, updatedAt: '2026-11-30T12:01:00Z', finished: false,
        screen: { width: 414, height: 896, scale: 2, nativeScale: 2 }, drawings: 'hidden', secureLayer: true, boxes: false, autostart: true,
        visits: [{ index: 0, screenId: 'a', atMs: 0, reason: 'start', frames: [] }], gestures, typing: [],
        environment: [
            { atMs: 1, name: 'screenCaptured', value: false }, { atMs: 1, name: 'assistiveTouch', value: false },
            { atMs: 1, name: 'mice', value: 0 }, { atMs: 1, name: 'hardwareKeyboard', value: false },
        ],
        counts: { taps: 0, hits: 0, misses: 0, swipes: 0, screensShown: 1, accessibilityReads: 0, hoverEvents: 0, keyPresses: 0 },
        ...overrides,
    };
}

const reference: FingerReference = buildFingerReference([
    ...[60, 70, 80, 90, 100, 110].map((durationMs, i) => ({ kind: 'tap', durationMs, samples: [{ tMs: 0, x: 1, y: 1, radius: 36 + i * 3, radiusTolerance: 6.69 }, { tMs: durationMs, x: 1, y: 1, radius: 0 }] })),
    ...[150, 170, 190].map((durationMs, i) => ({
        kind: 'swipe_up', durationMs,
        samples: [0, 1, 2, 3].map((k) => ({ tMs: k * 16.6 + (k % 2) * 0.9, x: 300 + k * k * (2 + i), y: 650 - k * 90, radius: 40 })),
    })),
]);

// ---------------------------------------------------------------------------

test('taps: hit, miss distance, and a tap replay acted on without a button', () => {
    const r = results([
        tap('a', { x: 383, y: 472 }, 100, { match: { control: 'like', hit: true, missDistancePt: 0, centreDistancePt: 1 }, action: { name: 'like', target: 'b' } }),
        tap('a', { x: 300, y: 472 }, 900, { match: { control: 'like', hit: false, missDistancePt: 63, centreDistancePt: 83 } }),
        tap('p', { x: 200, y: 400 }, 2000, { action: { name: 'tapPast', target: 'a' } }),
        tap('q', { x: 200, y: 400 }, 3000),
    ]);
    const taps = scoreTaps(r);
    assert.deepEqual(taps.map((entry) => [entry.hit, entry.missDistancePt]), [[true, 0], [false, 63], [true, undefined], [false, undefined]]);
});

test('swipes page when replay moved on; a long `other` move counts as a swipe that did not page', () => {
    const r = results([
        swipe('a', 100),
        swipe('b', 900, { action: undefined }),
        { ...tap('c', { x: 300, y: 650 }, 2000), kind: 'other', end: { x: 300, y: 600 } },
    ]);
    assert.deepEqual(scoreSwipes(r).map((entry) => entry.paged), [true, false, false]);
    // Each swipe carries what the realism checks measure: distance, speed, peak speed, curvature.
    const first = scoreSwipes(r)[0]!;
    assert.equal(Math.round(first.distancePt), Math.round(Math.hypot(18, 270)));
    assert.equal(first.speed, first.distancePt / 160);
    assert.ok(first.peakSpeed! > first.speed!, `peak ${first.peakSpeed} over mean ${first.speed}`);
    assert.ok(first.curvature > 0 && first.curvature < 0.05);
});

test('swipe speed, curvature and tap down are held to the finger\'s middle half, widened by rangeMargin', () => {
    const finger = [1, 2, 3, 4, 5, 6, 7, 8, 9]; // 25 %: 3, 75 %: 7; 5-95 %: 1.4-8.6
    const middle = inFingerRange(2.6, finger, 0.15, [0.25, 0.75])!;
    assert.deepEqual([middle.pass, middle.from, middle.to, middle.low.toFixed(2), middle.high.toFixed(2)], [true, 3, 7, '2.55', '8.05']);
    assert.equal(inFingerRange(2.5, finger, 0.15, [0.25, 0.75])!.pass, false);
    assert.equal(inFingerRange(2.5, finger, 0.15)!.pass, true); // the old wide range would let it pass
    assert.deepEqual(BENCH_THRESHOLDS.wda.middleRange, [0.25, 0.75]);

    // A finger whose swipes all go 1 pt/ms; the farm's go about 0.65 pt/ms (as in the run of 2026-11-30T10-12).
    const fingerSwipes = buildFingerReference([0.9, 0.95, 1, 1.05, 1.1, 1.2].map((v) => ({
        kind: 'swipe_up', durationMs: 270 / v, samples: [0, 1, 2, 3].map((k) => ({ tMs: (k * 90) / v, x: 300 + (k === 1 || k === 2 ? 14 : 0), y: 650 - k * 90, radius: 40 })),
    })));
    const slow = (startedAtMs: number) => swipe('a', startedAtMs, { durationMs: 420 });
    const card = buildScorecard({ backend: 'wda', results: results([slow(100), slow(1500), slow(3000)]), rows: [], labels: new Map(), reference: fingerSwipes });
    const check = card.checks.find((entry) => entry.id === 'swipe-speed')!;
    assert.equal(check.status, 'fail');
    assert.match(check.expected, /finger 25–75 % 0\.96–1\.09 pt\/ms, ±15 %: 0\.82–1\.25 pt\/ms/);
    assert.equal(card.touch.finger.swipeSpeed!.q25 !== undefined, true);
    assert.equal(card.touch.fingerSwipes!.length, 6);
    assert.ok(card.touch.farm.swipeDurationMs!.median === 420 && card.touch.farm.swipeDistance!.n === 3);
});

test('typing: one stretch per comment box, compared with what the farm meant', () => {
    const r = results([], {
        typing: [
            { screenId: 'c', atMs: 100, text: 't', location: 0, length: 0, replacement: 't' },
            { screenId: 'c', atMs: 200, text: 'tr', location: 1, length: 0, replacement: 'r' },
            { screenId: 'c2', atMs: 30_000, text: 'x', location: 0, length: 0, replacement: 'x' },
        ],
    });
    assert.deepEqual(typingSessions(r), [{ screenId: 'c', text: 'tr' }, { screenId: 'c2', text: 'x' }]);
    const rows: FarmRow[] = [{ video: 1, decision: 'watch', comment: 'tr' }, { video: 2, decision: 'watch' }, { video: 3, decision: 'watch', comment: 'xy' }];
    assert.deepEqual(scoreTyping(r, rows).map((entry) => [entry.video, entry.typed, entry.exact]), [[1, 'tr', true], [3, 'x', false]]);
});

test('decisions: rule skips and model watches against the labels', () => {
    assert.equal(farmDecision({ auto: 'ad' }), 'skip-ad');
    assert.equal(farmDecision({ decision: { by: 'model' } }), 'watch');
    assert.equal(farmDecision({ auto: 'model-error' }), 'model-error');
    const labels = new Map<string, string | undefined>([['ad', 'skip-ad'], ['feed', undefined]]);
    const scores = scoreDecisions([
        { video: 1, screenId: 'ad', decision: 'skip-ad' },
        { video: 2, screenId: 'feed', decision: 'skip-card' },
        { video: 3, decision: 'watch' },
    ], labels);
    assert.deepEqual(scores.map((entry) => entry.pass), [true, false, true]);
});

test('touch stats: radius, tolerance, cadence, coalesced duplicates, predicted share, gaps', () => {
    const stats = touchStats(results([tap('a', { x: 1, y: 1 }, 0), swipe('a', 1000), tap('a', { x: 1, y: 1 }, 1500)]));
    assert.equal(stats.gestures, 3);
    assert.deepEqual([...new Set(stats.radius)], [40.11]);
    assert.equal(stats.moves, 2);
    assert.equal(stats.movesWithPredicted, 2);
    assert.deepEqual(stats.gapsMs, [920, 340]);
    assert.equal(stats.tapDownMs.length, 2);
    const duplicated = touchStats(results([swipe('a', 0, {}, {
        coalesced: [
            { tMs: 0, timestamp: 1000.5, x: 1, y: 1, preciseX: 1, preciseY: 1, radius: 40, radiusTolerance: 6.69 },
            { tMs: 0, timestamp: 1000.5, x: 1, y: 1, preciseX: 1, preciseY: 1, radius: 40, radiusTolerance: 6.69 },
        ],
    })]));
    assert.ok(duplicated.coalescedDuplicates > 0);
});

test('cadence exactness: a synthetic 8.333 ms clock vs a wobbling finger', () => {
    assert.equal(exactCadenceShare([8.3333333, 16.6666667, 25]), 1);
    assert.equal(exactCadenceShare([7.8, 9, 16.5]), 0);
    assert.equal(exactCadenceShare([]), undefined);
});

test('finger ranges, quantiles, curvature and speed', () => {
    assert.equal(quantile([1, 2, 3, 4, 5], 0.5), 3);
    assert.deepEqual(inFingerRange(10, [8, 9, 10, 11, 12], 0), { pass: true, low: 8.2, high: 11.8, from: 8.2, to: 11.8 });
    assert.equal(inFingerRange(20, [8, 9, 10, 11, 12], 0.15)!.pass, false);
    assert.equal(inFingerRange(1, [], 0.15), undefined);
    assert.equal(curvature([{ x: 0, y: 0 }, { x: 5, y: 50 }, { x: 0, y: 100 }]), 0.05);
    assert.equal(speed([{ x: 0, y: 0 }, { x: 0, y: 100 }], 200), 0.5);
});

test('hardened WDA: the low-level tells are known and expected, the run still passes', () => {
    // WDA-like touches: fixed radius 24.19, zero tolerance, exact clock, no predicted touches, WDA reads the tree.
    const wdaish = { radius: 24.19, radiusTolerance: 0, predicted: [] } as SampleOptions;
    const exactSwipe = (startedAtMs: number) => {
        const g = swipe('a', startedAtMs, {}, wdaish);
        g.samples = g.samples.map((entry, k) => ({ ...entry, tMs: k * 25, timestamp: 1000 + (startedAtMs + k * 25) / 1000, radius: entry.phase === 'ended' ? 0 : 24.19 }));
        return g;
    };
    const r = results([
        tap('a', { x: 383, y: 472 }, 100, { match: { control: 'like', hit: true, missDistancePt: 0, centreDistancePt: 1 }, action: { name: 'like', target: 'b' } }, wdaish),
        exactSwipe(1400), tap('a', { x: 200, y: 400 }, 2300, {}, wdaish), exactSwipe(3900), exactSwipe(5100),
    ], { counts: { taps: 2, hits: 1, misses: 0, swipes: 3, screensShown: 3, accessibilityReads: 4, hoverEvents: 0, keyPresses: 0 } });
    const card = buildScorecard({ backend: 'wda', results: r, rows: [], labels: new Map(), reference });
    const status = (id: string) => card.checks.find((check) => check.id === id)!.status;
    assert.equal(status('radius-range'), 'known');
    // This synthetic finger lands with a different radius on most touches (6 of 9); WDA's fixed 24.19 pt never
    // changes. Not a known tell (the XR finger recordings never change either), so it fails outright here.
    assert.equal(status('radius-variation'), 'fail');
    assert.match(card.checks.find((check) => check.id === 'radius-variation')!.expected, /finger's 67% \(6 of 9 touches/);
    assert.equal(status('tolerance'), 'known');
    assert.equal(status('predicted-share'), 'known');
    // Not a known WDA tell any more: reads away from typing fail on every backend.
    assert.equal(status('accessibility-reads'), 'fail');
    assert.equal(status('touch-type'), 'pass');
    assert.match(card.checks.find((check) => check.id === 'tolerance')!.note!, /known, expected/);
    assert.ok(card.checks.filter((check) => check.status === 'fail').every((check) => !BENCH_THRESHOLDS.wda.expectedFail.includes(check.id)));
    assert.ok(!BENCH_THRESHOLDS.wda.expectedFail.includes('accessibility-reads'));
    // The same touches from the BLE backend fail the gate: zero tolerance is a known BLE tell
    // (AssistiveTouch pointer), but the fixed WDA radius is not.
    const ble = buildScorecard({ backend: 'ble', results: r, rows: [], labels: new Map(), reference });
    assert.equal(ble.pass, false);
    assert.equal(ble.checks.find((check) => check.id === 'tolerance')!.status, 'known');
    assert.equal(ble.checks.find((check) => check.id === 'radius-range')!.status, 'fail');
    assert.equal(ble.checks.find((check) => check.id === 'accessibility-reads')!.status, 'fail');
});

test('environment: a mouse, AssistiveTouch, hover, key presses or a trip to the background fail', () => {
    const r = results([tap('a', { x: 1, y: 1 }, 0)], {
        environment: [
            { atMs: 1, name: 'assistiveTouch', value: true }, { atMs: 1, name: 'mice', value: 1 }, { atMs: 5, name: 'background', value: true },
            { atMs: 1, name: 'screenCaptured', value: false }, { atMs: 1, name: 'sceneCaptured', value: true },
        ],
        counts: { taps: 1, hits: 0, misses: 0, swipes: 0, screensShown: 1, accessibilityReads: 0, hoverEvents: 3, keyPresses: 2 },
    });
    const card = buildScorecard({ backend: 'wda', results: r, rows: [], labels: new Map(), reference });
    const failed = card.checks.filter((check) => check.status === 'fail').map((check) => check.id);
    for (const id of ['assistive-touch', 'scene-captured', 'mice', 'hover', 'key-presses', 'foreground']) assert.ok(failed.includes(id), id);
    assert.equal(card.checks.find((check) => check.id === 'screen-captured')!.status, 'pass');
    assert.equal(card.checks.find((check) => check.id === 'voice-over')!.status, 'n/a');
});

test('accessibility reads: the ones next to a text change are iOS\'s own and are set apart', () => {
    const counts = { taps: 1, hits: 0, misses: 0, swipes: 0, screensShown: 1, accessibilityReads: 5, hoverEvents: 0, keyPresses: 0 };
    const typing = [5000, 5500].map((atMs, index) => ({ screenId: 'a', atMs, text: 'ab'.slice(0, index + 1), location: index, length: 0, replacement: 'ab'[index]! }));
    const check = (extra: Partial<ReplayResults>) => buildScorecard({
        backend: 'ble', results: results([tap('a', { x: 1, y: 1 }, 0)], { counts, typing, ...extra }), rows: [], labels: new Map(), reference,
    }).checks.find((entry) => entry.id === 'accessibility-reads')!;

    // A finger typing two letters: four reads right after the letters, nothing else.
    const typed = results([], { counts: { ...counts, accessibilityReads: 4 }, typing, accessibilityReadTimes: [5030, 5040, 5530, 5540] });
    assert.deepEqual(accessibilityReads(typed), { other: 0, typing: 4, timed: true });
    const finger = check({ counts: { ...counts, accessibilityReads: 4 }, accessibilityReadTimes: [5030, 5040, 5530, 5540] });
    assert.equal(finger.status, 'pass');
    assert.equal(finger.value, '0');
    assert.match(finger.note!, /4 more within 250 ms after a text change/);

    // One read just before the first letter and one 300 ms after the last: those are real tree reads.
    const snapshot = check({ accessibilityReadTimes: [4990, 5030, 5040, 5530, 5800] });
    assert.equal(snapshot.status, 'fail');
    assert.equal(snapshot.value, '2');

    // Reads past the app's cap have no time and count.
    assert.deepEqual(accessibilityReads(results([], { counts, typing, accessibilityReadTimes: [5030, 5040] })), { other: 3, typing: 2, timed: true });

    // An older app build has the total only: with typing in the run it can't be judged; without typing it counts.
    assert.equal(check({}).status, 'n/a');
    assert.equal(check({ typing: [] }).status, 'fail');
});

test('latency: captures and action overhead, pairing touches with the gestures they made', () => {
    const r = results([tap('a', { x: 100, y: 200 }, 1000), swipe('a', 3000)]);
    const started = Date.parse(r.startedAt);
    const latencies = actionLatencies(r, [
        { startedAt: started + 900, endedAt: started + 1300, first: { x: 100, y: 200 } },
        { startedAt: started + 2000, endedAt: started + 2100, first: { x: 10, y: 10 } }, // nothing there: not paired
        { startedAt: started + 2900, endedAt: started + 3400, first: { x: 301, y: 651 } },
    ]);
    // The start lag has the estimated clock difference taken out: with touches 100 ms into requests that outlast them
    // by 320-340 ms, the estimate (the middle of what both pairs allow) is -60 ms.
    assert.deepEqual(latencies.map((entry) => [entry.overheadMs, entry.startLagMs]), [[320, 160], [340, 160]]);
    // A typing request (the tap on the text box inside seconds of typing) is matched, never timed.
    const typing = { startedAt: started + 800, endedAt: started + 6000, first: { x: 100, y: 200 }, points: [{ x: 100, y: 200 }], travelPt: 0, typing: true };
    assert.deepEqual(actionLatencies(r, [typing]), []);
    const card = buildScorecard({
        backend: 'wda', results: r, rows: [], labels: new Map(), reference,
        captures: [{ startedAt: 0, endedAt: 3000 }, { startedAt: 0, endedAt: 100 }],
    });
    assert.equal(card.checks.find((check) => check.id === 'capture-latency')!.status, 'fail');
    assert.equal(card.checks.find((check) => check.id === 'action-start-lag')!.status, 'info');
});

test('screenshot hiding: only the hidden mode is gated; visible is shown only', () => {
    const r = results([tap('a', { x: 1, y: 1 }, 0)]);
    const leaked = buildScorecard({ backend: 'wda', results: r, rows: [], labels: new Map(), reference, leak: { drawings: 'hidden', verdict: 'leaked', regionsChecked: 3, regionsLeaked: 1 } });
    assert.equal(leaked.checks.find((check) => check.id === 'drawings-hidden')!.status, 'fail');
    const visible = buildScorecard({ backend: 'wda', results: r, rows: [], labels: new Map(), reference, leak: { drawings: 'visible', verdict: 'leaked', regionsChecked: 3, regionsLeaked: 3 } });
    assert.equal(visible.checks.find((check) => check.id === 'drawings-hidden')!.status, 'info');
});

test('scorecard metrics feed the baseline', () => {
    const r = results([
        tap('a', { x: 383, y: 472 }, 100, { match: { control: 'like', hit: false, missDistancePt: 4, centreDistancePt: 24 } }),
        swipe('a', 1000),
    ]);
    const card = buildScorecard({ backend: 'wda', results: r, rows: [{ video: 1, screenId: 'a', decision: 'watch' }], labels: new Map([['a', undefined]]), reference });
    assert.equal(card.metrics.tapHitRate, 0);
    assert.equal(card.metrics.meanMissPt, 4);
    assert.equal(card.metrics.swipePageRate, 1);
    assert.equal(card.metrics.decisionMatchRate, 1);
    assert.equal(card.pass, false);
});

// ---------------------------------------------------------------------------
// Baseline

const entry = (metrics: Record<string, number>, checks: BaselineEntry['checks'] = {}): BaselineEntry => ({
    savedAt: '2026-11-30T12:00:00Z', run: 'r1', sha: 'abc', app: 'tiktok', backend: 'wda', metrics, checks,
});

test('baseline comparison: worse numbers beyond their tolerance and checks that stopped passing', () => {
    const before = entry({ tapHitRate: 1, meanMissPt: 0.5, captureP90Ms: 400, realismPassed: 5 }, { 'tap-hits': 'pass', tolerance: 'known' });
    const same = compareWithBaseline(before, { metrics: { tapHitRate: 1, meanMissPt: 2, captureP90Ms: 590, realismPassed: 6 }, checks: { 'tap-hits': 'pass', tolerance: 'known' } });
    assert.deepEqual(same.regressions, []);
    const worse = compareWithBaseline(before, { metrics: { tapHitRate: 0.8, meanMissPt: 3, captureP90Ms: 700, realismPassed: 4 }, checks: { 'tap-hits': 'fail', tolerance: 'known' } });
    assert.deepEqual(worse.regressions.map((regression) => regression.id).sort(), ['captureP90Ms', 'meanMissPt', 'realismPassed', 'tap-hits', 'tapHitRate']);
    assert.ok(worse.rows.find((row) => row.id === 'tapHitRate')!.regression);
    const missing = compareWithBaseline(undefined, { metrics: { tapHitRate: 1 }, checks: {} });
    assert.equal(missing.missing, true);
    assert.deepEqual(missing.regressions, []);
});

test('baseline comparison: tiny timings may grow by up to 250 ms (CoreDevice latency 3 → 5 ms is noise)', () => {
    const before = entry({ actionOverheadP90Ms: 3, captureP90Ms: 10 });
    assert.deepEqual(compareWithBaseline(before, { metrics: { actionOverheadP90Ms: 4.8, captureP90Ms: 250 }, checks: {} }).regressions, []);
    const slower = compareWithBaseline(before, { metrics: { actionOverheadP90Ms: 300, captureP90Ms: 300 }, checks: {} });
    assert.deepEqual(slower.regressions.map((regression) => regression.id).sort(), ['actionOverheadP90Ms', 'captureP90Ms']);
});

test('baseline file: one entry per app and backend', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'pf-baseline-'));
    const file = path.join(dir, 'baseline.json');
    assert.deepEqual(await readBaseline(file), { version: 1, entries: {} });
    await writeBaseline(entry({ tapHitRate: 1 }), file);
    await writeBaseline({ ...entry({ tapHitRate: 0.5 }), backend: 'ble' }, file);
    const saved = await readBaseline(file);
    assert.deepEqual(Object.keys(saved.entries).sort(), ['tiktok/ble', 'tiktok/wda']);
});

// ---------------------------------------------------------------------------
// Screenshot hiding

const solid = (r: number, g: number, b: number) => sharp({ create: { width: 828, height: 1792, channels: 3, background: { r, g, b } } }).png().toBuffer();

/** `base` with a black box drawn at `box` (points), as the counter or a dot would be. */
async function drawn(base: Buffer, box: [number, number, number, number]): Promise<Buffer> {
    const [x, y, w, h] = box.map((value) => Math.round(value * 2)) as [number, number, number, number];
    const patch = await sharp({ create: { width: w, height: h, channels: 3, background: { r: 0, g: 0, b: 0 } } }).png().toBuffer();
    return sharp(base).composite([{ input: patch, left: x, top: y }]).jpeg({ quality: 80 }).toBuffer();
}

test('changedShare sees a drawing, not JPEG noise', async () => {
    const base = await solid(180, 120, 60);
    const noisy = await sharp(base).jpeg({ quality: 70 }).toBuffer();
    const box: [number, number, number, number] = [24, 1676, 80, 32];
    assert.equal(changedShare(await rawImage(base), await rawImage(noisy), box), 0);
    const counter = await drawn(base, counterBox({ width: 414, height: 896 }));
    assert.ok(changedShare(await rawImage(base), await rawImage(counter), box) > 0.9);
});

test('checkCaptureLeaks: clean captures → hidden; the counter or a dot in a capture → leaked', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'pf-leak-'));
    const image = await solid(180, 120, 60);
    await writeFile(path.join(dir, 'a.png'), image);
    const scenario: Pick<Scenario, 'screens' | 'device'> = {
        device: { model: 'iphone-xr', width: 414, height: 896, scale: 2 },
        screens: [{ id: 'a', app: 'tiktok', screen: 'feed', image: 'a.png', controls: {}, next: {}, tapPast: false }],
    };
    const prints = await scenarioFingerprints(dir, scenario);
    const startedAt = Date.parse('2026-11-30T12:00:00.000Z');
    // A tap that didn't change the screen at 1 s: its dot stays.
    const r = results([tap('a', { x: 200, y: 300 }, 1000)]);
    assert.equal(persistentDots(r).length, 1);

    const clean = await checkCaptureLeaks({ results: r, captures: [{ at: startedAt + 2000, image }], scenario, scenarioFolder: dir, prints });
    assert.equal(clean.verdict, 'hidden');
    assert.deepEqual(clean.regions.map((region) => region.kind), ['counter', 'dot']);

    const withDot = await drawn(image, [196, 296, 8, 8]);
    const dotted = await checkCaptureLeaks({ results: r, captures: [{ at: startedAt + 2000, image: withDot }], scenario, scenarioFolder: dir, prints });
    assert.equal(dotted.verdict, 'leaked');
    assert.equal(dotted.regions.find((region) => region.kind === 'dot')!.leaked, true);

    const withCounter = await drawn(image, counterBox({ width: 414, height: 896 }));
    assert.equal((await checkCaptureLeaks({ results: r, captures: [{ at: startedAt + 100, image: withCounter }], scenario, scenarioFolder: dir, prints })).verdict, 'leaked');

    const off = await checkCaptureLeaks({ results: { ...r, drawings: 'off' }, captures: [{ at: startedAt, image: withCounter }], scenario, scenarioFolder: dir, prints });
    assert.equal(off.verdict, 'unchecked');
    // A capture that matches no screen (a keyboard over it, say) isn't judged.
    const other = await checkCaptureLeaks({ results: r, captures: [{ at: startedAt, image: await solid(10, 10, 250) }], scenario, scenarioFolder: dir, prints });
    assert.equal(other.verdict, 'unchecked');
    assert.equal(leakVerdict([]), 'unchecked');
});

// ---------------------------------------------------------------------------
// Scripted decider and fingerprints

const scenarioScreen = (id: string, overrides: Partial<ScenarioScreen> = {}): ScenarioScreen => ({
    id, app: 'tiktok', screen: 'feed', image: `images/${id}.png`, controls: { like: { box: [363, 452, 40, 40], on: false } }, next: {}, tapPast: false, ...overrides,
});

test('the scripted plan follows the label, then the run plan: one action per kind, the rest watched or skipped in turn', () => {
    const screens = [
        scenarioScreen('a'), scenarioScreen('b'), scenarioScreen('c'), scenarioScreen('d', { controls: { like: { box: [1, 1, 1, 1], on: true } } }),
        scenarioScreen('ad', { decision: 'skip-ad' }),
    ];
    const scenario = { screens, order: screens.map((screen) => screen.id) };
    const run = planScriptedRun(scenario, { app: 'tiktok', videos: 5 });
    const at = (id: string) => scriptedPlan(screens.find((screen) => screen.id === id), run);
    assert.equal(at('a').likeAtMs, 900);
    assert.equal(at('a').watch, 'short');
    assert.equal(at('b').likeAtMs, null);
    assert.equal(at('b').watch, 'short');
    assert.equal(at('c').watch, 'skip');
    assert.equal(at('d').likeAtMs, null); // already liked
    assert.equal(at('ad').watch, 'skip');
    assert.equal(scriptedPlan(undefined, run).watch, 'short');
});

test('the scripted decider comments once, on the first screen whose comment button opens a text box', () => {
    const screens = [
        scenarioScreen('a'),
        scenarioScreen('b', { controls: { comment: { box: [1, 1, 10, 10] } }, next: { comment: 'sheet' } }),
        scenarioScreen('sheet', { screen: 'comment-sheet', controls: { textBox: { box: [20, 840, 280, 30] } }, textInput: { box: [20, 840, 280, 30] } }),
    ];
    const scenario = { screens, order: ['a', 'b'] };
    assert.equal(canCommentOn(screens[1]!, scenario), true);
    assert.equal(canCommentOn(screens[0]!, scenario), false);
    const plan = scriptedPlan(screens[1], planScriptedRun(scenario, { app: 'tiktok', videos: 2, comment: SCRIPTED_COMMENT }));
    assert.deepEqual([plan.watch, plan.comment], ['full', SCRIPTED_COMMENT]);
});

test('fingerprints tell screens apart; the decider names the screen it saw', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'pf-print-'));
    const { mkdir } = await import('node:fs/promises');
    await mkdir(path.join(dir, 'images'));
    const red = await solid(220, 30, 30);
    const blue = await sharp({ create: { width: 828, height: 1792, channels: 3, background: { r: 30, g: 30, b: 220 } } })
        .composite([{ input: await sharp({ create: { width: 828, height: 400, channels: 3, background: { r: 255, g: 255, b: 255 } } }).png().toBuffer(), left: 0, top: 0 }])
        .png().toBuffer();
    await writeFile(path.join(dir, 'images', 'a.png'), red);
    await writeFile(path.join(dir, 'images', 'b.png'), blue);
    const screens = [scenarioScreen('a'), scenarioScreen('b')];
    const prints = await scenarioFingerprints(dir, { screens });
    assert.equal(prints.length, 2);
    // The model's image is a small JPEG of the screen.
    const small = await sharp(blue).resize({ width: 384 }).jpeg({ quality: 60 }).toBuffer();
    assert.equal(matchFingerprint(await fingerprint(small), prints)?.id, 'b');
    assert.ok(fingerprintDistance(prints[0]!.print, prints[1]!.print) > 0.2);
    const decider = ScriptedDecider.forScenario({ screens, order: ['a', 'b'] }, prints);
    const decision = await decider.decide({
        video: 1, image: small, isAd: false, engagement: { likes: 0, likesAllowed: 1, saves: 0, savesAllowed: 0 },
    });
    assert.equal(decision.provider, 'scripted');
    assert.equal(JSON.parse(decision.raw!).screen, 'b');
    assert.equal(decision.plan.watch, 'short');
    assert.equal(decider.choices[0]!.screenId, 'b');
});

test('a tie between two screens with the same picture goes to the one in the swipe order', async () => {
    const red = await fingerprint(await solid(220, 30, 30));
    const prints = [{ id: 'comment-sheet-empty', print: red }, { id: 'comment-sheet-in-feed', print: red }];
    assert.equal(matchFingerprint(red, prints)?.id, 'comment-sheet-empty');
    assert.equal(matchFingerprint(red, prints, undefined, new Set(['comment-sheet-in-feed']))?.id, 'comment-sheet-in-feed');
    // A clearly closer screen still wins over a preferred one.
    const blue = await fingerprint(await solid(30, 30, 220));
    assert.equal(matchFingerprint(red, [{ id: 'red', print: red }, { id: 'blue', print: blue }], undefined, new Set(['blue']))?.id, 'red');
});

// ---------------------------------------------------------------------------
// Finger reference

test('finger reference: trainer gestures and the finger taps of a contact size check', async () => {
    const trainer = { gestures: [{ kind: 'tap', durationMs: 70, samples: [{ tMs: 0, x: 1, y: 1, nx: 0, ny: 0, radius: 40 }, { tMs: 70, x: 1, y: 1, nx: 0, ny: 0, radius: 0 }] }] };
    const check = {
        taps: [
            { tapper: 'me', kind: 'tap', durationMs: 90, startedAtMs: 0, samples: [{ tMs: 0, x: 1, y: 1, nx: 0, ny: 0, radius: 52, radiusTolerance: 6.69, touchType: 'direct' }, { tMs: 90, x: 1, y: 1, nx: 0, ny: 0, radius: 0 }] },
            { tapper: 'wda', kind: 'tap', durationMs: 50, startedAtMs: 0, samples: [{ tMs: 0, x: 1, y: 1, nx: 0, ny: 0, radius: 24.19, radiusTolerance: 0 }] },
        ],
    };
    assert.equal(fingerGestures(trainer).length, 1);
    assert.equal(fingerGestures(check).length, 1);
    assert.deepEqual(fingerGestures({ something: 1 }), []);
    const dir = await mkdtemp(path.join(os.tmpdir(), 'pf-fingers-'));
    await writeFile(path.join(dir, 'trainer-u-1.json'), JSON.stringify(trainer));
    await writeFile(path.join(dir, 'touchcheck-u-1.json'), JSON.stringify(check));
    await writeFile(path.join(dir, 'notes.json'), '{}');
    const loaded = await loadFingerReference(dir);
    assert.deepEqual(loaded.files, ['touchcheck-u-1.json', 'trainer-u-1.json']);
    assert.equal(loaded.source, 'trainer');
    assert.deepEqual(loaded.radius.sort(), [40, 52]);
    assert.deepEqual(loaded.tolerance, [6.69]);
    assert.deepEqual(loaded.tapDownMs.sort(), [70, 90]);
    // The real recordings in the repo load too.
    const real = await loadFingerReference();
    // (a bench:finger recording, once there is one, replaces the 240-gesture trainer session)
    assert.ok(real.gestures >= 20);
    assert.ok(real.radius.length > 0);
    assert.ok(real.touchRadiusSets.length >= 20);
    assert.equal(real.swipeDurationMs.length, real.swipeDistance.length);
});
