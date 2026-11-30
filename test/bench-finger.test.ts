// The finger reference recorded in Farm Bench's replay mode (npm run bench:finger,
// src/bench/finger.ts), how src/bench/finger-reference.ts loads it, and the
// contact radius check measured against it. A fake devicectl; nothing touches a phone.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import sharp from 'sharp';

import {
    buildFingerReference, loadFingerReference, radiusSet, radiusVariation, replayFingerGestures,
} from '../src/bench/finger-reference.js';
import { fingerInstructions, fingerRecordingName, parseFingerArgs, recordFinger, type FingerDeps } from '../src/bench/finger.js';
import type { ReplayGesture, ReplayResults, ReplaySample } from '../src/bench/replay-results.js';
import { launchReplayCommand, type DevicectlCommand } from '../src/bench/scenario.js';
import { BENCH_THRESHOLDS, radiusVariationCheck, touchStats } from '../src/bench/scorecard.js';
import { saveManifest, type BenchScreen } from '../src/bench/screens.js';

const FIXTURE = path.resolve('test/fixtures/bench-replay/results-20261130-130500.json');
const UDID = '00008020-00012DD93CD9002E';

function sample(phase: ReplaySample['phase'], tMs: number, x: number, y: number, extra: Partial<ReplaySample> = {}): ReplaySample {
    return {
        finger: 0, phase, tMs, timestamp: 1000 + tMs / 1000, x, y, preciseX: x, preciseY: y,
        radius: 40.11328125, radiusTolerance: 6.685546875, maximumPossibleForce: 0, altitudeAngle: Math.PI / 2, azimuthAngle: 0,
        type: 'direct', tapCount: 1, coalesced: [], predicted: [], ...extra,
    };
}

let next = 0;
function gesture(kind: ReplayGesture['kind'], samples: ReplaySample[], durationMs: number): ReplayGesture {
    const first = samples[0]!;
    const last = samples.at(-1)!;
    return {
        index: next++, kind, screenId: 'a', startedAtMs: next * 1000, durationMs, fingers: 1,
        start: { x: first.x, y: first.y }, end: { x: last.x, y: last.y }, samples,
    };
}

async function fixture(): Promise<ReplayResults> {
    return JSON.parse(await readFile(FIXTURE, 'utf8')) as ReplayResults;
}

/** A finger recording: a tap, a swipe (with a second finger brushing the glass, and a coalesced move), and a double tap. */
async function fingerResults(): Promise<ReplayResults> {
    const base = await fixture();
    const swipe = gesture('swipe_up', [
        sample('began', 0, 300, 700),
        sample('moved', 16, 304, 600, {
            coalesced: [
                { tMs: 8, timestamp: 1000.008, x: 302, y: 650, preciseX: 302, preciseY: 650, radius: 40.11328125, radiusTolerance: 6.685546875 },
                { tMs: 16, timestamp: 1000.016, x: 304, y: 600, preciseX: 304, preciseY: 600, radius: 40.11328125, radiusTolerance: 6.685546875 },
            ],
        }),
        sample('moved', 24, 900, 900, { finger: 1, radius: 60 }),
        sample('ended', 32, 306, 500, { radius: 40.11328125 }),
    ], 32);
    const tap = gesture('tap', [sample('began', 0, 200, 400), sample('ended', 70, 200, 400)], 70);
    const double = gesture('double_tap', [sample('began', 0, 200, 400), sample('ended', 60, 200, 400)], 260);
    return { ...base, recordedBy: 'finger', endReason: 'finger-time-up', gestures: [tap, swipe, double] };
}

test('replay finger files: finger 0 only, coalesced points kept, double taps left out, phases decide "down"', async () => {
    const results = await fingerResults();
    const gestures = replayFingerGestures(results);
    assert.deepEqual(gestures.map((entry) => entry.kind), ['tap', 'swipe_up']);
    const swipe = gestures[1]!;
    assert.deepEqual(swipe.samples.map((entry) => [entry.x, entry.y]), [[300, 700], [302, 650], [304, 600], [306, 500]]);
    assert.ok(swipe.samples.every((entry) => entry.radius !== 60), 'the second finger is left out');
    const reference = buildFingerReference(gestures, ['f.json'], 'replay-finger');
    assert.equal(reference.source, 'replay-finger');
    assert.deepEqual(reference.tapDownMs, [70]);
    // Ended samples aren't "down": only began/moved radii, all 40.11.
    assert.deepEqual(reference.touchRadiusSets, [[40.11], [40.11]]);
    assert.deepEqual(reference.swipeDurationMs, [32]);
    assert.deepEqual(reference.swipeDistance, [Math.hypot(6, 200)]);
    assert.equal(reference.swipeSpeed[0], Math.hypot(6, 200) / 32);
    // The farm's own runs (no recordedBy) and other files are not finger recordings.
    assert.deepEqual(replayFingerGestures(await fixture()), []);
    assert.deepEqual(replayFingerGestures({ recordedBy: 'finger', gestures: [] }), []);
});

test('the loader prefers replay finger recordings over the trainer, and says which files it used', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'pf-finger-ref-'));
    const trainer = { gestures: [{ kind: 'tap', durationMs: 99, samples: [{ tMs: 0, x: 1, y: 1, radius: 52 }, { tMs: 99, x: 1, y: 1, radius: 0 }] }] };
    await writeFile(path.join(dir, 'trainer-u-1.json'), JSON.stringify(trainer));
    const onlyTrainer = await loadFingerReference(dir);
    assert.equal(onlyTrainer.source, 'trainer');
    assert.deepEqual(onlyTrainer.files, ['trainer-u-1.json']);

    // A farm run saved under a finger name, and a broken file, don't count.
    await writeFile(path.join(dir, 'finger-tiktok-u-20261201-000000.json'), JSON.stringify(await fixture()));
    await writeFile(path.join(dir, 'finger-tiktok-u-20261201-000001.json'), '{ not json');
    assert.equal((await loadFingerReference(dir)).source, 'trainer');

    await writeFile(path.join(dir, 'finger-tiktok-u-20261201-120000.json'), JSON.stringify(await fingerResults()));
    const loaded = await loadFingerReference(dir);
    assert.equal(loaded.source, 'replay-finger');
    assert.deepEqual(loaded.files, ['finger-tiktok-u-20261201-120000.json']);
    assert.deepEqual(loaded.tapDownMs, [70], 'the trainer tap (99 ms) is not mixed in');

    const empty = await loadFingerReference(path.join(dir, 'nothing-here'));
    assert.equal(empty.source, 'none');
    assert.deepEqual(empty.files, []);
});

test('radius variation: the share of touches off the most common radius', () => {
    assert.deepEqual(radiusSet([40.113, 40.1131, 0, 24.19]), [24.19, 40.11]);
    assert.equal(radiusVariation([]), undefined);
    assert.deepEqual(radiusVariation([[40.11], [40.11], [40.11], [40.11, 52.3]]), { share: 0.25, mode: 40.11, touches: 4, differing: 1 });
});

test('the radius check: against the finger, n/a without one or with too few touches', () => {
    const thresholds = BENCH_THRESHOLDS.wda;
    const xrFinger = { touchRadiusSets: Array.from({ length: 50 }, () => [40.11]) };
    const fixed = { touchRadiusSets: Array.from({ length: 6 }, () => [24.19]) };
    const steady = radiusVariationCheck(fixed, xrFinger, thresholds);
    assert.equal(steady.pass, true, 'a fixed radius is what the XR finger does too');
    assert.equal(steady.value, '0% of 6 touches differ from the most common 24.19 pt');
    assert.match(steady.expected, /finger's 0% \(0 of 50 touches differ from its 40\.11 pt\)/);
    const jittery = { touchRadiusSets: [[40.11], [40.11], [41.2], [39.5], [40.11, 44], [40.11]] };
    assert.equal(radiusVariationCheck(jittery, xrFinger, thresholds).pass, false, 'half the touches change: no XR finger does that');
    assert.equal(radiusVariationCheck(fixed, { touchRadiusSets: [] }, thresholds).pass, undefined);
    assert.equal(radiusVariationCheck(fixed, xrFinger, thresholds).id, 'radius-variation');
    assert.equal(radiusVariationCheck({ touchRadiusSets: [[24.19], [24.19]] }, xrFinger, thresholds).pass, undefined);
    assert.ok(!BENCH_THRESHOLDS.wda.expectedFail.includes('radius-variation'));
});

test('the real XR recordings: a finger never changes radius, so a finger-like run passes the radius check', async () => {
    const real = await loadFingerReference();
    assert.equal(radiusVariation(real.touchRadiusSets)!.share, 0);
    const finger = await fingerResults();
    const check = radiusVariationCheck(touchStats({ ...finger, gestures: [...finger.gestures, ...finger.gestures, ...finger.gestures] }), real, BENCH_THRESHOLDS.ble);
    assert.equal(check.pass, true);
});

test('touch stats keep per-touch radius sets and swipe duration and distance', async () => {
    const stats = touchStats(await fingerResults());
    assert.deepEqual(stats.touchRadiusSets, [[40.11], [40.11]], 'first finger only, like the reference');
    assert.deepEqual(stats.swipeDurationMs, [32]);
    assert.deepEqual(stats.swipeDistance, [Math.hypot(6, 200)]);
});

// ---------------------------------------------------------------------------
// npm run bench:finger

test('the launch command carries -replayFingerSeconds after --', () => {
    assert.deepEqual(launchReplayCommand(UDID, { drawings: 'off', fingerSeconds: 60 }, 'com.example.farmbench').args, [
        'devicectl', 'device', 'process', 'launch', '--device', UDID, '--terminate-existing', 'com.example.farmbench', '--',
        '-replayAutostart', 'YES', '-replayDrawings', 'off', '-replayBoxes', 'NO', '-replayFingerSeconds', '60',
    ]);
    assert.ok(!launchReplayCommand(UDID).args.includes('-replayFingerSeconds'));
    assert.throws(() => launchReplayCommand(UDID, { fingerSeconds: 1.5 }), /whole number/);
});

test('bench:finger arguments', () => {
    assert.deepEqual(parseFingerArgs(['--udid', UDID]), { udid: UDID, app: 'tiktok', seconds: 60 });
    assert.deepEqual(parseFingerArgs(['--app', 'instagram', '--seconds', '90', '--seed', '3'], { IOS_UDID: 'x' }), { udid: 'x', app: 'instagram', seconds: 90, seed: 3 });
    assert.throws(() => parseFingerArgs([], {}), /--udid/);
    assert.throws(() => parseFingerArgs(['--udid', 'x', '--seconds', '5']), /--seconds/);
    assert.throws(() => parseFingerArgs(['--udid', 'x', '--app', 'snapchat']), /--app/);
    assert.equal(fingerRecordingName('tiktok', UDID, new Date(2026, 11, 1, 9, 5, 7)), `finger-tiktok-${UDID}-20261201-090507.json`);
    assert.ok(fingerInstructions(60).some((line) => line.includes('1:00')));
});

test('bench:finger pushes, launches, waits for finished, and saves the results as they are', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'pf-finger-run-'));
    const screensDir = path.join(dir, 'screens');
    await mkdir(path.join(screensDir, 'tiktok'), { recursive: true });
    const screen = (id: string, overrides: Partial<BenchScreen> = {}): BenchScreen => ({
        id, app: 'tiktok', device: 'iphone-xr', screen: 'feed', image: `tiktok/${id}.png`, size: { width: 828, height: 1792 },
        controls: { like: { box: [363, 452, 40, 40], on: false } }, expect: {}, source: { fixture: 'test/fixtures/x.png' },
        verified: { by: 'user', at: '2026-11-30' }, ...overrides,
    });
    for (const id of ['tiktok-feed-1', 'tiktok-feed-2', 'tiktok-ad-1', 'tiktok-unconfirmed']) {
        await writeFile(path.join(screensDir, 'tiktok', `${id}.png`), await sharp({ create: { width: 828, height: 1792, channels: 3, background: '#333' } }).png().toBuffer());
    }
    await saveManifest({
        version: 1,
        screens: [
            screen('tiktok-feed-1'), screen('tiktok-feed-2'), screen('tiktok-ad-1', { screen: 'ad', expect: { isAd: true, decision: 'skip-ad' } }),
            screen('tiktok-unconfirmed', { verified: undefined }),
        ],
    }, screensDir);

    const commands: DevicectlCommand[] = [];
    let pushed = '';
    let polls = 0;
    const finished = await fingerResults();
    const devicectl = async (command: DevicectlCommand) => {
        commands.push(command);
        const args = command.args.join(' ');
        if (args.includes('copy to')) {
            pushed = path.basename(command.args[command.args.indexOf('--source') + 1]!);
            return { stdout: '' };
        }
        if (args.includes('info files')) return { stdout: JSON.stringify({ result: { files: [{ relativePath: 'results-20261201-120000.json' }] } }) };
        if (args.includes('copy from')) {
            polls += 1;
            const destination = command.args[command.args.indexOf('--destination') + 1]!;
            // Poll 1: an older run's file; 2: this run, still going; 3: finished.
            const body = polls === 1
                ? { ...finished, scenario: { ...finished.scenario, name: 'older' } }
                : { ...finished, scenario: { ...finished.scenario, name: pushed }, finished: polls >= 3 };
            await writeFile(destination, JSON.stringify(body));
            return { stdout: '' };
        }
        return { stdout: '' };
    };
    const logs: string[] = [];
    const deps: FingerDeps = { devicectl, sleep: async () => undefined, now: () => new Date(2026, 11, 1, 12, 0, 0), log: (line) => logs.push(line) };
    const recordingsDir = path.join(dir, 'recordings');
    const result = await recordFinger({ udid: UDID, app: 'tiktok', seconds: 60, screensDir, outRoot: path.join(dir, 'runs'), recordingsDir, bundleId: 'com.example.farmbench' }, deps);

    assert.equal(polls, 3);
    assert.equal(result.file, path.join(recordingsDir, `finger-tiktok-${UDID}-20261201-120000.json`));
    assert.deepEqual(await readdir(recordingsDir), [path.basename(result.file)]);
    const saved = JSON.parse(await readFile(result.file, 'utf8')) as ReplayResults;
    assert.equal(saved.recordedBy, 'finger');
    assert.equal(saved.scenario.name, pushed);
    assert.equal(result.taps, 1);
    assert.equal(result.swipes, 1);
    const launch = commands.find((command) => command.args.includes('launch'))!;
    assert.deepEqual(launch.args.slice(launch.args.indexOf('--') + 1), ['-replayAutostart', 'YES', '-replayDrawings', 'off', '-replayBoxes', 'NO', '-replayFingerSeconds', '60']);
    // Feed order of the confirmed screens; the unconfirmed one is left out.
    const scenario = JSON.parse(await readFile(path.join(dir, 'runs', '20261201-120000', 'scenario', pushed, 'scenario.json'), 'utf8')) as { order: string[] };
    assert.deepEqual([...scenario.order].sort(), ['tiktok-ad-1', 'tiktok-feed-1', 'tiktok-feed-2']);
    assert.ok(logs.some((line) => line.includes('tiktok-unconfirmed')));
    assert.ok(logs.some((line) => line.includes('Hold the phone')));
    assert.ok(logs.some((line) => /only 1 swipes/.test(line)));
    // The saved file is what the scorecard now uses.
    assert.equal((await loadFingerReference(recordingsDir)).source, 'replay-finger');
});
