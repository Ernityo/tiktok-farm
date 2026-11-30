// Smoke test of the end-to-end report page (src/bench/e2e-report.ts) on the
// replay results fixture: it renders, stays self-contained and escapes text.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { compareWithBaseline } from '../src/bench/baseline.js';
import { escapeHtml, renderE2eReport, swipeScatter, visitGestures, type ReportInput } from '../src/bench/e2e-report.js';
import { buildFingerReference } from '../src/bench/finger-reference.js';
import { parseReplayResults } from '../src/bench/replay-results.js';
import type { Scenario } from '../src/bench/scenario.js';
import { buildScorecard } from '../src/bench/scorecard.js';

const FIXTURE = path.resolve('test/fixtures/bench-replay/results-20261130-130500.json');

async function input(): Promise<ReportInput> {
    const results = parseReplayResults(JSON.parse(await readFile(FIXTURE, 'utf8')));
    const scenario: Scenario = {
        version: 1, name: 'tiktok-sample', createdAt: '2026-11-30T12:59:00.000Z', device: { model: 'iphone-xr', width: 414, height: 896, scale: 2 },
        start: 'tiktok-feed-1', order: ['tiktok-feed-1', 'tiktok-feed-1-liked', 'tiktok-comment-sheet-1'], verifiedOnly: true,
        screens: [
            { id: 'tiktok-feed-1', app: 'tiktok', screen: 'feed', image: 'images/tiktok-feed-1.png', controls: { like: { box: [363, 452, 40, 40], on: false } }, next: { like: 'tiktok-feed-1-liked' }, tapPast: false },
            { id: 'tiktok-feed-1-liked', app: 'tiktok', screen: 'feed', image: 'images/tiktok-feed-1-liked.png', controls: { like: { box: [363, 452, 40, 40], on: true } }, next: {}, tapPast: false },
            { id: 'tiktok-comment-sheet-1', app: 'tiktok', screen: 'comment-sheet', image: 'images/c.png', controls: { textBox: { box: [20, 840, 280, 30] } }, next: {}, tapPast: false, textInput: { box: [20, 840, 280, 30] } },
        ],
    };
    const scorecard = buildScorecard({
        backend: 'wda', results, rows: [{ video: 1, screenId: 'tiktok-feed-1', decision: 'watch', comment: '<script>alert(1)</script>' }],
        labels: new Map(), reference: buildFingerReference([]),
    });
    const pixel = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2w==';
    return {
        tags: {
            startedAt: '2026-11-30T13:05:00.000Z', run: '2026-11-30T13-05-00-000', sha: '0123456789abcdef', wdaPatchHash: 'feedface', udid: 'u',
            backend: 'wda', app: 'tiktok', decisions: 'scripted', videos: 6, phoneModel: 'iPhone XR', iosVersion: '18.1',
        },
        results, scenario, scorecard,
        images: new Map([['tiktok-feed-1', pixel], ['tiktok-feed-1-liked', pixel]]),
        comparison: compareWithBaseline(undefined, { metrics: scorecard.metrics, checks: {} }),
        failures: scorecard.checks.filter((check) => check.status === 'fail').map((check) => check.label),
        leak: { drawings: 'hidden', verdict: 'hidden', regionsChecked: 2, regionsLeaked: 0, regions: [], matchedCaptures: 2, captures: 3 },
        agentBench: { file: 'bench.txt', text: '[bench] m: same as recorded 3/4', lines: ['[bench] m: same as recorded 3/4'] },
        agent: { directory: '.bench-runs/x/agent', summary: { reason: 'stopped' } },
    };
}

test('the report renders every visited screen with taps, swipes and boxes, and stays offline', async () => {
    const data = await input();
    const html = renderE2eReport(data);
    assert.match(html, /^<!doctype html>/);
    assert.equal((html.match(/<figure class="screen">/g) ?? []).length, data.results.visits.length);
    assert.match(html, /class="hit"/);
    assert.match(html, /<polyline points=/);
    assert.match(html, /class="box"/);
    assert.match(html, /<use href="#img-tiktok-feed-1"\/>/);
    assert.match(html, /no image/); // the comment sheet had none
    assert.match(html, /drawings hidden from captures: <b>yes<\/b>/);
    assert.match(html, /iPhone XR/);
    assert.match(html, /No baseline for this app and backend yet/);
    assert.match(html, /same as recorded 3\/4/);
    // Nothing loaded from the network, and text is escaped.
    assert.doesNotMatch(html, /<script/);
    assert.doesNotMatch(html, /https?:\/\//);
    assert.match(html, /&#60;script&#62;alert\(1\)&#60;\/script&#62;/);
});

test('a failed run lists its problems and marks regressions', async () => {
    const data = await input();
    data.failures = ['Taps in their button: 0/1'];
    data.comparison = {
        missing: false, baseline: { savedAt: '2026-11-29', run: 'r0', sha: 'abc' },
        rows: [{ id: 'tapHitRate', label: 'Taps in their button', before: 1, now: 0, regression: true }],
        regressions: [{ kind: 'metric', id: 'tapHitRate', detail: 'Taps in their button: 1 → 0' }],
    };
    const html = renderE2eReport(data);
    assert.match(html, /FAIL · 1 problem/);
    assert.match(html, /1 regression/);
    assert.match(html, /<tr class="bad"><td>Taps in their button<\/td><td>1<\/td><td>0<\/td>/);
});

test('gestures belong to the visit they started in', async () => {
    const { results } = await input();
    assert.deepEqual(visitGestures(results, 0).map((gesture) => gesture.index), [0]);
    assert.deepEqual(visitGestures(results, 1).map((gesture) => gesture.index), [1]);
    assert.deepEqual(visitGestures(results, 2), []);
    assert.equal(escapeHtml('a<b>&"\''), 'a&#60;b&#62;&#38;&#34;&#39;');
});

test('the Swipes table shows each farm swipe\'s measured values next to the finger quartiles, with a speed/curvature chart', async () => {
    const data = await input();
    const html = renderE2eReport(data);
    assert.match(html, /<th>Speed \(pt\/ms\)<\/th><th>Peak \(pt\/ms\)<\/th><th>Curvature<\/th>/);
    assert.match(html, /Finger 25–75 %/);
    const chart = swipeScatter([{ speed: 0.6, curvature: 0.02 }, { curvature: 0 }], [{ speed: 1, curvature: 0.05 }, { speed: 1.2, curvature: 0.07 }],
        { speed: [0.8, 1.2], curvature: [0.036, 0.074] });
    assert.equal((chart.match(/class="farmdot"/g) ?? []).length, 1); // a swipe without a speed has no dot
    assert.equal((chart.match(/class="fingerdot"/g) ?? []).length, 2);
    assert.match(chart, /class="fingerbox"/);
    assert.equal(swipeScatter([], []), '');
});
