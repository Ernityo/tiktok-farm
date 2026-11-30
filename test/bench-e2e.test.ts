// npm run bench:e2e orchestration (src/bench/e2e.ts) with a fake devicectl, a
// fake farm session on a fake remote control, and the replay results fixture
// in test/fixtures/bench-replay/. Nothing here touches a phone.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import sharp from 'sharp';

import type { AppContext } from '../src/agent/session.js';
import type { PointerAction } from '../src/devices/humanize.js';
import type { OfflineReport } from '../src/bench/compare.js';
import {
    agentBenchLines, BenchRecorder, deviceDetailsFromListing, firstPoint, parseE2eArgs, patchHash, pickBenchDevice, runE2e, sessionControlBackend,
    type AgentRunParams, type AgentRunner, type E2eDeps,
} from '../src/bench/e2e.js';
import type { DevicectlCommand } from '../src/bench/scenario.js';
import { saveManifest, type BenchScreen } from '../src/bench/screens.js';

const FIXTURE = path.resolve('test/fixtures/bench-replay/results-20261130-130500.json');
const UDID = '00008020-00012DD93CD9002E';

const solid = (r: number, g: number, b: number) => sharp({ create: { width: 828, height: 1792, channels: 3, background: { r, g, b } } }).png().toBuffer();

const screen = (id: string, overrides: Partial<BenchScreen> = {}): BenchScreen => ({
    id, app: 'tiktok', device: 'iphone-xr', screen: 'feed', image: `tiktok/${id}.png`, size: { width: 828, height: 1792 },
    controls: { like: { box: [363, 452, 40, 40], on: false } }, expect: {}, source: { fixture: 'test/fixtures/x.png' },
    verified: { by: 'user', at: '2026-11-30' }, ...overrides,
});

/** The three screens the fixture's results were recorded on, each its own colour. */
async function screensFolder(): Promise<{ dir: string; images: Record<string, Buffer> }> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'pf-e2e-screens-'));
    await mkdir(path.join(dir, 'tiktok'), { recursive: true });
    const images: Record<string, Buffer> = {
        'tiktok-feed-1': await solid(200, 40, 40),
        'tiktok-feed-1-liked': await solid(40, 200, 40),
        'tiktok-comment-sheet-1': await solid(40, 40, 200),
    };
    for (const [id, image] of Object.entries(images)) await writeFile(path.join(dir, 'tiktok', `${id}.png`), image);
    await saveManifest({
        version: 1,
        screens: [
            screen('tiktok-feed-1', { next: { like: 'tiktok-feed-1-liked' } }),
            screen('tiktok-feed-1-liked', { controls: { like: { box: [363, 452, 40, 40], on: true } }, next: { swipeUp: 'tiktok-comment-sheet-1' } }),
            screen('tiktok-comment-sheet-1', { screen: 'comment-sheet', controls: { textBox: { box: [20, 840, 280, 30] } } }),
        ],
    }, dir);
    return { dir, images };
}

/** A finger recording close to the fixture's touches. */
async function recordingsFolder(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'pf-e2e-recordings-'));
    const gestures = [];
    for (let i = 0; i < 6; i++) {
        gestures.push({ kind: 'tap', durationMs: 60 + i * 10, samples: [{ tMs: 0, x: 200, y: 400, radius: 38 + i * 2 }, { tMs: 60 + i * 10, x: 200, y: 400, radius: 0 }] });
        // Half the finger's swipes dead straight, so the fixture's straight farm swipe sits in the finger's middle half.
        const samples = Array.from({ length: 12 }, (_, k) => ({ tMs: k * 16.6 + (k % 2) * 0.7, x: 200 + (k * (11 - k)) * (Math.max(0, i - 2) * 0.05), y: 650 - k * 30, radius: 40 + k }));
        gestures.push({ kind: 'swipe_up', durationMs: 200 + i * 15, samples });
    }
    await writeFile(path.join(dir, 'trainer-test-20261126-000000.json'), JSON.stringify({ gestures, phoneUDID: UDID, screenWidth: 414, screenHeight: 896, startedAt: '2026-11-26T10:00:00Z', steps: [] }));
    return dir;
}

interface Fakes {
    logs: string[];
    commands: DevicectlCommand[];
    taps: Array<{ x: number; y: number }>;
    deps: E2eDeps;
}

/**
 * A fake phone: devicectl answers like the real one, and "pulling" the newest
 * results hands back the fixture, renamed to the scenario that was pushed. The
 * fake farm session captures through the wrapped context of a fake remote
 * control, taps the like button, swipes, and writes two video rows.
 */
function fakes(images: Record<string, Buffer>, { comment = 'So', clockStart = Date.parse('2026-11-30T13:05:00Z') } = {}): Fakes {
    const commands: DevicectlCommand[] = [];
    const taps: Array<{ x: number; y: number }> = [];
    const logs: string[] = [];
    let pushed = '';
    const devicectl = async (command: DevicectlCommand) => {
        commands.push(command);
        const args = command.args.join(' ');
        if (args.includes('info details')) {
            return { stdout: JSON.stringify({ result: { deviceProperties: { osVersionNumber: '18.1.1' }, hardwareProperties: { marketingName: 'iPhone XR', productType: 'iPhone11,8' } } }) };
        }
        if (args.includes('copy to')) {
            pushed = path.basename(command.args[command.args.indexOf('--source') + 1]!);
            return { stdout: '' };
        }
        if (args.includes('info files')) return { stdout: JSON.stringify({ result: { files: [{ relativePath: 'results-20261130-130500.json' }] } }) };
        if (args.includes('copy from')) {
            const destination = command.args[command.args.indexOf('--destination') + 1]!;
            const results = JSON.parse(await readFile(FIXTURE, 'utf8'));
            results.scenario.name = pushed;
            await writeFile(destination, JSON.stringify(results));
            return { stdout: '' };
        }
        return { stdout: '' };
    };
    let clock = clockStart;
    // The Mac clock the bench times touches with, lined up with the fixture's phone times
    // (startedAt 13:05:00Z, a tap at 4.2 s and a swipe at 5.8 s into the run).
    const fixtureStart = Date.parse('2026-11-30T13:05:00Z');
    let touchClock = fixtureStart + 1000;
    const runAgent: AgentRunner = async (params) => {
        // A fake remote control behind the farm's AppContext.
        const context = params.wrapContext({
            screenshot: async () => images['tiktok-feed-1']!,
            touch: {
                udid: params.udid,
                perform: async (actions: readonly PointerAction[]) => {
                    const first = firstPoint(actions);
                    if (first) taps.push(first);
                },
            },
        } as unknown as AppContext);
        assert.equal(params.bundleId, 'com.example.farmbench');
        assert.equal(params.decisions.kind, 'scripted');
        // The scripted plan is carried out as given; nothing in these screens follows.
        assert.equal(params.exactPlan, true);
        assert.equal(params.follows, 0);
        await context.screenshot();
        touchClock = fixtureStart + 4150;
        await context.touch.perform([{ type: 'pointerMove', duration: 0, x: 384, y: 471.5 }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }]);
        touchClock = fixtureStart + 5750;
        await context.touch.perform([{ type: 'pointerMove', duration: 0, x: 200, y: 650 }, { type: 'pointerDown', button: 0 }, { type: 'pointerMove', duration: 200, x: 210, y: 300 }, { type: 'pointerUp', button: 0 }]);
        await mkdir(params.logDirectory, { recursive: true });
        await writeFile(path.join(params.logDirectory, '0001.png'), images['tiktok-feed-1']!);
        await writeFile(path.join(params.logDirectory, '0002.png'), images['tiktok-feed-1-liked']!);
        const rows = [
            { video: 1, plan: { watch: 'short' }, decision: { by: 'model' }, frame: { file: '0001.png', grabMs: 120 }, liked: true },
            { video: 2, plan: { watch: 'full' }, decision: { by: 'model' }, frame: { file: '0002.png', grabMs: 140 }, commented: { text: comment, verified: true } },
        ];
        await writeFile(path.join(params.logDirectory, 'decisions.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
        return { logDirectory: params.logDirectory, summary: { reason: 'stopped', videos: 2 } };
    };
    const offline: OfflineReport = {
        startedAt: '2026-11-30T13:00:00.000Z', ms: 10, verifiedOnly: true, verifiedFailures: 0, summary: [],
        results: [{ id: 'tiktok-feed-1', app: 'tiktok', screen: 'feed', kind: 'video', image: 'tiktok/tiktok-feed-1.png', verified: true, checks: [], unchecked: [], pass: true, ms: 1 }],
    };
    const deps: E2eDeps = {
        devicectl,
        runAgent,
        sleep: async () => undefined,
        now: () => new Date((clock += 1)),
        gitSha: async () => 'abc123def4567890',
        wdaPatchHash: async () => 'feedfacecafe',
        runOffline: async () => offline,
        log: (line) => logs.push(line),
        env: {},
        clock: () => (touchClock += 50),
    };
    return { commands, taps, deps, logs };
}

test('bench:e2e pushes, launches, runs the farm session, pulls, scores and writes the report', async () => {
    const { dir, images } = await screensFolder();
    const outRoot = await mkdtemp(path.join(os.tmpdir(), 'pf-e2e-out-'));
    const baselineFile = path.join(outRoot, 'baseline.json');
    const { commands, taps, deps, logs } = fakes(images);
    const result = await runE2e({
        udid: UDID, app: 'tiktok', videos: 6, screensDir: dir, outRoot, baselineFile, recordingsDir: await recordingsFolder(), updateBaseline: true,
    }, deps);

    // The devicectl steps, in order.
    const steps = commands.map((command) => command.args.slice(1, 4).join(' '));
    assert.deepEqual(steps, ['device info details', 'device copy to', 'device process launch', 'device info files', 'device copy from']);
    const launch = commands[2]!.args;
    assert.ok(launch.includes('--terminate-existing'));
    assert.equal(launch[launch.indexOf('-replayDrawings') + 1], 'hidden');
    assert.deepEqual(taps, [{ x: 384, y: 471.5 }, { x: 200, y: 650 }]);

    assert.deepEqual(result.failures, []);
    assert.equal(result.pass, true);
    const { scorecard } = result;
    assert.equal(scorecard.taps.length, 1);
    assert.equal(scorecard.taps[0]!.hit, true);
    assert.equal(scorecard.swipes[0]!.paged, true);
    assert.deepEqual(scorecard.typing.map((entry) => [entry.intended, entry.typed, entry.exact]), [['So', 'So', true]]);
    assert.deepEqual(scorecard.decisions.map((entry) => entry.screenId), ['tiktok-feed-1', 'tiktok-feed-1-liked']);
    // WDA reads the accessibility tree: known, not a failure.
    assert.equal(scorecard.checks.find((check) => check.id === 'accessibility-reads')!.status, 'known');
    // The captures were the plain screen: the drawings didn't leak in.
    assert.equal(result.leak.verdict, 'hidden');
    assert.equal(scorecard.checks.find((check) => check.id === 'drawings-hidden')!.status, 'pass');
    assert.equal(scorecard.latencies.length, 2);
    // Both gestures were the farm's; the feed order starts on the video, the liked version and the sheet are only linked.
    assert.deepEqual(scorecard.touchMatch.farmGestures, [0, 1]);
    assert.deepEqual(scorecard.touchMatch.notFromFarm, []);
    assert.ok(logs.some((line) => line.startsWith('swipe order (feed order, seed 1') && line.includes('1. tiktok-feed-1 (feed)')), logs.join('\n'));
    // The plan: a like on the only video; the rest not possible with these screens, shown as info.
    assert.ok(logs.some((line) => line.startsWith('plan (scripted') && line.includes('Like: video 1 (tiktok-feed-1)')), logs.join('\n'));
    assert.deepEqual(scorecard.actions!.map((entry) => [entry.action, entry.planned, entry.done]), [
        ['like', true, true], ['save', false, false], ['follow-plus', false, false], ['follow-profile', false, false], ['comment', false, false],
    ]);
    assert.equal(scorecard.checks.find((check) => check.id === 'planned-actions')!.status, 'pass');
    const plan = JSON.parse(await readFile(path.join(result.runDir, 'plan.json'), 'utf8'));
    assert.equal(plan.actions[0].screenId, 'tiktok-feed-1');
    const timings = JSON.parse(await readFile(path.join(result.runDir, 'timings.json'), 'utf8'));
    assert.equal(timings.touches.length, 2);
    assert.equal(timings.touches[1].travelPt, 350.1);

    const html = await readFile(result.reportFile, 'utf8');
    assert.match(html, /Farm Bench end-to-end run/);
    assert.match(html, /PASS/);
    assert.match(html, /iPhone XR/);
    assert.match(html, /18\.1\.1/);
    assert.match(html, /abc123def456/);
    assert.match(html, /drawings hidden from captures: <b>yes<\/b>/);
    assert.match(html, /data:image\/jpeg;base64,/);
    assert.match(html, /Actions planned \/ done/);
    assert.match(html, /not possible: /);
    assert.ok(result.baselineUpdated);
    const baseline = JSON.parse(await readFile(baselineFile, 'utf8'));
    assert.equal(baseline.entries['tiktok/wda'].metrics.tapHitRate, 1);
    const saved = JSON.parse(await readFile(path.join(result.runDir, 'scorecard.json'), 'utf8'));
    assert.equal(saved.pass, true);
});

test('a worse run than the baseline fails with the regression named', async () => {
    const { dir, images } = await screensFolder();
    const outRoot = await mkdtemp(path.join(os.tmpdir(), 'pf-e2e-out-'));
    const baselineFile = path.join(outRoot, 'baseline.json');
    const recordingsDir = await recordingsFolder();
    await runE2e({ udid: UDID, app: 'tiktok', screensDir: dir, outRoot, baselineFile, recordingsDir, updateBaseline: true }, fakes(images).deps);
    // Now the farm meant to type something else than what reached the box.
    const second = await runE2e({ udid: UDID, app: 'tiktok', screensDir: dir, outRoot, baselineFile, recordingsDir, updateBaseline: true },
        fakes(images, { comment: 'so cool', clockStart: Date.parse('2026-11-30T14:00:00Z') }).deps);
    assert.equal(second.pass, false);
    assert.equal(second.baselineUpdated, false);
    assert.ok(second.failures.some((line) => line.startsWith('Typed text exact')));
    assert.ok(second.failures.some((line) => line.includes('Regression: Typed text exact: 1 → 0')));
    assert.ok(second.failures.some((line) => line.includes('typed-text: passed in the baseline, fails now')));
    assert.match(await readFile(second.reportFile, 'utf8'), /FAIL/);
});

test('results from another scenario are refused', async () => {
    const { dir, images } = await screensFolder();
    const outRoot = await mkdtemp(path.join(os.tmpdir(), 'pf-e2e-out-'));
    const { deps } = fakes(images);
    const devicectl = deps.devicectl;
    deps.devicectl = async (command) => {
        const answer = await devicectl(command);
        if (command.args.includes('from')) {
            const destination = command.args[command.args.indexOf('--destination') + 1]!;
            const results = JSON.parse(await readFile(destination, 'utf8'));
            results.scenario.name = 'some-older-scenario';
            await writeFile(destination, JSON.stringify(results));
        }
        return answer;
    };
    await assert.rejects(runE2e({ udid: UDID, app: 'tiktok', screensDir: dir, outRoot, baselineFile: path.join(outRoot, 'b.json') }, deps), /not e2e-/);
});

test('a farm session error is reported and fails the run, the results are still scored', async () => {
    const { dir, images } = await screensFolder();
    const outRoot = await mkdtemp(path.join(os.tmpdir(), 'pf-e2e-out-'));
    const { deps } = fakes(images);
    deps.runAgent = async () => {
        throw new Error('WDA is not running on 8310');
    };
    const result = await runE2e({ udid: UDID, app: 'tiktok', screensDir: dir, outRoot, baselineFile: path.join(outRoot, 'b.json'), recordingsDir: await recordingsFolder() }, deps);
    assert.equal(result.pass, false);
    assert.ok(result.failures[0]!.includes('WDA is not running on 8310'));
    assert.equal(result.scorecard.taps.length, 1);
});

test('--backend coredevice drives the farm session over CoreDevice; wda and ble leave the phone on its devices.json backend', async () => {
    assert.equal(sessionControlBackend('coredevice'), 'coredevice');
    assert.equal(sessionControlBackend('wda'), undefined);
    assert.equal(sessionControlBackend('ble'), undefined);

    const { dir, images } = await screensFolder();
    const recordingsDir = await recordingsFolder();
    const seen: Array<AgentRunParams['controlBackend']> = [];
    const patchHashes: string[] = [];
    for (const backend of ['wda', 'ble', 'coredevice'] as const) {
        const outRoot = await mkdtemp(path.join(os.tmpdir(), 'pf-e2e-out-'));
        const { deps } = fakes(images);
        const runAgent = deps.runAgent;
        deps.runAgent = async (params) => {
            seen.push(params.controlBackend);
            assert.equal('controlBackend' in params, backend === 'coredevice');
            return runAgent(params);
        };
        const result = await runE2e({ udid: UDID, app: 'tiktok', backend, screensDir: dir, outRoot, baselineFile: path.join(outRoot, 'b.json'), recordingsDir }, deps);
        const saved = JSON.parse(await readFile(path.join(result.runDir, 'scorecard.json'), 'utf8'));
        patchHashes.push(saved.tags.wdaPatchHash);
        assert.equal(saved.tags.backend, backend);
    }
    assert.deepEqual(seen, [undefined, undefined, 'coredevice']);
    assert.deepEqual(patchHashes, ['feedfacecafe', 'feedfacecafe', 'not used (coredevice)']);
});

test('a first coredevice run has no baseline yet: it is still scored and reported, with no regressions', async () => {
    const { dir, images } = await screensFolder();
    const outRoot = await mkdtemp(path.join(os.tmpdir(), 'pf-e2e-out-'));
    const baselineFile = path.join(outRoot, 'baseline.json');
    const recordingsDir = await recordingsFolder();
    // A WDA baseline exists, but it doesn't judge a CoreDevice run.
    await runE2e({ udid: UDID, app: 'tiktok', screensDir: dir, outRoot, baselineFile, recordingsDir, updateBaseline: true }, fakes(images).deps);
    const result = await runE2e({ udid: UDID, app: 'tiktok', backend: 'coredevice', screensDir: dir, outRoot, baselineFile, recordingsDir },
        fakes(images, { clockStart: Date.parse('2026-11-30T14:00:00Z') }).deps);
    assert.equal(result.comparison.missing, true);
    assert.deepEqual(result.comparison.regressions, []);
    assert.equal(result.baselineUpdated, false);
    assert.ok(result.scorecard.checks.length > 0);
    // No known fails of its own yet: the accessibility tree read WDA is excused for is a plain check here.
    assert.notEqual(result.scorecard.checks.find((check) => check.id === 'accessibility-reads')!.status, 'known');
    assert.match(await readFile(result.reportFile, 'utf8'), /No baseline for this app and backend yet/);
    const baseline = JSON.parse(await readFile(baselineFile, 'utf8'));
    assert.deepEqual(Object.keys(baseline.entries), ['tiktok/wda']);
});

test('--model-decisions needs an OpenRouter key', async () => {
    const { dir, images } = await screensFolder();
    const outRoot = await mkdtemp(path.join(os.tmpdir(), 'pf-e2e-out-'));
    await assert.rejects(runE2e({ udid: UDID, app: 'tiktok', screensDir: dir, outRoot, modelDecisions: true }, fakes(images).deps), /OPENROUTER_API_KEY/);
});

test('command line options and defaults', () => {
    const options = parseE2eArgs(['--udid', UDID]);
    assert.deepEqual(options, {
        udid: UDID, app: 'tiktok', allowUnverified: false, backend: 'wda', videos: 10, modelDecisions: false, updateBaseline: false,
        drawings: 'hidden', boxes: false,
    });
    const full = parseE2eArgs(['--udid', UDID, '--app', 'instagram', '--ids', 'a, b', '--backend', 'ble', '--videos', '3', '--model-decisions', '--drawings', 'visible']);
    assert.equal(full.app, 'instagram');
    assert.deepEqual(full.ids, ['a', 'b']);
    assert.equal(full.backend, 'ble');
    assert.equal(full.videos, 3);
    assert.equal(full.drawings, 'visible');
    assert.throws(() => parseE2eArgs([], {}), /--udid/);
    assert.equal(parseE2eArgs([], { IOS_UDID: 'x' }).udid, 'x');
    assert.equal(parseE2eArgs(['--udid', UDID, '--backend', 'coredevice']).backend, 'coredevice');
    assert.throws(() => parseE2eArgs(['--udid', UDID, '--backend', 'usb']), /--backend/);
    assert.throws(() => parseE2eArgs(['--udid', UDID, '--videos', '0']), /--videos/);
});

test('BenchRecorder times captures and touches and keeps where each touch went down', async () => {
    let now = 1000;
    const recorder = new BenchRecorder(() => (now += 10));
    const context = recorder.wrap({
        screenshot: async () => Buffer.from('frame'),
        touch: { udid: 'u', perform: async () => undefined },
    } as unknown as AppContext);
    assert.equal((await context.screenshot()).toString(), 'frame');
    await context.touch.perform([{ type: 'pointerMove', duration: 0, x: 10, y: 20 }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }]);
    assert.deepEqual(recorder.captureTimings, [{ startedAt: 1010, endedAt: 1020 }]);
    assert.deepEqual(recorder.touches, [{ startedAt: 1030, endedAt: 1040, first: { x: 10, y: 20 }, points: [{ x: 10, y: 20 }], travelPt: 0 }]);
    assert.equal(recorder.captures.length, 1);
});

test('BenchRecorder times the comment flow\'s typing as one tap on the text box', async () => {
    let now = 1000;
    const recorder = new BenchRecorder(() => (now += 10));
    const typed: string[] = [];
    const remote = {
        udid: 'u',
        async typeText(_udid: string, text: string) {
            typed.push(text);
            return { text, keystrokes: text.length, typos: 0, durationMs: 1, wpm: 40 };
        },
        name() {
            return this.udid;
        },
    };
    const context = recorder.wrap({ screenshot: async () => Buffer.from('x'), touch: { udid: 'u', perform: async () => undefined }, remoteControl: remote } as unknown as AppContext);
    const report = await context.remoteControl.typeText('u', 'trop bien', { field: { x: 160, y: 838 } });
    assert.equal(report.text, 'trop bien');
    assert.deepEqual(typed, ['trop bien']);
    assert.deepEqual(recorder.touches, [{ startedAt: 1010, endedAt: 1020, typing: true, first: { x: 160, y: 838 }, points: [{ x: 160, y: 838 }], travelPt: 0 }]);
    // Everything else on the remote control is the original, bound to it.
    assert.equal((context.remoteControl as unknown as typeof remote).name(), 'u');
});

test('phone details, patch hash and agent:bench summary lines', async () => {
    assert.deepEqual(deviceDetailsFromListing({ result: { hardwareProperties: { productType: 'iPhone11,8' }, deviceProperties: { osVersionNumber: '18.1' } } }),
        { phoneModel: 'iPhone11,8', iosVersion: '18.1' });
    assert.deepEqual(deviceDetailsFromListing({}), {});
    const patches = await mkdtemp(path.join(os.tmpdir(), 'pf-e2e-patches-'));
    assert.equal(await patchHash(patches), 'none');
    await writeFile(path.join(patches, 'a.patch'), 'one');
    const first = await patchHash(patches);
    await writeFile(path.join(patches, 'a.patch'), 'two');
    assert.notEqual(await patchHash(patches), first);
    assert.match(await patchHash(), /^[0-9a-f]{64}$/);
    assert.deepEqual(agentBenchLines('[bench] 12 tiktok videos\n[bench] model-a: same as recorded 9/12 · model calls 10\nnoise'),
        ['[bench] model-a: same as recorded 9/12 · model calls 10']);
});

test('the SE3 plays its own screens with the iphonese3 profile (picked from its product type or --device)', async () => {
    assert.equal(pickBenchDevice(undefined, 'iPhone14,6'), 'iphone-se3');
    assert.equal(pickBenchDevice(undefined, 'iPhone12,8'), 'iphone-se3');
    assert.equal(pickBenchDevice(undefined, 'iPhone11,8'), 'iphone-xr');
    assert.equal(pickBenchDevice(undefined, undefined), 'iphone-xr');
    assert.equal(pickBenchDevice('iphone-se3', 'iPhone11,8'), 'iphone-se3');
    assert.equal(parseE2eArgs(['--udid', 'u', '--device', 'iphone-se3']).device, 'iphone-se3');
    assert.equal(parseE2eArgs(['--udid', 'u']).device, undefined);
    assert.throws(() => parseE2eArgs(['--udid', 'u', '--device', 'pixel']), /--device must be one of iphone-xr, iphone-se3/);

    // A manifest with one XR and one SE3 screen; the phone says it is an SE3.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'pf-e2e-se3-'));
    await mkdir(path.join(dir, 'tiktok'), { recursive: true });
    await writeFile(path.join(dir, 'tiktok', 'xr.png'), await solid(10, 10, 10));
    await writeFile(path.join(dir, 'tiktok', 'se.png'), await sharp({ create: { width: 750, height: 1334, channels: 3, background: { r: 9, g: 9, b: 9 } } }).png().toBuffer());
    await saveManifest({ version: 1, screens: [
        screen('tiktok-xr', { image: 'tiktok/xr.png' }),
        screen('tiktok-se', { device: 'iphone-se3', image: 'tiktok/se.png', size: { width: 750, height: 1334 }, controls: { like: { box: [324, 295, 40, 40], on: false } } }),
    ] }, dir);
    let params: AgentRunParams | undefined;
    let pushedFolder = '';
    const deps: E2eDeps = {
        devicectl: async (command) => {
            const args = command.args.join(' ');
            if (args.includes('info details')) return { stdout: JSON.stringify({ result: { hardwareProperties: { marketingName: 'iPhone SE (3rd generation)', productType: 'iPhone14,6' } } }) };
            if (args.includes('copy to')) pushedFolder = command.args[command.args.indexOf('--source') + 1]!;
            if (args.includes('info files')) return { stdout: JSON.stringify({ result: { files: [] } }) };
            return { stdout: '' };
        },
        runAgent: async (run) => {
            params = run;
            return { logDirectory: run.logDirectory };
        },
        sleep: async () => undefined, now: () => new Date('2026-11-30T14:00:00Z'), gitSha: async () => 'x', wdaPatchHash: async () => 'x',
        runOffline: async () => { throw new Error('not reached'); }, log: () => undefined, env: {},
    };
    const outRoot = await mkdtemp(path.join(os.tmpdir(), 'pf-e2e-se3-out-'));
    await assert.rejects(runE2e({ udid: 'se3', app: 'tiktok', backend: 'coredevice', screensDir: dir, outRoot }, deps), /no results file/);
    assert.equal(params?.coordinateProfile, 'iphonese3');
    assert.equal(params?.controlBackend, 'coredevice');
    const scenario = JSON.parse(await readFile(path.join(pushedFolder, 'scenario.json'), 'utf8'));
    assert.deepEqual(scenario.device, { model: 'iphone-se3', width: 375, height: 667, scale: 2 });
    assert.deepEqual(scenario.order, ['tiktok-se']);
});
