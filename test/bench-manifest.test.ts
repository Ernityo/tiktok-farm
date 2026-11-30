import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import sharp from 'sharp';

import { seedFiles, seedName } from '../src/bench/seed.js';
import {
    boxAround, boxFromPixels, canReplay, entryScale, loadManifest, ManifestError, parseManifest, saveManifest, validateManifest,
    type BenchManifest, type BenchScreen,
} from '../src/bench/screens.js';

const png = (width: number, height: number) => sharp({ create: { width, height, channels: 3, background: { r: 10, g: 20, b: 30 } } }).png().toBuffer();

async function folderWith(images: Record<string, [number, number]>): Promise<string> {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'pf-bench-'));
    for (const [image, [width, height]] of Object.entries(images)) {
        await mkdir(path.dirname(path.join(directory, image)), { recursive: true });
        await writeFile(path.join(directory, image), await png(width, height));
    }
    return directory;
}

const entry = (overrides: Partial<BenchScreen> = {}): BenchScreen => ({
    id: 'tiktok-feed-1', app: 'tiktok', device: 'iphone-xr', screen: 'feed', image: 'tiktok/feed-1.png',
    size: { width: 828, height: 1792 },
    controls: { like: { box: [363, 452, 40, 40], on: false } },
    expect: { isAd: false },
    source: { fixture: 'test/fixtures/tiktok-feed/feed-normal-1.png' },
    ...overrides,
});

const manifest = (...screens: BenchScreen[]): BenchManifest => ({ version: 1, screens });

test('a good manifest saves sorted by id and loads back the same', async () => {
    const directory = await folderWith({ 'tiktok/feed-1.png': [828, 1792], 'tiktok/feed-2.png': [828, 1792] });
    const second = entry({ id: 'tiktok-feed-2', image: 'tiktok/feed-2.png', next: { swipeDown: 'tiktok-feed-1' } });
    const first = entry({ next: { like: 'tiktok-feed-2', swipeUp: 'tiktok-feed-2' } });
    await saveManifest(manifest(second, first), directory);
    const loaded = await loadManifest(directory);
    assert.deepEqual(loaded.screens.map((screen) => screen.id), ['tiktok-feed-1', 'tiktok-feed-2']);
    assert.deepEqual(loaded.screens[0], first);
    assert.match(await readFile(path.join(directory, 'manifest.json'), 'utf8'), /\n {2}"version": 1,/);
});

test('a missing manifest is an empty one', async () => {
    const directory = await folderWith({});
    assert.deepEqual(await loadManifest(directory), { version: 1, screens: [] });
});

test('every problem is listed: twice the same id, missing image, wrong size, box off screen, broken next link', async () => {
    const directory = await folderWith({ 'tiktok/feed-1.png': [828, 1792], 'tiktok/small.png': [500, 1082] });
    const problems = await validateManifest(manifest(
        entry(),
        entry({ next: { like: 'nowhere', wave: 'tiktok-feed-1' } }),
        entry({ id: 'tiktok-missing', image: 'tiktok/missing.png' }),
        entry({ id: 'tiktok-wrong-size', image: 'tiktok/small.png' }),
        entry({ id: 'tiktok-off-screen', controls: { like: { box: [400, 10, 40, 40] } } }),
        entry({ id: 'tiktok-elsewhere', image: '../outside.png' }),
    ), directory);
    const expected = [
        /tiktok-feed-1: the id is used by more than one screen/,
        /next\.like goes to nowhere, which is not in the manifest/,
        /next\.wave is neither a control of this screen nor a gesture/,
        /tiktok-missing: the image tiktok\/missing\.png is missing/,
        /tiktok-wrong-size: the image is 500×1082 pixels, the manifest says 828×1792/,
        /tiktok-off-screen: the like box \[400, 10, 40, 40\] is not inside the 414×896 point screen/,
        /tiktok-elsewhere: the image must be in the tiktok\/ folder/,
        /tiktok-elsewhere: the image path \.\.\/outside\.png leaves the bench screens folder/,
    ];
    for (const pattern of expected) assert.ok(problems.some((problem) => pattern.test(problem)), `${pattern} in\n${problems.join('\n')}`);
    assert.equal(problems.length, expected.length, problems.join('\n'));
});

test('an image that is not 828×1792 must be marked offlineOnly; a phone-size one may be (computer test only)', async () => {
    const directory = await folderWith({ 'tiktok/feed-1.png': [828, 1792], 'tiktok/look.jpg': [500, 1082] });
    const small = entry({ id: 'tiktok-look', image: 'tiktok/look.jpg', size: { width: 500, height: 1082 } });
    assert.match((await validateManifest(manifest(small), directory)).join('\n'), /not 828×1792, so offlineOnly must be set/);
    assert.deepEqual(await validateManifest(manifest({ ...small, offlineOnly: true }), directory), []);
    // Ticked by hand on a phone-size image: allowed.
    assert.deepEqual(await validateManifest(manifest(entry({ offlineOnly: true })), directory), []);
    assert.deepEqual(await validateManifest(manifest(entry()), directory), []);
    assert.equal(entryScale(small), 500 / 414);
    assert.equal(entryScale(entry()), 2);
});

test('replay mode only uses confirmed, phone-size screens', () => {
    assert.equal(canReplay(entry()), false);
    assert.equal(canReplay(entry({ verified: { by: 'user', at: '2026-11-30' } })), true);
    assert.equal(canReplay(entry({ verified: { by: 'user', at: '2026-11-30' }, offlineOnly: true })), false);
});

test('the shape is checked with readable messages', () => {
    assert.throws(() => parseManifest({ version: 1, screens: [{ ...entry(), app: 'snapchat', id: 'Bad Id', controls: { like: { box: [1, 2, 0, 4] } }, extra: 1 }] }),
        (error: unknown) => {
            assert.ok(error instanceof ManifestError);
            const text = error.problems.join('\n');
            assert.match(text, /screens\.0\.id: lowercase letters, digits and dashes only/);
            assert.match(text, /screens\.0\.app/);
            assert.match(text, /screens\.0\.controls\.like\.box\.2/);
            assert.match(text, /extra/);
            return true;
        });
    assert.throws(() => parseManifest({ version: 1, screens: [entry({ expect: { decision: 'dance' as 'watch' } })] }), ManifestError);
});

test('saving a manifest with a problem writes nothing', async () => {
    const directory = await folderWith({ 'tiktok/feed-1.png': [828, 1792] });
    await saveManifest(manifest(entry()), directory);
    await assert.rejects(saveManifest(manifest(entry({ next: { like: 'gone' } })), directory), ManifestError);
    assert.equal((await loadManifest(directory)).screens[0]!.next, undefined);
});

test('boxes are kept inside the screen and rounded to half points', () => {
    assert.deepEqual(boxAround({ x: 383, y: 472 }, 40, 40), [363, 452, 40, 40]);
    assert.deepEqual(boxAround({ x: 410, y: 2 }, 40, 40), [374, 0, 40, 40]);
    assert.deepEqual(boxFromPixels([323, 1604, 184, 24], 2), [161.5, 802, 92, 12]);
});

test('fixture names become ids and image paths, with the app taken from shared folders\' file names', () => {
    assert.deepEqual(seedName('tiktok-feed', 'feed-normal-1.png'), { app: 'tiktok', id: 'tiktok-feed-normal-1', image: 'tiktok/feed-normal-1.png', kind: 'video' });
    assert.deepEqual(seedName('tiktok-ads', 'follow-back-card.png'), { app: 'tiktok', id: 'tiktok-ads-follow-back-card', image: 'tiktok/ads-follow-back-card.png', kind: 'video', screen: 'follow-card' });
    assert.deepEqual(seedName('keyboard', 'facebook-comment-lower.jpg'), { app: 'facebook', id: 'facebook-keyboard-comment-lower', image: 'facebook/keyboard-comment-lower.jpg', kind: 'keyboard' });
    assert.equal(seedName('tiktok-progress', 'bar-search.png'), undefined);
});

test('the committed test/bench-screens manifest is valid', async () => {
    const loaded = await loadManifest(path.resolve('test/bench-screens'));
    assert.ok(loaded.screens.length > 0);
});

test('seedFiles copies a screenshot in as an unverified screen, with the file as its source', async () => {
    const root = await folderWith({ 'shots/original.png': [828, 1792] });
    const directory = path.join(root, 'bench');
    const result = await seedFiles([{ id: 'tiktok-full-ad-x', file: 'shots/original.png', screen: 'ad', note: 'Full version of tiktok-ads-ad-x.' }], { directory, root });
    assert.deepEqual(result.added, ['tiktok-full-ad-x']);
    const [screen] = (await loadManifest(directory)).screens;
    assert.equal(screen!.image, 'tiktok/full-ad-x.png');
    assert.equal(screen!.screen, 'ad');
    assert.deepEqual(screen!.source, { file: 'shots/original.png' });
    assert.equal(screen!.note, 'Full version of tiktok-ads-ad-x.');
    assert.equal(screen!.verified, undefined);
    assert.equal(screen!.offlineOnly, undefined);
    // The original stays where it was.
    assert.ok(await readFile(path.join(root, 'shots/original.png')));
    // Seeding it again keeps the screen as it is.
    assert.deepEqual((await seedFiles([{ id: 'tiktok-full-ad-x', file: 'shots/original.png' }], { directory, root })).kept, ['tiktok-full-ad-x']);
    await assert.rejects(seedFiles([{ id: 'full-ad-x', file: 'shots/original.png' }], { directory, root }), /must start with the app/);
});
