import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { parseReplayResults, readReplayResults, typedText } from '../src/bench/replay-results.js';

// Written by hand from bench-app/FarmBench/ReplayModels.swift (the field names
// the app's JSONEncoder writes). If a field is renamed in Swift or here, update
// both and this fixture.
const SAMPLE = path.resolve('test/fixtures/bench-replay/results-20261130-130500.json');

test('the sample results file from the app parses', async () => {
    const results = await readReplayResults(SAMPLE);
    assert.equal(results.scenario.name, 'tiktok-sample');
    assert.equal(results.finished, true);
    assert.equal(results.gestures.length, 2);
    const [tap, swipe] = results.gestures;
    assert.equal(tap!.kind, 'tap');
    assert.deepEqual(tap!.match, { centreDistancePt: 1.6, control: 'like', hit: true, missDistancePt: 0 });
    assert.deepEqual(tap!.action, { name: 'like', target: 'tiktok-feed-1-liked' });
    assert.equal(tap!.samples[0]!.force, undefined, 'the XR has no pressure sensor, so force is left out');
    assert.equal(tap!.samples[0]!.coalesced.length, 1);
    assert.equal(swipe!.kind, 'swipe_up');
    assert.equal(swipe!.match, undefined);
    assert.equal(swipe!.samples[1]!.predicted.length, 1);
    assert.deepEqual(results.visits.map((visit) => visit.reason), ['start', 'like', 'swipeUp']);
    assert.equal(results.visits[2]!.frames[0]!.frame, 1);
    assert.equal(typedText(results), 'So');
    assert.equal(typedText(results, 'tiktok-feed-1'), '');
    assert.equal(results.environment.find((event) => event.name === 'screenCaptured')?.value, false);
});

test('an unknown or missing field is refused, naming it', async () => {
    const results = await readReplayResults(SAMPLE);
    assert.throws(() => parseReplayResults({ ...results, extra: 1 }), /extra/);
    const { counts: _counts, ...withoutCounts } = results;
    assert.throws(() => parseReplayResults(withoutCounts), /counts/);
    const renamed = structuredClone(results) as unknown as { gestures: Array<{ samples: Array<Record<string, unknown>> }> };
    const first = renamed.gestures[0]!.samples[0]!;
    first.majorRadius = first.radius;
    delete first.radius;
    assert.throws(() => parseReplayResults(renamed), /gestures\.0\.samples\.0/);
});

test('a run still going (not finished, no end time) parses', async () => {
    const results = await readReplayResults(SAMPLE);
    const { endedAt: _endedAt, endReason: _endReason, ...running } = results;
    assert.equal(parseReplayResults({ ...running, finished: false }).finished, false);
});

test('a finger recording (recordedBy "finger", ended when its time ran out) parses; any other recordedBy is refused', async () => {
    const results = await readReplayResults(SAMPLE);
    const finger = parseReplayResults({ ...results, recordedBy: 'finger', endReason: 'finger-time-up' });
    assert.equal(finger.recordedBy, 'finger');
    assert.equal(finger.endReason, 'finger-time-up');
    assert.equal(results.recordedBy, undefined, 'absent: the farm');
    assert.throws(() => parseReplayResults({ ...results, recordedBy: 'robot' }), /recordedBy/);
});
