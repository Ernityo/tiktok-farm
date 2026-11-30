import { inject } from './support.js';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import sharp from 'sharp';

import { createApp } from '../src/api/app.js';
import { saveManifest, today, type BenchScreen } from '../src/bench/screens.js';
import { defaultDashboardTheme } from '../src/dashboard-theme.js';
import { PluginRegistry } from '../src/registry.js';
import type { SchedulerRepository } from '../src/scheduler/repository.js';

const png = (width = 828, height = 1792) => sharp({ create: { width, height, channels: 3, background: { r: 5, g: 6, b: 7 } } }).png().toBuffer();

const screen = (id: string, overrides: Partial<BenchScreen> = {}): BenchScreen => ({
    id, app: 'tiktok', device: 'iphone-xr', screen: 'feed', image: `tiktok/${id}.png`, size: { width: 828, height: 1792 },
    controls: { like: { box: [363, 452, 40, 40], on: false } }, expect: { isAd: false }, source: { fixture: `test/fixtures/${id}.png` },
    ...overrides,
});

/** A bench screens folder with three screens: b links to a, c is a small (offline-only) image. */
async function benchFolder(): Promise<string> {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'pf-bench-routes-'));
    await mkdir(path.join(directory, 'tiktok'));
    for (const id of ['a', 'b']) await writeFile(path.join(directory, 'tiktok', `${id}.png`), await png());
    await writeFile(path.join(directory, 'tiktok', 'c.png'), await png(500, 1082));
    await saveManifest({
        version: 1,
        screens: [
            screen('a', { verified: { by: 'user', at: '2026-11-29' } }),
            screen('b', { next: { like: 'a', swipeUp: 'c' } }),
            screen('c', { size: { width: 500, height: 1082 }, offlineOnly: true, screen: 'creator-profile', controls: {} }),
        ],
    }, directory);
    return directory;
}

async function appFor(directory: string, themed = false) {
    const app = await createApp({
        plugins: new PluginRegistry([]), scheduler: {} as SchedulerRepository, benchScreensDir: directory,
        ...(themed ? { dashboardTheme: defaultDashboardTheme } : {}),
    });
    return app;
}

const manifestOf = async (directory: string) => JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8')) as { screens: BenchScreen[] };
const exists = (file: string) => access(file).then(() => true, () => false);

test('GET lists every screen with whether replay mode may show it', async (context) => {
    const app = await appFor(await benchFolder());
    context.after(() => app.close());
    const response = await inject(app, { method: 'GET', url: '/api/bench-screens' });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.deepEqual(body.screens.map((item: { id: string; replay: boolean }) => [item.id, item.replay]), [['a', true], ['b', false], ['c', false]]);
    assert.equal(body.devices['iphone-xr'].width, 414);
    assert.ok(body.decisions.includes('skip-ad'));
    assert.ok(body.gestures.includes('swipeUp'));
});

test('GET image serves the screen\'s file, 404 for an unknown screen', async (context) => {
    const directory = await benchFolder();
    const app = await appFor(directory);
    context.after(() => app.close());
    const image = await inject(app, { method: 'GET', url: '/api/bench-screens/c/image' });
    assert.equal(image.statusCode, 200);
    assert.equal(image.headers['content-type'], 'image/png');
    assert.deepEqual(image.rawPayload, await readFile(path.join(directory, 'tiktok', 'c.png')));
    assert.equal((await inject(app, { method: 'GET', url: '/api/bench-screens/nope/image' })).statusCode, 404);
    assert.equal((await inject(app, { method: 'GET', url: '/api/bench-screens/..%2Fmanifest/image' })).statusCode, 404);
});

test('PUT saves edited labels; a confirmed screen whose labels change is unconfirmed again', async (context) => {
    const directory = await benchFolder();
    const app = await appFor(directory);
    context.after(() => app.close());
    const response = await inject(app, {
        method: 'PUT', url: '/api/bench-screens/a',
        payload: { screen: 'ad', controls: { like: { box: [360, 450, 44, 44], on: true }, follow: { box: [371, 411, 24, 24] } }, expect: { isAd: true, decision: 'skip-ad' }, note: 'checked twice' },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().verified, undefined);
    const saved = (await manifestOf(directory)).screens.find((item) => item.id === 'a')!;
    assert.equal(saved.screen, 'ad');
    assert.deepEqual(saved.controls.follow, { box: [371, 411, 24, 24] });
    assert.deepEqual(saved.expect, { isAd: true, decision: 'skip-ad' });
    assert.equal(saved.note, 'checked twice');
    assert.equal(saved.verified, undefined);
    // The image, size and source can't be changed from the page.
    const refused = await inject(app, { method: 'PUT', url: '/api/bench-screens/a', payload: { image: 'tiktok/b.png' } });
    assert.equal(refused.statusCode, 400);
    assert.match(refused.json().error, /can't be changed here: image/);
});

test('PUT with the same labels keeps a screen confirmed', async (context) => {
    const directory = await benchFolder();
    const app = await appFor(directory);
    context.after(() => app.close());
    const same = screen('a');
    const response = await inject(app, { method: 'PUT', url: '/api/bench-screens/a', payload: { screen: same.screen, controls: same.controls, expect: same.expect, next: {}, note: null } });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json().verified, { by: 'user', at: '2026-11-29' });
});

test('PUT refuses labels the checks reject, lists the problems, and writes nothing', async (context) => {
    const directory = await benchFolder();
    const app = await appFor(directory);
    context.after(() => app.close());
    const before = await readFile(path.join(directory, 'manifest.json'), 'utf8');

    const offScreen = await inject(app, { method: 'PUT', url: '/api/bench-screens/b', payload: { controls: { like: { box: [400, 10, 40, 40] } } } });
    assert.equal(offScreen.statusCode, 400);
    // b's next.like link loses its control, and the box is off screen.
    assert.ok(offScreen.json().problems.some((problem: string) => /like box \[400, 10, 40, 40\] is not inside/.test(problem)), offScreen.body);

    const brokenLink = await inject(app, { method: 'PUT', url: '/api/bench-screens/b', payload: { next: { like: 'missing' } } });
    assert.equal(brokenLink.statusCode, 400);
    assert.ok(brokenLink.json().problems.some((problem: string) => /goes to missing/.test(problem)));

    const badShape = await inject(app, { method: 'PUT', url: '/api/bench-screens/b', payload: { expect: { decision: 'dance' } } });
    assert.equal(badShape.statusCode, 400);
    assert.ok(badShape.json().problems.some((problem: string) => /^expect\.decision/.test(problem)), badShape.body);

    assert.equal(await readFile(path.join(directory, 'manifest.json'), 'utf8'), before);
    assert.equal((await inject(app, { method: 'PUT', url: '/api/bench-screens/zzz', payload: {} })).statusCode, 404);
});

test('PUT ticks "Computer test only" on a phone-size screen without unconfirming it, and replay follows it', async (context) => {
    const directory = await benchFolder();
    const app = await appFor(directory);
    context.after(() => app.close());
    const ticked = await inject(app, { method: 'PUT', url: '/api/bench-screens/a', payload: { offlineOnly: true } });
    assert.equal(ticked.statusCode, 200, ticked.body);
    assert.equal(ticked.json().offlineOnly, true);
    assert.equal(ticked.json().replay, false);
    assert.deepEqual(ticked.json().verified, { by: 'user', at: '2026-11-29' });
    const listed = (await inject(app, { method: 'GET', url: '/api/bench-screens' })).json();
    assert.deepEqual(listed.screens.map((item: { id: string; replay: boolean }) => [item.id, item.replay]), [['a', false], ['b', false], ['c', false]]);
    assert.equal((await manifestOf(directory)).screens.find((item) => item.id === 'a')!.offlineOnly, true);

    // Unticking it (false, as the page sends it) clears the field again.
    const unticked = await inject(app, { method: 'PUT', url: '/api/bench-screens/a', payload: { offlineOnly: false } });
    assert.equal(unticked.statusCode, 200, unticked.body);
    assert.equal(unticked.json().replay, true);
    assert.equal('offlineOnly' in (await manifestOf(directory)).screens.find((item) => item.id === 'a')!, false);
});

test('PUT can\'t untick "Computer test only" on an image that isn\'t phone size', async (context) => {
    const directory = await benchFolder();
    const app = await appFor(directory);
    context.after(() => app.close());
    const before = await readFile(path.join(directory, 'manifest.json'), 'utf8');
    const response = await inject(app, { method: 'PUT', url: '/api/bench-screens/c', payload: { offlineOnly: false } });
    assert.equal(response.statusCode, 400);
    assert.ok(response.json().problems.some((problem: string) => /offlineOnly must be set/.test(problem)), response.body);
    assert.equal(await readFile(path.join(directory, 'manifest.json'), 'utf8'), before);
});

test('POST confirm saves the edits sent with it and records who confirmed it and when', async (context) => {
    const directory = await benchFolder();
    const app = await appFor(directory);
    context.after(() => app.close());
    const response = await inject(app, { method: 'POST', url: '/api/bench-screens/b/confirm', payload: { edits: { expect: { isAd: false, noControls: false } } } });
    assert.equal(response.statusCode, 200, response.body);
    const saved = (await manifestOf(directory)).screens.find((item) => item.id === 'b')!;
    assert.deepEqual(saved.verified, { by: 'user', at: today() });
    assert.deepEqual(saved.expect, { isAd: false, noControls: false });
    assert.equal(response.json().replay, true);

    const named = await inject(app, { method: 'POST', url: '/api/bench-screens/c/confirm', payload: { by: 'JR' } });
    assert.deepEqual(named.json().verified, { by: 'JR', at: today() });
    // Confirmed, but an offline-only image is still never shown on the phone.
    assert.equal(named.json().replay, false);
});

test('DELETE removes the screen, its image and the links to it', async (context) => {
    const directory = await benchFolder();
    const app = await appFor(directory);
    context.after(() => app.close());
    const response = await inject(app, { method: 'DELETE', url: '/api/bench-screens/a' });
    assert.equal(response.statusCode, 204);
    const { screens } = await manifestOf(directory);
    assert.deepEqual(screens.map((item) => item.id), ['b', 'c']);
    assert.deepEqual(screens[0]!.next, { swipeUp: 'c' });
    assert.equal(await exists(path.join(directory, 'tiktok', 'a.png')), false);
    assert.equal(await exists(path.join(directory, 'tiktok', 'b.png')), true);
    assert.equal((await inject(app, { method: 'DELETE', url: '/api/bench-screens/a' })).statusCode, 404);
});

test('writes from another site are blocked like every dashboard write', async (context) => {
    const app = await appFor(await benchFolder());
    context.after(() => app.close());
    const response = await app.inject({ method: 'DELETE', url: '/api/bench-screens/a', headers: { origin: 'https://evil.example' } });
    assert.equal(response.statusCode, 403);
});

test('a broken manifest is reported with its problems instead of a blank page', async (context) => {
    const directory = await benchFolder();
    await writeFile(path.join(directory, 'manifest.json'), JSON.stringify({ version: 1, screens: [screen('a'), screen('a')] }));
    const app = await appFor(directory);
    context.after(() => app.close());
    const response = await inject(app, { method: 'GET', url: '/api/bench-screens' });
    assert.equal(response.statusCode, 500);
    assert.ok(response.json().problems.some((problem: string) => /used by more than one screen/.test(problem)));
});

test('the Screens page is served and linked from the other dashboard pages', async (context) => {
    const app = await appFor(await benchFolder(), true);
    context.after(() => app.close());
    const page = await inject(app, { method: 'GET', url: '/screens' });
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /<h1>Screens<\/h1>/);
    assert.match(page.body, /\/assets\/screens\.js\?v=/);
    const script = await inject(app, { method: 'GET', url: '/assets/screens.js' });
    assert.equal(script.statusCode, 200);
    assert.match(script.headers['content-type'] as string, /javascript/);
    for (const url of ['/', '/tasks', '/devices/register']) {
        assert.match((await inject(app, { method: 'GET', url })).body, /href="\/screens"/, url);
    }
});
