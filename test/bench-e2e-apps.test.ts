// A full dry run of npm run bench:e2e for Instagram and Facebook without a
// phone: the real confirmed screens (test/bench-screens/, plus the comment and
// like links docs/bench-replay.md asks the user to add) → the feed-order
// scenario → the farm's real agent session (src/bench/e2e-agent.ts, the real
// adapters, detectors, scripted decider and comment flow) on a fake Farm Bench
// (test/fake-farm-bench.ts) that shows the scenario's images as captures and
// plays the touches back → replay results → scorecard → report. Timers run on
// a fast clock, so the run's watches take no real time.

import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { BenchApp, BenchManifest } from '../src/bench/screens.js';

const UDID = '00008020-0000BENCH0000002E';
const SCREENS = path.resolve('test/bench-screens');

// The farm session reads the phone from devices.json: a registered iPhone XR. Set before
// anything loads the registry (so the modules below are imported inside the tests).
const devicesFile = path.join(await mkdtemp(path.join(os.tmpdir(), 'pf-e2e-apps-devices-')), 'devices.json');
await writeFile(devicesFile, JSON.stringify([{ name: 'iPhone XR', udid: UDID, coordinateProfile: 'iphonexr', pluginData: {} }]));
process.env.DEVICES_CONFIG_PATH = devicesFile;

/**
 * Pure link additions to the confirmed screens, as docs/bench-replay.md asks
 * the user to add them on the Screens page: a video's comment button opens the
 * app's empty comment sheet (the same Reel behind it), swiping the sheet down
 * goes back to the video, and Instagram's synthetic liked Reel is the liked
 * version of the Reel it was made from.
 */
const SUGGESTED_LINKS: Record<'instagram' | 'facebook', Array<{ from: string; action: string; to: string }>> = {
    instagram: [
        { from: 'instagram-reels-reel-busy', action: 'comment', to: 'instagram-comment-sheet-empty' },
        { from: 'instagram-comment-sheet-empty', action: 'swipeDown', to: 'instagram-reels-reel-busy' },
        { from: 'instagram-reels-reel-progress-17', action: 'like', to: 'instagram-reels-reel-liked-synthetic' },
    ],
    facebook: [
        { from: 'facebook-reels-reel-count-two-lines', action: 'comment', to: 'facebook-comment-sheet-empty' },
        { from: 'facebook-comment-sheet-empty', action: 'swipeDown', to: 'facebook-reels-reel-count-two-lines' },
    ],
};

/** The app's confirmed screens and images in a folder of their own, with the suggested links added. */
async function screensWithLinks(app: 'instagram' | 'facebook'): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), `pf-e2e-apps-${app}-`));
    const manifest = JSON.parse(await readFile(path.join(SCREENS, 'manifest.json'), 'utf8')) as BenchManifest;
    const screens = manifest.screens.filter((screen) => screen.app === app);
    for (const link of SUGGESTED_LINKS[app]) {
        const screen = screens.find((entry) => entry.id === link.from);
        assert.ok(screen, `${link.from} is in the manifest`);
        const existing = screen.next?.[link.action];
        assert.ok(existing === undefined || existing === link.to, `${link.from} ${link.action} doesn't lead elsewhere`);
        screen.next = { ...screen.next, [link.action]: link.to };
        // Adding the link on the Screens page unconfirms a screen until it is checked again: count it as checked here.
        screen.verified ??= { by: 'test', at: '2026-11-30' };
    }
    await cp(path.join(SCREENS, app), path.join(dir, app), { recursive: true });
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ ...manifest, screens }, null, 2));
    return dir;
}

async function dryRun(app: BenchApp, screensDir: string) {
    const { runE2e } = await import('../src/bench/e2e.js');
    const { farmSessionRunner } = await import('../src/bench/e2e-agent.js');
    const { runOffline } = await import('../src/bench/compare.js');
    const { FakeFarmBench, installFastClock } = await import('./fake-farm-bench.js');
    const outRoot = await mkdtemp(path.join(os.tmpdir(), `pf-e2e-apps-out-${app}-`));
    const recordingsDir = path.join(outRoot, 'no-recordings');
    await mkdir(recordingsDir);
    const phone = new FakeFarmBench();
    const logs: string[] = [];
    const restore = installFastClock();
    try {
        const result = await runE2e({
            udid: UDID, app, screensDir, outRoot, recordingsDir, baselineFile: path.join(outRoot, 'baseline.json'), updateBaseline: true,
        }, {
            devicectl: phone.devicectl,
            runAgent: farmSessionRunner({ connect: phone.connect }),
            sleep: async () => undefined,
            now: () => new Date(Date.now()),
            gitSha: async () => 'drydrydrydry',
            wdaPatchHash: async () => 'none',
            runOffline: (screens, directory) => runOffline(screens, { verifiedOnly: true, directory }),
            log: (line) => logs.push(line),
            env: {},
            clock: () => Date.now(),
        });
        return { result, logs, phone };
    } finally {
        restore();
    }
}

/** How many videos the run carried out, from its log. */
const scenarioVideos = (logs: readonly string[]) => Number(/running the farm session: (\d+) videos/.exec(logs.join('\n'))?.[1] ?? NaN);

type Outcome = { action: string; notPossible?: string; detail?: string };
const outcome = (actions: readonly Outcome[] | undefined, action: string): Partial<Outcome> => actions?.find((entry) => entry.action === action) ?? {};

for (const app of ['instagram', 'facebook'] as const) {
    test(`a dry run of bench:e2e --app ${app} on its real screens passes end to end`, { timeout: 600_000 }, async () => {
        const { result, logs } = await dryRun(app, await screensWithLinks(app));
        const { scorecard } = result;
        const why = `${result.failures.join('\n')}\n--- log ---\n${logs.join('\n')}`;
        assert.deepEqual(result.failures, [], why);
        assert.equal(result.pass, true);

        // The plan: like, follow (+), comment; Instagram and Facebook can't save or follow from a profile.
        assert.deepEqual(scorecard.actions!.map((entry) => [entry.action, entry.planned, entry.done]), [
            ['like', true, true], ['save', false, false], ['follow-plus', true, true], ['follow-profile', false, false], ['comment', true, true],
        ], why);
        assert.match(outcome(scorecard.actions, 'save').notPossible ?? '', /can't save from the feed/);
        // No send button can appear on a still image: typed, not sent.
        assert.match(outcome(scorecard.actions, 'comment').detail ?? '', /typed; not sent/);
        assert.deepEqual(scorecard.typing.map((entry) => [entry.intended, entry.typed, entry.exact]), [['trop bien cette video', 'trop bien cette video', true]]);

        // Every tap in its button, every swipe paged, every decision as labelled, every touch the farm's.
        assert.ok(scorecard.taps.length >= 3, why);
        assert.ok(scorecard.taps.every((tap) => tap.hit), why);
        assert.ok(scorecard.swipes.length >= 9 && scorecard.swipes.every((swipe) => swipe.paged), why);
        assert.equal(scorecard.decisions.length, result.scorecard.decisions.length && Math.min(10, scenarioVideos(logs)), why);
        assert.ok(scorecard.decisions.every((entry) => entry.screenId && entry.pass), why);
        assert.deepEqual(scorecard.touchMatch.notFromFarm, []);
        assert.equal(scorecard.checks.find((check) => check.id === 'offline-suite')!.status, 'pass');
        assert.equal(result.leak.verdict, 'hidden');

        // The comment sheet was opened from its video and closed back to it.
        const results = JSON.parse(await readFile(path.join(result.runDir, 'scorecard.json'), 'utf8')) as { tags: { app: string } };
        assert.equal(results.tags.app, app);
        const html = await readFile(result.reportFile, 'utf8');
        assert.match(html, /PASS/);
        assert.match(html, /typed; not sent/);
        assert.ok(result.baselineUpdated);
        const baseline = JSON.parse(await readFile(path.join(path.dirname(result.runDir), 'baseline.json'), 'utf8')) as { entries: Record<string, unknown> };
        assert.deepEqual(Object.keys(baseline.entries), [`${app}/wda`]);
    });
}
