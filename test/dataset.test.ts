import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import sharp from 'sharp';

import { datasetRow, frameRecord, DATASET_SCHEMA_VERSION, type DecisionRecord } from '../src/agent/dataset.js';
import { FrameEvidence, withEvidence } from '../src/agent/evidence.js';
import { buildModelImages, modelImageParams, type ModelImageParams } from '../src/agent/model-images.js';
import { OpenRouterDecider, systemPrompt, userText } from '../src/agent/model.js';
import { loadRun, writeRunReport } from '../src/agent/report.js';
import { readReelScreenshot } from '../src/instagram/reels-screen.js';
import { readCaptionWords } from '../src/tiktok/ad-detection.js';

const fixture = (name: string) => readFile(new URL(`./fixtures/${name}`, import.meta.url));
const CROP = { left: 0, top: 0.6, width: 0.85, height: 0.32 };

async function size(image: Buffer) {
    const { width = 0, height = 0 } = await sharp(image).metadata();
    return { width, height };
}

test('the detectors record what they read off a frame, in frame pixels, only while evidence is collected', async () => {
    const frame = await fixture('instagram-reels/reel-progress-17.jpg');
    const evidence = new FrameEvidence();
    const screen = await withEvidence(evidence, () => readReelScreenshot(frame, 2));
    assert.equal(screen.kind, 'reel');

    const band = evidence.ocr.find((pass) => pass.pass === 'instagram-caption-band');
    assert.ok(band, 'the caption band OCR is kept');
    const { height } = await size(frame);
    assert.equal(band.region.y, Math.round(height * 0.78));
    assert.ok(band.words.length > 0);
    for (const word of band.words) {
        assert.ok(word.box[1] >= band.region.y, 'word boxes are in frame pixels, not band pixels');
        assert.equal(typeof word.confidence, 'number');
    }

    const comment = evidence.templates.find((match) => match.check === 'instagram.rail.comment');
    assert.ok(comment?.passed && comment.score >= comment.threshold && comment.search?.length === 4);
    assert.ok(evidence.templates.some((match) => match.check === 'instagram.rail.heart'));
    const bar = evidence.pixels.find((check) => check.check === 'instagram.progressBar');
    assert.ok(typeof bar?.result === 'number' && Math.abs(bar.result - 0.175) < 0.01);
    assert.ok(evidence.pixels.some((check) => check.check === 'instagram.reelsTab' && check.result === true));
    assert.ok(evidence.pixels.some((check) => check.check === 'instagram.screen' && check.result === 'reel'));

    // Outside a capture nothing is kept.
    const counts = [evidence.ocr.length, evidence.templates.length, evidence.pixels.length];
    await readReelScreenshot(frame, 2);
    assert.deepEqual([evidence.ocr.length, evidence.templates.length, evidence.pixels.length], counts);
});

test('the TikTok caption OCR is recorded with its region offset and threshold', async () => {
    const frame = await fixture('tiktok-ads/ad-booking.png');
    const evidence = new FrameEvidence();
    const words = await withEvidence(evidence, () => readCaptionWords(frame));
    const [pass] = evidence.ocr;
    assert.equal(pass?.pass, 'caption');
    assert.match(pass!.preprocess, /215/);
    const { height } = await size(frame);
    assert.equal(pass!.region.y, Math.round(height * 0.5));
    // What the check used is the recorded words above its minimum, shifted into the caption area.
    const kept = pass!.words.filter((word) => word.confidence >= pass!.minConfidence);
    assert.deepEqual(kept.map((word) => word.text), words.map((word) => word.text));
    assert.deepEqual(kept.map((word) => word.box[1] - pass!.region.y), words.map((word) => word.y));
});

test('the model images rebuild byte for byte from the full frame and the recorded parameters', async () => {
    const frame = await fixture('instagram-reels/reel-busy.jpg');
    const params = modelImageParams(await size(frame), CROP, { width: 384, quality: 60 });
    const sent = await buildModelImages(frame, params);

    // As written to and read back from decisions.jsonl.
    const recorded = JSON.parse(JSON.stringify(params)) as ModelImageParams;
    const rebuilt = await buildModelImages(frame, recorded);
    assert.ok(rebuilt.image.equals(sent.image));
    assert.ok(rebuilt.captionImage.equals(sent.captionImage));

    // The same pipeline the session ran before the frames were kept (resize + caption crop).
    const { width, height } = await size(frame);
    const before = {
        image: await sharp(frame).resize({ width: 384 }).jpeg({ quality: 60 }).toBuffer(),
        captionImage: await sharp(frame)
            .extract({ left: Math.round(width * CROP.left), top: Math.round(height * CROP.top), width: Math.round(width * CROP.width), height: Math.round(height * CROP.height) })
            .resize({ width: 640, withoutEnlargement: true })
            .jpeg({ quality: 70 })
            .toBuffer(),
    };
    assert.ok(before.image.equals(sent.image), 'screen image unchanged');
    assert.ok(before.captionImage.equals(sent.captionImage), 'caption image unchanged');
    assert.equal((await sharp(sent.image).metadata()).width, 384);
    assert.equal(recorded.encoder.sharp, sharp.versions.sharp);
});

function fakeRow(decision: DecisionRecord) {
    const evidence = new FrameEvidence();
    evidence.ocr.push({ pass: 'caption', region: { x: 0, y: 896, width: 662, height: 753 }, preprocess: 'white', minConfidence: 40, ms: 210, words: [{ text: 'Publicité', box: [20, 1500, 120, 30], confidence: 91 }] });
    evidence.templates.push({ check: 'facebook.rail.comment', template: 'facebook/comment', x: 766, y: 1210, score: 0.71, threshold: 0.45, passed: true });
    evidence.pixels.push({ check: 'facebook.likedDisc', value: null, threshold: 0.4, result: false });
    const frame = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
    return datasetRow(
        { video: 3, caption: 'a caption', plan: { onNiche: 0.8, watch: 'full', likeAtMs: 4000, save: false }, model: 'm', modelMs: 900, spans: { end: 9000 } },
        {
            frame: frameRecord(frame, '0003', { width: 828, height: 1792, scale: 2, grabMs: 55, capturedAt: Date.UTC(2026, 10, 29) }),
            modelInput: modelImageParams({ width: 828, height: 1792 }, CROP, { width: 384, quality: 60 }),
            evidence,
            checks: { ad: { isAd: false, adapter: false, strict: false }, shop: false, verification: null },
            decision,
            actions: { watch: { plannedMs: 12000, actualMs: 12400, by: 'progress' }, progress: [[2100, 0.12]], taps: [{ kind: 'like', atMs: 5200, target: { x: 383, y: 605, on: false }, point: { x: 384, y: 606 }, result: 'tapped' }] },
            outcome: { likedAfterTap: true },
            arrival: { afterSwipe: true, feedMoved: true },
        },
    );
}

test('a row built from a fake observation carries every section', () => {
    const row = fakeRow({ by: 'model', early: true, modelPlan: { onNiche: 0.8, watch: 'full', likeAtMs: 4000, save: false }, response: '{"watch":"full"}' });
    assert.equal(Object.keys(row)[0], 'schemaVersion');
    assert.equal(row.schemaVersion, DATASET_SCHEMA_VERSION);
    for (const key of ['frame', 'modelInput', 'ocr', 'templates', 'pixels', 'checks', 'decision', 'actions', 'outcome', 'arrival', 'caption', 'plan', 'spans']) {
        assert.ok(key in row, `row has ${key}`);
    }
    assert.deepEqual(row.frame, {
        file: '0003.jpg', format: 'jpeg', width: 828, height: 1792, bytes: 6, scale: 2, source: 'mjpeg', grabMs: 55, capturedAt: '2026-11-29T00:00:00.000Z',
    });
    assert.deepEqual((row.modelInput as ModelImageParams).caption.crop, { x: 0, y: 1075, width: 704, height: 573 });
    const png = frameRecord(Buffer.from([0x89, 0x50, 0x4e, 0x47]), '0004', { width: 1, height: 1, scale: 2, grabMs: 400, capturedAt: 0 });
    assert.equal(png.file, '0004.png');
    assert.equal(png.source, 'screenshot');
});

test('the decider records its exact request with images by reference, and the raw reply', async () => {
    const realFetch = globalThis.fetch;
    let sent: Record<string, unknown> | undefined;
    globalThis.fetch = (async (_url: string, init: { body: string }) => {
        sent = JSON.parse(init.body) as Record<string, unknown>;
        return new Response(JSON.stringify({ provider: 'P', choices: [{ message: { content: '{"on_niche":0.9,"watch":"full","like":false}' } }] }));
    }) as typeof fetch;
    try {
        const system = systemPrompt({ description: 'cooking', keywords: [], avoid: [] }, 'casual', 'French', 'facebook', { noOcrText: true });
        const input = { video: 2, image: Buffer.from('screen'), captionImage: Buffer.from('caption'), isAd: false, engagement: { likes: 0, likesAllowed: 1, saves: 0, savesAllowed: 0 } };
        const decision = await new OpenRouterDecider('key', 'm', system).decide(input);
        assert.equal(decision.raw, '{"on_niche":0.9,"watch":"full","like":false}');
        const recorded = decision.request!.body as { messages: Array<{ role: string; content: unknown }> };
        assert.equal(recorded.messages[0]!.content, system);
        assert.deepEqual(recorded.messages[1]!.content, [
            { type: 'image_url', image: 'screen' }, { type: 'image_url', image: 'caption' }, { type: 'text', text: userText(input) },
        ]);
        // Everything but the images is what went over the wire.
        const wire = sent as { messages: Array<{ content: unknown }> };
        const parts = wire.messages[1]!.content as Array<Record<string, unknown>>;
        assert.match(JSON.stringify(parts[0]), /data:image\/jpeg;base64,/);
        assert.deepEqual({ ...wire, messages: undefined }, { ...decision.request!.body, messages: undefined });
    } finally {
        globalThis.fetch = realFetch;
    }
});

test('the report shows each video from its full frame, with the caption crop cut out of it', async () => {
    const runs = await mkdtemp(path.join(os.tmpdir(), 'agent-runs-'));
    const run = path.join(runs, '2026-11-29T05-00-00-000Z-facebook-someone');
    try {
        await mkdir(run);
        await writeFile(path.join(run, 'session.json'), JSON.stringify({ app: 'facebook', startedAt: '2026-11-29T05:00:00.000Z' }));
        const good = fakeRow({ by: 'rule', rule: 'ad' });
        const sneaky = { ...fakeRow({ by: 'rule', rule: 'ad' }), video: 4, frame: { file: '../../etc/passwd', width: 1, height: 1 } };
        await writeFile(path.join(run, 'decisions.jsonl'), `${JSON.stringify(good)}\n${JSON.stringify(sneaky)}\n`);
        const loaded = await loadRun(run);
        assert.deepEqual(loaded?.videos[0]?.frame, { file: '0003.jpg', width: 828, height: 1792 });
        assert.deepEqual(loaded?.videos[0]?.captionRect, { x: 0, y: 1075, width: 704, height: 573 });
        assert.equal(loaded?.videos[0]?.decidedBy, 'rule');
        assert.equal(loaded?.videos[1]?.frame, undefined, 'only plain file names next to the report');
        const page = await readFile((await writeRunReport(run))!, 'utf8');
        assert.match(page, /"file":"0003.jpg"/);
        assert.match(page, /function frameCell/);
    } finally {
        await rm(runs, { recursive: true, force: true });
    }
});
