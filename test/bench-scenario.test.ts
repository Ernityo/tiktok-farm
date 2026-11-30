import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import sharp from 'sharp';

import {
    buildScenario, formatCommand, launchReplayCommand, listDocumentsCommand, planScenario, pullNewestResults,
    pullResultsCommand, pushScenarioCommand, resultFilesFromListing, type DevicectlCommand, type Scenario,
} from '../src/bench/scenario.js';
import { saveManifest, type BenchManifest, type BenchScreen } from '../src/bench/screens.js';

const verified = { by: 'user', at: '2026-11-30' };

const entry = (id: string, overrides: Partial<BenchScreen> = {}): BenchScreen => ({
    id, app: 'tiktok', device: 'iphone-xr', screen: 'feed', image: `tiktok/${id}.png`,
    size: { width: 828, height: 1792 },
    controls: { like: { box: [363, 452, 40, 40], on: false } },
    expect: {},
    source: { fixture: 'test/fixtures/x.png' },
    verified,
    ...overrides,
});

const manifest = (...screens: BenchScreen[]): BenchManifest => ({ version: 1, screens });
const now = new Date('2026-11-30T12:00:00.000Z');

test('verified, phone-size screens only by default; links outside the scenario are dropped', () => {
    const plan = planScenario(manifest(
        entry('tiktok-a', { next: { like: 'tiktok-a-liked', swipeUp: 'tiktok-unverified' } }),
        entry('tiktok-a-liked', { controls: { like: { box: [363, 452, 40, 40], on: true } } }),
        entry('tiktok-unverified', { verified: undefined }),
        entry('tiktok-small', { offlineOnly: true, size: { width: 500, height: 1082 } }),
        entry('tiktok-computer-only', { offlineOnly: true }),
        entry('instagram-a', { app: 'instagram', image: 'instagram/instagram-a.png' }),
    ), { apps: ['tiktok'], now });
    const { scenario } = plan;
    assert.equal(scenario.name, 'tiktok-2026-11-30T12-00-00-000');
    assert.equal(scenario.createdAt, '2026-11-30T12:00:00.000Z');
    assert.deepEqual(scenario.order, ['tiktok-a', 'tiktok-a-liked']);
    assert.equal(scenario.start, 'tiktok-a');
    assert.equal(scenario.verifiedOnly, true);
    assert.deepEqual(scenario.device, { model: 'iphone-xr', width: 414, height: 896, scale: 2 });
    assert.deepEqual(scenario.screens[0], {
        id: 'tiktok-a', app: 'tiktok', screen: 'feed', image: 'images/tiktok-a.png',
        controls: { like: { box: [363, 452, 40, 40], on: false } },
        next: { like: 'tiktok-a-liked' }, tapPast: false,
    });
    assert.deepEqual(plan.images, [
        { from: 'tiktok/tiktok-a.png', to: 'images/tiktok-a.png' },
        { from: 'tiktok/tiktok-a-liked.png', to: 'images/tiktok-a-liked.png' },
    ]);
    assert.equal(plan.skipped.length, 4);
    assert.match(plan.skipped.join('\n'), /tiktok-unverified: not confirmed/);
    assert.match(plan.skipped.join('\n'), /tiktok-small: not the phone's own size/);
    assert.match(plan.skipped.join('\n'), /tiktok-computer-only: computer test only/);
    assert.match(plan.skipped.join('\n'), /next\.swipeUp → tiktok-unverified left out/);
});

test('ids keep their order, unverified screens can be allowed for a dry run, start and frames can be set', () => {
    const { scenario, images } = planScenario(manifest(
        entry('tiktok-a', { expect: { progress: 0.1 } }),
        entry('tiktok-a-later', { verified: undefined }),
        entry('tiktok-b', { verified: undefined, screen: 'ads-choice', expect: { decision: 'tap-past' }, controls: {} }),
        entry('tiktok-c', { screen: 'comment-sheet', controls: { textBox: { box: [20, 840, 280, 30] }, send: { box: [360, 840, 40, 30] } } }),
    ), {
        ids: ['tiktok-c', 'tiktok-b', 'tiktok-a'], allowUnverified: true, start: 'tiktok-b', name: 'dry-run',
        frames: { 'tiktok-a': { ids: ['tiktok-a-later'], intervalMs: 500 } }, now,
    });
    assert.equal(scenario.name, 'dry-run');
    assert.deepEqual(scenario.order, ['tiktok-c', 'tiktok-b', 'tiktok-a']);
    assert.equal(scenario.start, 'tiktok-b');
    assert.equal(scenario.verifiedOnly, false);
    const [comment, adsChoice, video] = scenario.screens;
    assert.deepEqual(comment!.textInput, { box: [20, 840, 280, 30] });
    assert.equal(adsChoice!.tapPast, true);
    assert.equal(adsChoice!.decision, 'tap-past');
    assert.deepEqual(video!.frames, { images: ['images/tiktok-a.png', 'images/tiktok-a-later.png'], intervalMs: 500, loop: false });
    assert.equal(images.length, 4);
});

test('bad options are refused with a reason', () => {
    const screens = manifest(entry('tiktok-a'), entry('tiktok-b', { verified: undefined }));
    assert.throws(() => planScenario(screens, { ids: ['tiktok-b'] }), /No screen can be replayed[\s\S]*tiktok-b: not confirmed/);
    assert.throws(() => planScenario(screens, { ids: ['nope'] }), /No screen nope/);
    assert.throws(() => planScenario(screens, { start: 'tiktok-b' }), /start screen tiktok-b is not in the scenario/);
    assert.throws(() => planScenario(screens, { frames: { 'tiktok-a': { ids: ['tiktok-b'] } } }), /Frame tiktok-b .* not confirmed/);
    assert.throws(() => planScenario(screens, { name: '../escape' }), /Scenario name/);
});

test('buildScenario writes scenario.json and copies the images', async () => {
    const screensDir = await mkdtemp(path.join(os.tmpdir(), 'pf-scenario-screens-'));
    await mkdir(path.join(screensDir, 'tiktok'), { recursive: true });
    const png = await sharp({ create: { width: 828, height: 1792, channels: 3, background: { r: 0, g: 0, b: 0 } } }).png().toBuffer();
    for (const id of ['tiktok-a', 'tiktok-b']) await writeFile(path.join(screensDir, 'tiktok', `${id}.png`), png);
    await saveManifest(manifest(entry('tiktok-a', { next: { swipeUp: 'tiktok-b' } }), entry('tiktok-b')), screensDir);
    const out = await mkdtemp(path.join(os.tmpdir(), 'pf-scenario-out-'));
    const result = await buildScenario({ name: 'sample', now }, out, screensDir);
    assert.equal(result.folder, path.join(out, 'sample'));
    const written = JSON.parse(await readFile(path.join(result.folder, 'scenario.json'), 'utf8')) as Scenario;
    assert.deepEqual(written, result.scenario);
    assert.deepEqual((await readdir(path.join(result.folder, 'images'))).sort(), ['tiktok-a.png', 'tiktok-b.png']);
});

test('devicectl commands: push the scenario folder, list Documents, pull a results file, launch replay', () => {
    const udid = '00008020-000000000000002E';
    const push = pushScenarioCommand(udid, '/tmp/scenarios/sample', 'com.example.farmbench');
    assert.deepEqual(push, {
        command: 'xcrun',
        args: ['devicectl', 'device', 'copy', 'to', '--device', udid, '--source', '/tmp/scenarios/sample',
            '--destination', 'Documents/scenarios/sample', '--domain-type', 'appDataContainer',
            '--domain-identifier', 'com.example.farmbench', '--remove-existing-content', 'true'],
    });
    assert.deepEqual(listDocumentsCommand(udid, 'com.me.farmbench').args, [
        'devicectl', 'device', 'info', 'files', '--device', udid, '--domain-type', 'appDataContainer',
        '--domain-identifier', 'com.me.farmbench', '--subdirectory', 'Documents', '--no-recurse', '--json-output', '-',
    ]);
    assert.deepEqual(pullResultsCommand(udid, 'results-20261130-130500.json', '/tmp/out/r.json', 'com.example.farmbench').args, [
        'devicectl', 'device', 'copy', 'from', '--device', udid, '--source', 'Documents/results-20261130-130500.json',
        '--destination', '/tmp/out/r.json', '--domain-type', 'appDataContainer', '--domain-identifier', 'com.example.farmbench',
    ]);
    assert.throws(() => pullResultsCommand(udid, '../secret.json', '/tmp/x'), /Not a results file/);
    assert.deepEqual(launchReplayCommand(udid, { drawings: 'hidden' }, 'com.example.farmbench').args, [
        'devicectl', 'device', 'process', 'launch', '--device', udid, '--terminate-existing', 'com.example.farmbench', '--',
        '-replayAutostart', 'YES', '-replayDrawings', 'hidden', '-replayBoxes', 'NO',
    ]);
    assert.equal(formatCommand({ command: 'xcrun', args: ['devicectl', '--source', '/a b/c'] }), "xcrun devicectl --source '/a b/c'");
});

test('results files are found in a devicectl listing and the newest one is pulled', async () => {
    const listing = { result: { files: [
        { name: 'results-20261130-120000.json', relativePath: 'results-20261130-120000.json' },
        { name: 'touchcheck-x.json' },
        { relativePath: 'Documents/results-20261130-130500.json' },
        { name: 'scenarios' },
    ] } };
    assert.deepEqual(resultFilesFromListing(listing), ['results-20261130-120000.json', 'results-20261130-130500.json']);

    const ran: DevicectlCommand[] = [];
    const out = await mkdtemp(path.join(os.tmpdir(), 'pf-scenario-pull-'));
    const file = await pullNewestResults('UDID', out, async (command) => {
        ran.push(command);
        return { stdout: command.args.includes('info') ? JSON.stringify(listing) : '' };
    }, 'com.example.farmbench');
    assert.equal(file, path.join(out, 'results-20261130-130500.json'));
    assert.equal(ran.length, 2);
    assert.deepEqual(ran[1]!.args.slice(0, 8), ['devicectl', 'device', 'copy', 'from', '--device', 'UDID', '--source', 'Documents/results-20261130-130500.json']);

    const none = await pullNewestResults('UDID', out, async () => ({ stdout: '{"result":{"files":[]}}' }));
    assert.equal(none, undefined);
});
