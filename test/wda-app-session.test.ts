import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { appSessionCapabilities, openAppSession } from '../src/devices/wda-app-session.js';
import { AppState, RemoteDeviceError, WdaRemoteControl } from '../src/devices/wda-remote.js';
import { openPhone } from '../src/devices/open-phone.js';
import { deviceAutomation } from '../src/scheduler/executor.js';

interface Sent { method: string; path: string; body: unknown }

/**
 * A fake WDA: records every request and answers like WDA does. `running` is
 * the session /status reports; POST /session opens `NEW` (and makes it the running one).
 */
function fakeWda(options: { running?: string; answer?: (request: Sent) => Response | undefined } = {}) {
    const sent: Sent[] = [];
    let running = options.running;
    const fetchImpl = (async (url: string, init?: RequestInit) => {
        const request: Sent = {
            method: init?.method ?? 'GET',
            path: new URL(url).pathname,
            body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
        };
        sent.push(request);
        const custom = options.answer?.(request);
        if (custom) return custom;
        if (request.path === '/status') return Response.json({ value: { ready: true }, sessionId: running ?? null });
        if (request.method === 'POST' && request.path === '/session') {
            running = 'NEW';
            return Response.json({ value: { sessionId: 'NEW', capabilities: {} }, sessionId: 'NEW' });
        }
        if (request.method === 'DELETE') {
            running = undefined;
            return Response.json({ value: null });
        }
        return Response.json({ value: null });
    }) as typeof fetch;
    const remote = new WdaRemoteControl({ deviceUdid: 'udid-1', wdaUrl: 'http://127.0.0.1:8310', fetchImpl });
    return { remote, sent };
}

const calls = (sent: Sent[]) => sent.map(({ method, path }) => `${method} ${path}`);

test('app commands reuse the running WDA session and never replace it', async () => {
    const { remote, sent } = fakeWda({
        running: 'S1',
        answer: ({ path }) => path.endsWith('/wda/apps/terminate') ? Response.json({ value: true })
            : path.endsWith('/wda/apps/state') ? Response.json({ value: 4 }) : undefined,
    });
    await remote.launchApp('udid-1', 'com.example.app');
    await remote.activateApp('udid-1', 'com.example.app');
    assert.equal(await remote.terminateApp('udid-1', 'com.example.app'), true);
    assert.equal(await remote.appState('udid-1', 'com.example.app'), AppState.runningForeground);
    assert.deepEqual(calls(sent), [
        'GET /status', 'POST /session/S1/wda/apps/launch',
        'GET /status', 'POST /session/S1/wda/apps/activate',
        'GET /status', 'POST /session/S1/wda/apps/terminate',
        'GET /status', 'POST /session/S1/wda/apps/state',
    ]);
    for (const request of sent.filter(({ method }) => method === 'POST')) {
        assert.deepEqual(request.body, { bundleId: 'com.example.app' });
    }
});

test('without a running session an app command opens a bare one and deletes it after', async () => {
    const { remote, sent } = fakeWda();
    await remote.activateApp('udid-1', 'com.example.app');
    assert.deepEqual(calls(sent), ['GET /status', 'POST /session', 'POST /session/NEW/wda/apps/activate', 'DELETE /session/NEW']);
    // No bundleId: deleting this session closes no app.
    assert.deepEqual(sent[1]!.body, { capabilities: { firstMatch: [{}], alwaysMatch: {} } });
});

test('a short-lived session is deleted even when the command fails', async () => {
    const { remote, sent } = fakeWda({
        answer: ({ path }) => path.endsWith('/wda/apps/launch') ? new Response('{"value":{"error":"unknown error"}}', { status: 500 }) : undefined,
    });
    await assert.rejects(remote.launchApp('udid-1', 'com.example.app'), RemoteDeviceError);
    assert.equal(calls(sent).at(-1), 'DELETE /session/NEW');
});

test('a given session id is used as is', async () => {
    const { remote, sent } = fakeWda();
    await remote.terminateApp('udid-1', 'com.example.app', 'MINE');
    assert.deepEqual(calls(sent), ['POST /session/MINE/wda/apps/terminate']);
});

test('appState refuses an answer that is not a number', async () => {
    const { remote } = fakeWda({ running: 'S1', answer: ({ path }) => path.endsWith('/state') ? Response.json({ value: 'running' }) : undefined });
    await assert.rejects(remote.appState('udid-1', 'com.example.app'), /invalid app state/);
});

test('app commands only target the configured phone', async () => {
    const { remote, sent } = fakeWda({ running: 'S1' });
    await assert.rejects(remote.launchApp('someone-else', 'com.example.app'), RemoteDeviceError);
    await assert.rejects(remote.openUrl('someone-else', 'https://example.com'), RemoteDeviceError);
    assert.deepEqual(sent, []);
});

test('openUrl sends the deep link, with the app when given', async () => {
    const { remote, sent } = fakeWda({ running: 'S1' });
    await remote.openUrl('udid-1', 'snssdk1233://music/123', { bundleId: 'com.zhiliaoapp.musically' });
    await remote.openUrl('udid-1', 'https://example.com/a', { sessionId: 'MINE' });
    assert.deepEqual(calls(sent), ['GET /status', 'POST /session/S1/url', 'POST /session/MINE/url']);
    assert.deepEqual(sent[1]!.body, { url: 'snssdk1233://music/123', bundleId: 'com.zhiliaoapp.musically' });
    assert.deepEqual(sent[2]!.body, { url: 'https://example.com/a' });
});

test('createSession wraps WDA capabilities and deleteSession deletes by id', async () => {
    const { remote, sent } = fakeWda();
    assert.equal(await remote.createSession({ bundleId: 'com.example.app' }), 'NEW');
    await remote.deleteSession('NEW');
    assert.deepEqual(calls(sent), ['POST /session', 'DELETE /session/NEW']);
    assert.deepEqual(sent[0]!.body, { capabilities: { firstMatch: [{ bundleId: 'com.example.app' }], alwaysMatch: {} } });
});

test('createSession fails clearly when WDA returns no session id', async () => {
    const { remote } = fakeWda({ answer: ({ path }) => path === '/session' ? Response.json({ value: {} }) : undefined });
    await assert.rejects(remote.createSession(), /did not return a session id/);
});

test('isSessionAlive: true when WDA has it, false when WDA answers an error, throws when WDA is gone', async () => {
    const alive = fakeWda();
    assert.equal(await alive.remote.isSessionAlive('S1'), true);
    assert.deepEqual(calls(alive.sent), ['GET /session/S1']);

    const replaced = fakeWda({ answer: () => new Response('{"value":{"error":"invalid session id"}}', { status: 404 }) });
    assert.equal(await replaced.remote.isSessionAlive('S1'), false);

    const gone = new WdaRemoteControl({
        deviceUdid: 'udid-1',
        fetchImpl: (async () => { throw new TypeError('fetch failed'); }) as typeof fetch,
    });
    await assert.rejects(gone.isSessionAlive('S1'), /WebDriverAgent is unavailable/);
});

test('settings go to the given session, or the running one', async () => {
    const { remote, sent } = fakeWda({
        running: 'S1',
        answer: ({ method, path }) => method === 'GET' && path.endsWith('/appium/settings') ? Response.json({ value: { mjpegScalingFactor: 50 } }) : undefined,
    });
    await remote.setSessionSettings('MINE', { mjpegServerFramerate: 30 });
    assert.deepEqual(await remote.sessionSettings('MINE'), { mjpegScalingFactor: 50 });
    await remote.updateSettings('udid-1', { mjpegScalingFactor: 100 });
    assert.deepEqual(calls(sent), [
        'POST /session/MINE/appium/settings', 'GET /session/MINE/appium/settings',
        'GET /status', 'POST /session/S1/appium/settings',
    ]);
    assert.deepEqual(sent[0]!.body, { settings: { mjpegServerFramerate: 30 } });
});

test('appSessionCapabilities matches what the Appium sessions sent WDA', () => {
    const doomscroll = appSessionCapabilities('com.facebook.Facebook', { launch: true });
    assert.equal(doomscroll.bundleId, 'com.facebook.Facebook');
    assert.equal(doomscroll.forceAppLaunch, true);
    assert.equal(doomscroll.shouldTerminateApp, true);
    assert.equal(doomscroll.waitForIdleTimeout, 0);
    assert.equal(doomscroll.maxTypingFrequency, 60);
    // Attach: leave the app as it is on screen, and open after.
    const attach = appSessionCapabilities('com.burbn.instagram', { launch: false });
    assert.equal(attach.forceAppLaunch, false);
    assert.equal(attach.shouldTerminateApp, false);
    // Registration: relaunch, but leave TikTok open.
    const registration = appSessionCapabilities('com.zhiliaoapp.musically', { launch: true, terminateOnClose: false });
    assert.equal(registration.forceAppLaunch, true);
    assert.equal(registration.shouldTerminateApp, false);
});

test('openAppSession opens the app session, makes the app the default, and closes once', async () => {
    const { remote, sent } = fakeWda();
    const app = await openAppSession(remote, 'udid-1', 'com.zhiliaoapp.musically', { launch: true });
    assert.equal(app.sessionId, 'NEW');
    assert.equal(app.bundleId, 'com.zhiliaoapp.musically');
    await app.activate();
    await app.close();
    await app.close();
    assert.deepEqual(calls(sent), [
        'POST /session', 'POST /session/NEW/appium/settings',
        'POST /session/NEW/wda/apps/activate',
        'DELETE /session/NEW',
    ]);
    assert.deepEqual(sent[0]!.body, {
        capabilities: { firstMatch: [appSessionCapabilities('com.zhiliaoapp.musically', { launch: true })], alwaysMatch: {} },
    });
    assert.deepEqual(sent[1]!.body, { settings: { defaultActiveApplication: 'com.zhiliaoapp.musically' } });
});

test('openAppSession closes the session again when the settings call fails', async () => {
    const { remote, sent } = fakeWda({
        answer: ({ path }) => path.endsWith('/appium/settings') ? new Response('nope', { status: 500 }) : undefined,
    });
    await assert.rejects(openAppSession(remote, 'udid-1', 'com.example.app', { launch: false }), RemoteDeviceError);
    assert.deepEqual(calls(sent), ['POST /session', 'POST /session/NEW/appium/settings', 'DELETE /session/NEW']);
});

test('openAppSession surfaces WDA failing to launch the app', async () => {
    const { remote } = fakeWda({
        answer: ({ path }) => path === '/session'
            ? new Response('{"value":{"error":"session not created","message":"Cannot launch com.example.app application"}}', { status: 500 })
            : undefined,
    });
    await assert.rejects(openAppSession(remote, 'udid-1', 'com.example.app', { launch: true }), /Cannot launch com\.example\.app/);
});

test('the plugin automation activates and terminates apps through a WDA session', async (t) => {
    const sent: Sent[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
        const pathname = new URL(url).pathname;
        sent.push({ method: init?.method ?? 'GET', path: pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (pathname === '/status') return Response.json({ value: {}, sessionId: 'S1' });
        return Response.json({ value: true });
    });
    const verified: string[] = [];
    const automation = deviceAutomation({ udid: 'udid-1', wdaLocalPort: 8310 } as never, undefined, (device, options) => openPhone(device, {
        ...options, wda: { ...options.wda, verify: async (udid, wdaUrl) => { verified.push(`${udid} ${wdaUrl}`); } },
    }));
    await automation.activateApp('com.example.app');
    await automation.terminateApp('com.example.app');
    await automation.close();
    // The phone is opened once (identity check, screen size), on its own port; no stream setting is touched.
    assert.deepEqual(verified, ['udid-1 http://127.0.0.1:8310']);
    assert.deepEqual(calls(sent), [
        'GET /wda/screen',
        'GET /status', 'POST /session/S1/wda/apps/activate',
        'GET /status', 'POST /session/S1/wda/apps/terminate',
    ]);
});

test('nothing in src/ uses Appium or webdriverio', async () => {
    const ROOT = fileURLToPath(new URL('../', import.meta.url));
    async function files(directory: string): Promise<string[]> {
        const entries = await readdir(directory, { withFileTypes: true });
        const nested = await Promise.all(entries.map((entry) => {
            const full = path.join(directory, entry.name);
            if (entry.isDirectory()) return files(full);
            return Promise.resolve(/\.(ts|js)$/.test(entry.name) ? [full] : []);
        }));
        return nested.flat();
    }
    const offenders: string[] = [];
    for (const file of [...await files(path.join(ROOT, 'src')), ...await files(path.join(ROOT, 'static/dashboard/ts'))]) {
        const lines = (await readFile(file, 'utf8')).split('\n');
        lines.forEach((line, index) => {
            if (/^\s*(\/\/|\*)/.test(line)) return;
            // appium-ios-device (usbmux) and the WDA source path inside .appium2 are not Appium.
            if (/webdriverio|['"]appium['"]|APPIUM_(PORT|HOST)|appium:|appium-keepalive|\bdriver\.(pause|execute|updateSettings|deleteSession)\b/.test(line)) {
                offenders.push(`${path.relative(ROOT, file)}:${index + 1}: ${line.trim()}`);
            }
        });
    }
    assert.deepEqual(offenders, []);

    const manifest = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8')) as {
        dependencies: Record<string, string>; scripts: Record<string, string>;
    };
    assert.equal(manifest.dependencies.webdriverio, undefined, 'webdriverio is not a dependency');
    assert.equal(manifest.scripts.appium, undefined, 'no npm run appium');
    assert.doesNotMatch(manifest.scripts['start:all'] ?? '', /appium/);
});

test('getScreenInfo caches screen dimensions after the first /wda/screen call', async () => {
    const info = { screenSize: { width: 414, height: 896 }, scale: 2 };
    const { remote, sent } = fakeWda({
        answer: ({ path }) => path === '/wda/screen' ? Response.json({ value: info }) : undefined,
    });
    assert.deepEqual(await remote.getScreenInfo('udid-1'), info);
    assert.deepEqual(await remote.getScreenInfo('udid-1'), info);
    assert.deepEqual(calls(sent), ['GET /wda/screen']);
    assert.deepEqual(await remote.getScreenInfo('udid-1', { force: true }), info);
    assert.deepEqual(calls(sent), ['GET /wda/screen', 'GET /wda/screen']);
});

test('nothing in src/ calls /wda/keys, typeKeys, or WDA AX tree endpoints', async () => {
    const ROOT = fileURLToPath(new URL('../', import.meta.url));
    async function files(directory: string): Promise<string[]> {
        const entries = await readdir(directory, { withFileTypes: true });
        const nested = await Promise.all(entries.map((entry) => {
            const full = path.join(directory, entry.name);
            if (entry.isDirectory()) return files(full);
            return Promise.resolve(/\.(ts|js)$/.test(entry.name) ? [full] : []);
        }));
        return nested.flat();
    }
    const offenders: string[] = [];
    const forbidden = /\btypeKeys\b|\/wda\/keys|\/wda\/activeAppInfo|\/window\/size|\/elements?\b|\/source\b/;
    for (const file of await files(path.join(ROOT, 'src'))) {
        const lines = (await readFile(file, 'utf8')).split('\n');
        lines.forEach((line, index) => {
            if (/^\s*(\/\/|\*)/.test(line)) return;
            if (forbidden.test(line)) {
                offenders.push(`${path.relative(ROOT, file)}:${index + 1}: ${line.trim()}`);
            }
        });
    }
    assert.deepEqual(offenders, []);
});
