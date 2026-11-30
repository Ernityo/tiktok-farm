// The offline bench (docs/bench-screens.md): every verified screen in
// test/bench-screens/manifest.json is run through the farm's detectors and
// compared with its labels (src/bench/compare.ts). Adding a test = confirming
// a screen on the dashboard's Screens page. `npm run bench:offline` runs the
// same comparison over the unverified screens too.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
    CENTRE_TOLERANCE_PT, compareLabels, failureLines, formatReport, PROGRESS_TOLERANCE, runOffline, summarize, type EntryResult,
} from '../src/bench/compare.js';
import { loadManifest, type BenchScreen } from '../src/bench/screens.js';

const verified = (await loadManifest()).screens.filter((entry) => entry.verified);

test('verified bench screens', { skip: verified.length === 0 && 'no verified screens yet' }, async (t) => {
    // The detectors take ~1–2 s of CPU a screen (OCR): run a few at once, then one subtest each.
    const { results } = await runOffline(verified, { concurrency: 4 });
    for (const result of results) {
        await t.test(result.id, () => {
            assert.ok(result.pass, `\n${failureLines(result).join('\n')}`);
        });
    }
});

// The comparison itself, on made-up labels and detector answers.

const tiktokFeed: Pick<BenchScreen, 'app' | 'controls' | 'expect'> = {
    app: 'tiktok',
    controls: {
        like: { box: [363, 452, 40, 40], on: false },
        save: { box: [363, 583, 40, 40], on: true },
        share: { box: [363, 650, 40, 40] },
    },
    expect: { isAd: false, progress: 0.4 },
};

test('detector answers that match the labels pass, within the tolerances', () => {
    const { checks, unchecked } = compareLabels(tiktokFeed, 'video', {
        controls: {
            like: { box: [363 + CENTRE_TOLERANCE_PT - 1, 452, 40, 40], on: false },
            save: { box: [360, 585, 46, 36], on: true },
        },
        expect: { isAd: false, progress: 0.4 + PROGRESS_TOLERANCE / 2, noControls: false },
    });
    assert.deepEqual(checks.filter((check) => !check.pass), []);
    // No detector reads TikTok's share button: it is only there for replay mode.
    assert.deepEqual(unchecked, ['share']);
    assert.deepEqual(checks.map((check) => check.field).sort(), [
        'controls.like.centre', 'controls.like.on', 'controls.save.centre', 'controls.save.on', 'expect.decision', 'expect.isAd', 'expect.progress',
    ]);
});

test('each difference fails with the field, the detector, and what was expected and found', () => {
    const { checks } = compareLabels({ ...tiktokFeed, expect: { isAd: false, progress: 0.4, decision: 'skip-shop' } }, 'video', {
        controls: {
            like: { box: [363, 452 + 30, 40, 40], on: true },
            follow: { box: [370, 400, 24, 24] },
        },
        expect: { isAd: true, progress: 0.5 },
    });
    const failed = checks.filter((check) => !check.pass);
    const lines = failed.map((check) => `${check.field} ${check.detector} ${JSON.stringify(check.expected)} ${JSON.stringify(check.got)}`);
    assert.deepEqual(lines.sort(), [
        'controls.follow.centre follow-button undefined {"x":382,"y":412}',
        'controls.like.centre engagement-controls {"x":383,"y":472} {"x":383,"y":502}',
        'controls.like.on engagement-controls false true',
        'controls.save.centre engagement-controls {"x":383,"y":603} undefined',
        'expect.decision session rules "skip-shop" "model decides"',
        'expect.isAd ad-detection false true',
        'expect.progress video-progress 0.4 0.5',
    ]);
    const result: EntryResult = {
        id: 'tiktok-feed-x', app: 'tiktok', screen: 'feed', kind: 'video', image: 'tiktok/x.png', verified: true,
        checks, unchecked: [], pass: false, ms: 1,
    };
    assert.ok(failureLines(result).includes('tiktok-feed-x: expect.isAd [ad-detection]: expected false, got true'));
    assert.ok(failureLines(result).some((line) => line.startsWith('tiktok-feed-x: controls.like.centre [engagement-controls]: expected (383.0, 472.0), got (383.0, 502.0) (30.0 pt from the box centre, outside the box')));
});

test('a tap point inside a wide box passes even far from its centre (the creator name is tapped near its start)', () => {
    const { checks } = compareLabels({ app: 'tiktok', controls: { profile: { box: [11.5, 624, 135, 25] } }, expect: {} }, 'video', {
        controls: { profile: { box: [40, 625, 20, 20] } },
        expect: {},
    });
    const profile = checks.find((check) => check.field === 'controls.profile.centre');
    assert.ok(profile?.pass, profile?.detail ?? 'no profile check');
});

test('no decision in the labels means the model decides; "watch" means the same', () => {
    const entry = (decision?: 'watch' | 'skip-card') => ({ app: 'instagram' as const, controls: {}, expect: decision ? { decision } : {} });
    const decisionPasses = (labels: ReturnType<typeof entry>, got?: 'skip-card') =>
        compareLabels(labels, 'video', { controls: {}, expect: got ? { decision: got } : {} }).checks.find((check) => check.field === 'expect.decision')!.pass;
    assert.equal(decisionPasses(entry()), true);
    assert.equal(decisionPasses(entry('watch')), true);
    assert.equal(decisionPasses(entry(), 'skip-card'), false);
    assert.equal(decisionPasses(entry('skip-card'), 'skip-card'), true);
    assert.equal(decisionPasses(entry('skip-card')), false);
});

test('the summary counts pass and fail per app and field, and the report lists the verified failures', () => {
    const result = (id: string, verified: boolean, pass: boolean): EntryResult => ({
        id, app: 'facebook', screen: 'feed', kind: 'video', image: `facebook/${id}.jpg`, verified, unchecked: [], pass, ms: 1,
        checks: [{ field: 'expect.translated', detector: 'reels-controls', expected: false, got: !pass, pass }],
    });
    const results = [result('a', true, true), result('b', true, false), result('c', false, false)];
    const summary = summarize(results);
    assert.deepEqual(summary, [{ app: 'facebook', screens: 3, passed: 1, fields: [{ field: 'expect.translated', pass: 1, fail: 2 }] }]);
    const text = formatReport({ startedAt: '', ms: 10, verifiedOnly: false, results, summary, verifiedFailures: 1 });
    assert.match(text, /\[verified\] b: expect\.translated \[reels-controls\]: expected false, got true/);
    assert.match(text, /^ {2}c: expect\.translated/m);
    assert.match(text, /1 verified screen\(s\) fail\./);
});
