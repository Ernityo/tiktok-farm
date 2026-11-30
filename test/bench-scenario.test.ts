import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import sharp from 'sharp';

import {
    buildScenario, formatCommand, launchReplayCommand, listDocumentsCommand, planScenario, productTypeFromListing, pullNewestResults,
    pullResultsCommand, pushScenarioCommand, resolveScenarioDevice, resultFilesFromListing, inheritFeedSwipes,
    type DevicectlCommand, type Scenario, type ScenarioScreen,
} from '../src/bench/scenario.js';
import { feedOrder, feedRole, separateSameReel, type FeedScreen } from '../src/bench/feed-order.js';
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

// ---------------------------------------------------------------------------
// The feed order bench:e2e uses (src/bench/feed-order.ts)

/** Roughly the confirmed TikTok screens: 8 videos, 6 ads, LIVE ×2, follow card, shop, ads-choice, own profile, comment sheet. */
function tiktokLike(): BenchManifest {
    const ad = (id: string) => entry(id, { screen: 'ad', expect: { isAd: true, decision: 'skip-ad' } });
    return manifest(
        entry('tiktok-own-profile', { screen: 'own-profile', controls: {} }),
        entry('tiktok-ads-choice', { screen: 'ads-choice', expect: { decision: 'tap-past' }, controls: {} }),
        ...['a', 'b', 'c', 'd', 'e', 'f'].map((k) => ad(`tiktok-ad-${k}`)),
        ...[1, 2, 3, 4, 5, 6, 7].map((k) => entry(`tiktok-video-${k}`)),
        entry('tiktok-video-8', { controls: { like: { box: [363, 452, 40, 40], on: false }, comment: { box: [363, 520, 40, 40] } }, next: { comment: 'tiktok-comments' } }),
        entry('tiktok-comments', { screen: 'comment-sheet', controls: { textBox: { box: [20, 840, 280, 30] } } }),
        entry('tiktok-follow-card', { screen: 'follow-card', controls: {} }),
        entry('tiktok-live-1', { screen: 'live-preview', controls: {} }),
        entry('tiktok-live-2', { screen: 'live-preview', controls: {} }),
        entry('tiktok-shop', { screen: 'shop-promo', controls: {} }),
    );
}

const kindOf = (scenario: Scenario, id: string) => {
    const screen = scenario.screens.find((entry) => entry.id === id)!;
    return feedRole({ id, screen: screen.screen, ...(screen.decision ? { decision: screen.decision } : {}) });
};

test('feed order: starts on a video, spreads ads and the rest between videos, leaves profiles out', () => {
    const plan = planScenario(tiktokLike(), { apps: ['tiktok'], order: 'feed', seed: 1, now });
    const { scenario } = plan;
    const roles = scenario.order.map((id) => kindOf(scenario, id));
    assert.equal(roles[0], 'video');
    assert.equal(scenario.start, scenario.order[0]);
    // 8 videos, 11 others: only the 3 extra others can't have a video between them, and they come last.
    assert.equal(scenario.order.length, 19);
    const pairs = roles.flatMap((role, i) => (i > 0 && role !== 'video' && roles[i - 1] !== 'video' ? [i] : []));
    assert.equal(pairs.length, 3, roles.join(' '));
    assert.ok(pairs[0]! > 10, roles.join(' '));
    // The first 6 (--videos 6): at least 3 videos, an ad and one of LIVE / follow / shop / ads-choice.
    const first6 = roles.slice(0, 6);
    assert.ok(first6.filter((role) => role === 'video').length >= 3);
    assert.ok(first6.includes('ad'));
    assert.ok(first6.includes('break'));
    // The own profile is never swiped to and nothing links to it: left out. The comment sheet stays (a video links to it), off the swipe order.
    assert.ok(!scenario.screens.some((screen) => screen.id === 'tiktok-own-profile'));
    assert.match(plan.skipped.join('\n'), /tiktok-own-profile: own-profile screens are never swiped to/);
    assert.ok(scenario.screens.some((screen) => screen.id === 'tiktok-comments'));
    assert.ok(!scenario.order.includes('tiktok-comments'));
    // Seeded: the same every time; another seed, another mix.
    assert.deepEqual(planScenario(tiktokLike(), { apps: ['tiktok'], order: 'feed', seed: 1, now }).scenario.order, scenario.order);
    assert.notDeepEqual(planScenario(tiktokLike(), { apps: ['tiktok'], order: 'feed', seed: 2, now }).scenario.order, scenario.order);
    // Without the option the manifest order is unchanged.
    assert.equal(planScenario(tiktokLike(), { apps: ['tiktok'], now }).scenario.order[0], 'tiktok-own-profile');
});

test('feed order: liked versions stay off the order, few breaks are spread out, no videos still works', () => {
    const order = feedOrder([
        { id: 'v1', screen: 'feed', next: { like: 'v1-liked' } }, { id: 'v1-liked', screen: 'feed' },
        { id: 'v2', screen: 'feed' }, { id: 'v3', screen: 'feed' }, { id: 'v4', screen: 'feed' },
        { id: 'ad', screen: 'ad', isAd: true }, { id: 'live', screen: 'live-preview' },
    ], 7);
    assert.ok(!order.order.includes('v1-liked'));
    assert.deepEqual(order.linked, ['v1-liked']);
    assert.equal(order.order.length, 6);
    assert.equal(feedRole({ id: order.order[0]!, screen: 'feed' }), 'video');
    const isVideo = (id: string) => id.startsWith('v');
    for (let i = 0; i + 1 < order.order.length; i++) assert.ok(isVideo(order.order[i]!) || isVideo(order.order[i + 1]!), order.order.join(' '));
    assert.deepEqual(feedOrder([{ id: 'ad', screen: 'ad' }, { id: 'shop', screen: 'shop-promo' }]).order.length, 2);
    assert.equal(feedRole({ id: 'x', screen: 'feed', decision: 'skip-shop' }), 'break');
    assert.throws(() => planScenario(manifest(entry('tiktok-p', { screen: 'own-profile' })), { order: 'feed', now }), /No screen to swipe to/);
});

test('a scenario holds one phone\'s screens: the SE3 gets its own size, the XR stays the default', async () => {
    const se = (id: string, overrides: Partial<BenchScreen> = {}) => entry(id, {
        device: 'iphone-se3', size: { width: 750, height: 1334 }, controls: { like: { box: [324, 295, 40, 40], on: false } }, ...overrides,
    });
    const screens = manifest(entry('tiktok-xr'), se('tiktok-se-1', { verified: undefined }), se('tiktok-se-2', { verified: undefined, screen: 'ad', expect: { isAd: true, decision: 'skip-ad' } }), se('tiktok-se-3'));
    const xr = planScenario(screens, { now });
    assert.deepEqual(xr.scenario.order, ['tiktok-xr']);
    assert.ok(xr.skipped.includes('tiktok-se-3: made on iphone-se3, not iphone-xr'));

    const confirmed = planScenario(screens, { device: 'iphone-se3', now });
    assert.deepEqual(confirmed.scenario.order, ['tiktok-se-3']);
    assert.deepEqual(confirmed.scenario.device, { model: 'iphone-se3', width: 375, height: 667, scale: 2 });

    const dry = planScenario(screens, { device: 'iphone-se3', allowUnverified: true, order: 'feed', seed: 1, now });
    assert.equal(dry.scenario.verifiedOnly, false);
    assert.deepEqual([...dry.scenario.order].sort(), ['tiktok-se-1', 'tiktok-se-2', 'tiktok-se-3']);
    assert.ok(!dry.scenario.order.includes('tiktok-xr'));

    // --device, else the phone's product type, else the XR.
    const details = (productType: string) => async () => ({ stdout: JSON.stringify({ result: { hardwareProperties: { productType } } }) });
    assert.equal(productTypeFromListing({ result: { hardwareProperties: { productType: 'iPhone14,6' } } }), 'iPhone14,6');
    assert.equal(await resolveScenarioDevice(undefined, 'u', details('iPhone14,6')), 'iphone-se3');
    assert.equal(await resolveScenarioDevice(undefined, 'u', details('iPhone11,8')), 'iphone-xr');
    assert.equal(await resolveScenarioDevice(undefined, 'u', async () => { throw new Error('no phone'); }), 'iphone-xr');
    assert.equal(await resolveScenarioDevice(undefined, undefined), 'iphone-xr');
    assert.equal(await resolveScenarioDevice('iphone-se3', undefined), 'iphone-se3');
    await assert.rejects(resolveScenarioDevice('pixel', undefined), /--device must be one of/);
});

test('feed order: a profile or comment sheet linking back to its video keeps that video in the order', () => {
    const order = feedOrder([
        { id: 'v1', screen: 'feed', next: { comment: 'sheet', profile: 'profile' } }, { id: 'v2', screen: 'feed' },
        { id: 'sheet', screen: 'comment-sheet', next: { swipeDown: 'v1' } },
        { id: 'profile', screen: 'creator-profile', next: { follow: 'following', back: 'v1' } },
        { id: 'following', screen: 'creator-profile', next: { back: 'v1' } },
    ], 1);
    assert.deepEqual([...order.order].sort(), ['v1', 'v2']);
    assert.deepEqual([...order.linked].sort(), ['following', 'profile', 'sheet']);
});

test('feed order: two screens of the same Instagram Reel are never next to each other', () => {
    const reel = (id: string, reelId: string, screen = 'feed'): FeedScreen => ({ id, screen, reelId, ...(screen === 'ad' ? { isAd: true } : {}) });
    const screens = [
        reel('gino-17', 'Reel de gino'), reel('gino-25', 'Reel de gino'), reel('gino-liked', 'Reel de gino'),
        reel('laurence-busy', 'Reel de laurence'), reel('laurence-white', 'Reel de laurence'), reel('bright', 'Reel de virginie'),
        reel('ad-1', 'Reel de boba', 'ad'), reel('ad-2', 'Reel de evelyn', 'ad'),
    ];
    const byId = new Map(screens.map((screen) => [screen.id, screen]));
    for (let seed = 1; seed <= 40; seed++) {
        const { order } = feedOrder(screens, seed);
        assert.equal(order.length, screens.length);
        for (let i = 1; i < order.length; i++) {
            assert.notEqual(byId.get(order[i]!)!.reelId, byId.get(order[i - 1]!)!.reelId, `seed ${seed}: ${order.join(' ')}`);
        }
        assert.equal(feedRole(byId.get(order[0]!)!), 'video');
    }
    // A swap keeps each screen's role in its place; when nothing fits, the order stays as it was.
    const stuck = ['gino-17', 'gino-25'];
    separateSameReel(stuck, byId);
    assert.deepEqual(stuck, ['gino-17', 'gino-25']);
    // Screens without a reelId (TikTok, Facebook) keep the plain feed order.
    const plain = [{ id: 'a', screen: 'feed' }, { id: 'b', screen: 'feed' }, { id: 'c', screen: 'ad' }];
    const before = feedOrder(plain, 3).order;
    const after = [...before];
    separateSameReel(after, new Map(plain.map((screen) => [screen.id, screen])));
    assert.deepEqual(after, before);
});

test('a liked version reached from a video in the swipe order swipes on like that video', () => {
    const plan = planScenario(manifest(
        entry('instagram-a', { app: 'instagram', image: 'instagram/a.png', next: { like: 'instagram-a-liked', comment: 'instagram-sheet' } }),
        entry('instagram-a-liked', { app: 'instagram', image: 'instagram/a-liked.png', controls: { like: { box: [363, 452, 40, 40], on: true } } }),
        entry('instagram-b', { app: 'instagram', image: 'instagram/b.png' }),
        entry('instagram-c', { app: 'instagram', image: 'instagram/c.png' }),
        entry('instagram-sheet', { app: 'instagram', image: 'instagram/sheet.png', screen: 'comment-sheet', controls: { textBox: { box: [80, 830, 170, 14] } }, next: { swipeDown: 'instagram-a' } }),
    ), { apps: ['instagram'], order: 'feed', seed: 1, now });
    const { scenario } = plan;
    const at = scenario.order.indexOf('instagram-a');
    const liked = scenario.screens.find((screen) => screen.id === 'instagram-a-liked')!;
    assert.ok(!scenario.order.includes('instagram-a-liked'));
    assert.equal(liked.next.swipeUp, scenario.order[at + 1]);
    assert.equal(liked.next.swipeDown, scenario.order[at - 1]);
    assert.equal(liked.next.like, undefined);
    // The comment sheet keeps only its own way out.
    assert.deepEqual(scenario.screens.find((screen) => screen.id === 'instagram-sheet')!.next, { swipeDown: 'instagram-a' });
    assert.equal(plan.added.length, 1);
    assert.match(plan.added[0]!, /^instagram-a-liked: swipe/);

    // Its own links win; a state of a state inherits too.
    const screen = (id: string, next: Record<string, string> = {}, kind = 'feed'): ScenarioScreen => ({ id, app: 'tiktok', screen: kind, image: `images/${id}.png`, controls: {}, next, tapPast: false });
    const screens = [screen('v1', { like: 'v1-liked' }), screen('v1-liked', { save: 'v1-both', swipeUp: 'v1' }), screen('v1-both'), screen('v2')];
    assert.deepEqual(inheritFeedSwipes(screens, ['v1', 'v2']), [{ id: 'v1-both', next: { swipeUp: 'v1' } }]);
    assert.deepEqual(screens[1]!.next, { save: 'v1-both', swipeUp: 'v1' });
});
