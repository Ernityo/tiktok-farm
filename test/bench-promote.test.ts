import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import sharp from 'sharp';

import { labelsFromRow, promote } from '../src/bench/promote.js';
import { loadManifest } from '../src/bench/screens.js';

const jpeg = (width = 828, height = 1792) => sharp({ create: { width, height, channels: 3, background: { r: 40, g: 40, b: 40 } } }).jpeg().toBuffer();

/** A small agent run folder like .agent-runs/<run>/ (docs/dataset.md), with two videos. */
async function syntheticRun(app: 'tiktok' | 'facebook'): Promise<string> {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pf-run-'));
    const run = path.join(root, `2026-11-29T12-56-02-908Z-${app}-someone`);
    await mkdir(run);
    await writeFile(path.join(run, 'session.json'), JSON.stringify({ app, account: '@someone' }));
    await writeFile(path.join(run, '0001.jpg'), await jpeg());
    await writeFile(path.join(run, '0001-screen-tiktok-ads-choice.png'), await sharp(await jpeg()).png().toBuffer());
    await writeFile(path.join(run, '0002.jpg'), await jpeg());
    const rows = [
        {
            schemaVersion: 2, video: 1, isAd: false, place: 'feed',
            frame: { file: '0001.jpg', format: 'jpeg', width: 828, height: 1792, bytes: 1, scale: 2, source: 'mjpeg', grabMs: 50, capturedAt: '2026-11-29T12:56:05.868Z' },
            templates: [
                { check: 'facebook.rail.comment', template: 'facebook/comment', x: 772, y: 1146, score: 0.7, threshold: 0.45, passed: true, search: [0, 0, 1, 1] },
                { check: 'facebook.rail.share', template: 'facebook/share', x: 772, y: 1289, score: 0.3, threshold: 0.45, passed: false, search: [0, 0, 1, 1] },
                { check: 'facebook.showOriginal', template: 'facebook/show-original', x: 131, y: 1594, score: 0.8, threshold: 0.5, passed: true, search: [0, 0, 1, 1] },
            ],
            checks: {
                ad: { isAd: false, adapter: false, strict: false }, shop: false, verification: null,
                handledScreens: [{ screen: 'tiktok-ads-choice', choice: 'Pubs génériques', file: '0001-screen-tiktok-ads-choice.png', target: { x: 208, y: 808, box: [323, 1604, 184, 24] }, taps: [{ x: 208, y: 804 }], ms: 2495 }],
            },
            decision: { by: 'model', early: true, modelPlan: { onNiche: 0.9, watch: 'full', likeAtMs: 3000, save: false } },
            actions: {
                watch: { plannedMs: 9000, actualMs: 9100, by: 'timer' },
                taps: [
                    { kind: 'like', atMs: 3010, target: { x: 383, y: 472, on: false }, point: { x: 384, y: 471 }, result: 'tapped' },
                    { kind: 'save', atMs: 5000, target: null, result: 'not-found' },
                ],
            },
            outcome: { likedAfterTap: true },
            arrival: { afterSwipe: false },
        },
        {
            schemaVersion: 2, video: 2, isAd: true,
            frame: { file: '0002.jpg', format: 'jpeg', width: 828, height: 1792, bytes: 1, scale: 2, source: 'mjpeg', grabMs: 50, capturedAt: '2026-11-29T12:56:20.000Z' },
            templates: [], checks: { ad: { isAd: true, adapter: false, strict: true }, shop: false, verification: null },
            decision: { by: 'rule', rule: 'ad' }, actions: { watch: { plannedMs: 800, actualMs: 820, by: 'timer' } }, outcome: {}, arrival: { afterSwipe: true, feedMoved: true },
        },
    ];
    await writeFile(path.join(run, 'decisions.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    return run;
}

test('a video with taps, rail matches and a tapped-past prompt becomes two linked, unverified entries', async () => {
    const run = await syntheticRun('tiktok');
    const directory = await mkdtemp(path.join(os.tmpdir(), 'pf-bench-'));
    const { added } = await promote(run, 1, { directory, repoRoot: path.dirname(path.dirname(run)) });
    assert.deepEqual(added.map((entry) => entry.id), ['tiktok-2026-11-29t12-56-02-v1', 'tiktok-2026-11-29t12-56-02-v1-ads-choice']);

    const manifest = await loadManifest(directory);
    const video = manifest.screens.find((entry) => entry.id === 'tiktok-2026-11-29t12-56-02-v1')!;
    assert.equal(video.app, 'tiktok');
    assert.equal(video.image, 'tiktok/2026-11-29t12-56-02-v1.jpg');
    assert.deepEqual(video.size, { width: 828, height: 1792 });
    assert.equal(video.offlineOnly, undefined);
    assert.equal(video.verified, undefined);
    assert.equal(video.screen, 'feed');
    // The like button found before the tap, with its state then; the save that wasn't found is left out.
    assert.deepEqual(video.controls.like, { box: [363, 452, 40, 40], on: false });
    assert.equal(video.controls.save, undefined);
    // Rail template matches that passed (pixels → points); the failed share and non-rail checks are left out.
    assert.deepEqual(video.controls.comment, { box: [366, 553, 40, 40] });
    assert.equal(video.controls.share, undefined);
    assert.deepEqual(video.expect, { isAd: false, shop: false });
    assert.deepEqual(video.source, { run: path.join(path.basename(path.dirname(run)), path.basename(run)), video: 1 });

    const prompt = manifest.screens.find((entry) => entry.id.endsWith('-ads-choice'))!;
    assert.equal(prompt.screen, 'ads-choice');
    assert.equal(prompt.image, 'tiktok/2026-11-29t12-56-02-v1-ads-choice.png');
    assert.deepEqual(prompt.controls, { genericAds: { box: [161.5, 802, 92, 12] } });
    assert.deepEqual(prompt.expect, { decision: 'tap-past' });
    assert.deepEqual(prompt.next, { genericAds: video.id });
    assert.equal((prompt.source as { file?: string }).file, '0001-screen-tiktok-ads-choice.png');
});

test('an ad skipped by rule is labelled as an ad to skip', async () => {
    const run = await syntheticRun('facebook');
    const directory = await mkdtemp(path.join(os.tmpdir(), 'pf-bench-'));
    const { added } = await promote(run, 2, { directory });
    assert.equal(added.length, 1);
    assert.equal(added[0]!.app, 'facebook');
    assert.equal(added[0]!.screen, 'ad');
    assert.deepEqual(added[0]!.expect, { isAd: true, shop: false, decision: 'skip-ad' });
});

test('promoting the same video twice, or one that is not in the run, is refused', async () => {
    const run = await syntheticRun('tiktok');
    const directory = await mkdtemp(path.join(os.tmpdir(), 'pf-bench-'));
    await promote(run, 2, { directory });
    await assert.rejects(promote(run, 2, { directory }), /already in the manifest/);
    await assert.rejects(promote(run, 9, { directory }), /Video 9 is not in/);
    assert.equal((await loadManifest(directory)).screens.length, 1);
});

test('rows name Instagram\'s heart and bubble as like and comment', () => {
    const labels = labelsFromRow({
        video: 3, frame: { file: '0003.jpg', width: 828, height: 1792, scale: 2 },
        templates: [
            { check: 'instagram.rail.heart', x: 768, y: 884, passed: true },
            { check: 'instagram.rail.bubble', x: 768, y: 990, passed: true },
        ],
        checks: { ad: { isAd: false }, shop: false, autoSkip: 'card', reelId: 'Reel de someone' },
    }, 'instagram');
    assert.deepEqual(Object.keys(labels.controls), ['like', 'comment']);
    assert.deepEqual(labels.expect, { isAd: false, shop: false, reelId: 'Reel de someone', decision: 'skip-card' });
});

test('TikTok\'s bookmark is the save button, and the pixel checks give the on/off states', () => {
    const labels = labelsFromRow({
        video: 4, frame: { file: '0004.jpg', width: 828, height: 1792, scale: 2 },
        templates: [
            { check: 'tiktok.rail.heart', x: 766, y: 944, passed: true },
            { check: 'tiktok.rail.bookmark', x: 766, y: 1206, passed: true },
        ],
        pixels: [{ check: 'tiktok.likedRed', result: true }, { check: 'tiktok.savedYellow', result: false }],
    }, 'tiktok');
    assert.deepEqual(labels.controls, { like: { box: [363, 452, 40, 40], on: true }, save: { box: [363, 583, 40, 40], on: false } });
});
