import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { loadRun, runStatsLine, writeRunReport } from '../src/agent/report.js';

const spans = {
    screenshot: [0, 300], images: [300, 340], ocr: [300, 700], inspect: [300, 650], observed: 710,
    model: [340, 1050], decided: 1060, watched: 1500, swipe: [1500, 1700], end: 1700,
};

async function runFolder(): Promise<{ runs: string; run: string }> {
    const runs = await mkdtemp(path.join(os.tmpdir(), 'agent-runs-'));
    const run = path.join(runs, '2026-11-27T05-00-00-000Z-facebook-someone');
    await mkdir(run);
    await writeFile(path.join(run, 'session.json'), JSON.stringify({
        app: 'facebook', account: '@someone', personality: 'casual', source: 'runner', settings: { settleMs: 0, earlyDecide: true },
        startedAt: '2026-11-27T05:00:00.000Z',
    }));
    const lines = [
        { video: 1, caption: 'a </script><b>caption', plan: { onNiche: 0.1, watch: 'skip' }, timed: { watchMs: 1200 }, screenMs: 1700, modelMs: 710, model: 'm', spans },
        { video: 2, caption: 'ad', plan: { onNiche: 0, watch: 'skip' }, auto: 'ad', screenMs: 1500 },
        'not json',
    ];
    await writeFile(path.join(run, 'decisions.jsonl'), `${lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n')}\n`);
    return { runs, run };
}

test('a run folder loads with its source, settings and step timings', async () => {
    const { runs, run } = await runFolder();
    try {
        const loaded = await loadRun(run);
        assert.equal(loaded?.source, 'runner');
        assert.deepEqual(loaded?.settings, { settleMs: 0, earlyDecide: true });
        assert.equal(loaded?.model, 'm');
        assert.equal(loaded?.videos.length, 2, 'the broken line is dropped');
        assert.deepEqual(loaded?.videos[0]?.spans, spans);
        assert.equal(loaded?.videos[0]?.watchMs, 1200);
        assert.equal(loaded?.videos[1]?.auto, 'ad');
    } finally {
        await rm(runs, { recursive: true, force: true });
    }
});

test('the run report and the index are written as self-contained pages', async () => {
    const { runs, run } = await runFolder();
    try {
        const file = await writeRunReport(run);
        const page = await readFile(file!, 'utf8');
        assert.match(page, /<script id="data" type="application\/json">/);
        assert.doesNotMatch(page, /a <\/script><b>caption/, 'captions cannot close the data script');
        assert.doesNotMatch(page, /<script src=|<link /, 'no external files');
        const index = await readFile(path.join(runs, 'index.html'), 'utf8');
        assert.match(index, /"kind":"index"/);
    } finally {
        await rm(runs, { recursive: true, force: true });
    }
});

test('without a summary, the stats are counted from the decisions', async () => {
    const { runs, run } = await runFolder();
    try {
        const loaded = await loadRun(run, new Map([['UDID-1', 'iPhone SE3']]));
        assert.equal(loaded?.statsFromDecisions, true);
        assert.deepEqual(loaded?.stats, { videos: 1, ads: 1, skips: 1, likes: 0, saves: 0, comments: 0, follows: 0, onNiche: 0, onNicheShare: 0 });
    } finally {
        await rm(runs, { recursive: true, force: true });
    }
});

test('the summary gives the stats, the device and the mode, and the timeline lists the run', async () => {
    const { runs, run } = await runFolder();
    try {
        const session = JSON.parse(await readFile(path.join(run, 'session.json'), 'utf8')) as Record<string, unknown>;
        await writeFile(path.join(run, 'session.json'), JSON.stringify({ ...session, udid: 'UDID-1', meta: { warmup: { phase: 'niche' } } }));
        await writeFile(path.join(run, 'summary.json'), JSON.stringify({
            reason: 'completed', videos: 20, ads: 4, skips: 9, likes: 3, saves: 1, comments: 1, follows: 2, onNiche: 10, onNicheShare: 0.5, elapsedMs: 600000,
        }));
        const loaded = await loadRun(run, new Map([['UDID-1', 'iPhone SE3']]));
        assert.equal(loaded?.device, 'iPhone SE3', 'old runs get the name from devices.json');
        assert.equal(loaded?.mode, 'warmup2');
        assert.equal(loaded?.statsFromDecisions, undefined);
        assert.equal(loaded?.stats?.ads, 4);
        assert.equal(loaded?.stats?.likes, 3);
        await writeRunReport(run);
        const timeline = await readFile(path.join(runs, 'timeline.html'), 'utf8');
        assert.match(timeline, /"kind":"timeline"/);
        assert.match(timeline, /"ads":4/);
        assert.match(timeline, /"videos":\[\]/, 'the timeline leaves the videos out');
    } finally {
        await rm(runs, { recursive: true, force: true });
    }
});

test('the console line names the device and every count', () => {
    assert.equal(runStatsLine({
        app: 'tiktok', device: 'iPhone SE3', account: '@a', elapsedMs: 711898, reason: 'completed',
        videos: 23, ads: 6, skips: 12, likes: 4, saves: 0, comments: 0, follows: 2, onNicheShare: 0.48,
    }), 'iPhone SE3 · tiktok @a · 11m52s · 23 videos · 6 ads · 12 skips · 4 likes · 0 saves · 0 comments · 2 follows · 48% on-niche · completed');
});
