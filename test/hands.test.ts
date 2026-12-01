// The Hands of the WDA and BLE phones (CoreDevice hands: coredevice-remote.test.ts).
// What must hold: `can` and `limits` are truthful, and each control only delegates to its hands.

import assert from 'node:assert/strict';
import test from 'node:test';

import { DevicectlAppSession } from '../src/devices/apps/devicectl-app-session.js';
import type { DevicectlCommand } from '../src/devices/apps/devicectl.js';
import { BLE_MAX_SWIPE_START_Y_PT, BLE_MIN_SWIPE_TRAVEL_PT, BleHands, BleRemoteError, type BleHandsOptions } from '../src/devices/ble/ble-hands.js';
import { BleRemoteControl } from '../src/devices/ble/ble-remote.js';
import { WdaHands } from '../src/devices/hands/wda-hands.js';
import type { PointerAction } from '../src/devices/humanize.js';
import { AppState, type Eyes, type Hands } from '../src/devices/phone.js';
import { WdaAppSession } from '../src/devices/wda-app-session.js';
import { WdaClient } from '../src/devices/wda/wda-client.js';
import { WdaRemoteControl } from '../src/devices/wda-remote.js';

interface Sent { method: string; path: string; body: unknown }

function fakeWda(running?: string) {
    const sent: Sent[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
        const request: Sent = {
            method: init?.method ?? 'GET',
            path: new URL(url).pathname,
            body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
        };
        sent.push(request);
        if (request.path === '/status') return Response.json({ value: {}, sessionId: running ?? null });
        if (request.method === 'POST' && request.path === '/session') return Response.json({ value: { sessionId: 'NEW' }, sessionId: 'NEW' });
        if (request.path === '/wda/locked') return Response.json({ value: true });
        if (request.path.endsWith('/wda/apps/state')) return Response.json({ value: 4 });
        if (request.path.endsWith('/wda/apps/terminate')) return Response.json({ value: true });
        if (request.path === '/wda/absolute-tap-sequence') return new Response('unknown command', { status: 404 });
        return Response.json({ value: null });
    }) as typeof fetch;
    return { sent, fetchImpl };
}

const calls = (sent: Sent[]) => sent.map(({ method, path }) => `${method} ${path}`);

const TAP: PointerAction[] = [
    { type: 'pointerMove', duration: 0, x: 100, y: 200 },
    { type: 'pointerDown', button: 0 },
    { type: 'pause', duration: 80 },
    { type: 'pointerUp', button: 0 },
];

test('WdaHands: gestures, buttons, lock state and apps on the WDA routes', async () => {
    const { sent, fetchImpl } = fakeWda('S1');
    const hands = new WdaHands(new WdaClient({ wdaUrl: 'http://127.0.0.1:8310/', mjpegUrl: 'http://127.0.0.1:9310', fetchImpl }), 'udid-1');
    const asHands: Hands = hands;
    assert.deepEqual(asHands.can, { buttons: true, lockState: true, unlock: true });
    assert.deepEqual(asHands.limits, {});
    assert.deepEqual(asHands.occlusion(), []);

    await hands.perform(TAP);
    assert.deepEqual(sent[0], {
        method: 'POST', path: '/wda/absolute-actions',
        body: { actions: [{ type: 'pointer', id: 'finger1', parameters: { pointerType: 'touch' }, actions: [{ ...TAP[0], origin: 'viewport' }, ...TAP.slice(1)] }] },
    });
    assert.equal(await hands.performTapSequence!(TAP), false, 'this WDA has no tap-sequence route');
    assert.equal(await hands.performTapSequence!(TAP), false);
    assert.deepEqual(calls(sent).slice(1), ['POST /wda/absolute-tap-sequence'], 'asked once, then remembered');

    sent.length = 0;
    await hands.button('home');
    await hands.button('volumeUp');
    await hands.button('volumeDown');
    assert.deepEqual(sent.map((request) => [request.path, request.body]), [
        ['/wda/pressButton', { name: 'home' }], ['/wda/pressButton', { name: 'volumeup' }], ['/wda/pressButton', { name: 'volumedown' }],
    ]);
    sent.length = 0;
    await hands.button('lock');
    assert.deepEqual(calls(sent), ['GET /status', 'POST /session/S1/wda/performIoHidEvent', 'GET /wda/locked'], 'the side button, in the running session, then the lock state');
    assert.deepEqual(sent[1]!.body, { page: 0x0c, usage: 0x30, duration: 0.15 });
    assert.equal(await hands.isLocked(), true);

    sent.length = 0;
    await hands.activateApp('com.example.app');
    assert.equal(await hands.terminateApp('com.example.app'), true);
    assert.equal(await hands.appState('com.example.app'), AppState.runningForeground);
    await hands.openUrl('https://example.com', { bundleId: 'com.apple.mobilesafari' });
    assert.deepEqual(calls(sent), [
        'GET /status', 'POST /session/S1/wda/apps/activate',
        'GET /status', 'POST /session/S1/wda/apps/terminate',
        'GET /status', 'POST /session/S1/wda/apps/state',
        'GET /status', 'POST /session/S1/url',
    ]);

    sent.length = 0;
    const app = await hands.openApp('com.example.app', { launch: true });
    assert.ok(app instanceof WdaAppSession);
    assert.equal(app.udid, 'udid-1');
    assert.equal(app.sessionId, 'NEW');
    assert.equal(app.remote, hands.client, 'session settings are reached through the client');
    await app.close();
    assert.deepEqual(calls(sent), ['POST /session', 'POST /session/NEW/appium/settings', 'DELETE /session/NEW']);
});

test('WdaRemoteControl is a thin wrapper: its hands and its WDA-only extras share one client', async () => {
    const { sent, fetchImpl } = fakeWda('S1');
    const remote = new WdaRemoteControl({ deviceUdid: 'udid-1', wdaUrl: 'http://127.0.0.1:8310', fetchImpl });
    assert.ok(remote.hands instanceof WdaHands);
    assert.equal(remote.hands.client, remote.client);
    assert.equal(remote.wdaUrl, 'http://127.0.0.1:8310');
    await remote.touch('udid-1').perform(TAP);
    await remote.performAction('udid-1', { type: 'home' });
    await remote.performAction('udid-1', { type: 'wake' });
    await remote.request('/status');
    assert.deepEqual(calls(sent), ['POST /wda/absolute-actions', 'POST /wda/homescreen', 'POST /wda/pressButton', 'GET /status']);
    assert.throws(() => remote.touch('someone-else'), /not configured for this device/);
});

function fakeBle(commands: DevicectlCommand[] = [], lockScreenHelper: BleHandsOptions['lockScreenHelper'] = null) {
    const eyes: Eyes = { frame: async () => Buffer.from(''), lossless: async () => Buffer.from(''), close: async () => undefined };
    let closed = 0;
    const remote = new BleRemoteControl({
        udid: 'ble-phone',
        screen: { screenSize: { width: 414, height: 896 }, scale: 3 },
        idleCloseMs: 0,
        lockScreenHelper,
        openLink: async () => { throw new Error('no link in this test'); },
        pointerEyes: { frame: eyes.frame, close: async () => { closed += 1; } },
        eyes,
        devicectl: async (command) => {
            commands.push(command);
            if (command.args.includes('apps')) return { stdout: JSON.stringify({ result: { apps: [{ bundleIdentifier: 'com.example.app', url: 'file:///var/containers/Bundle/Application/X/E.app/' }] } }) };
            if (command.args.includes('processes')) return { stdout: JSON.stringify({ result: { runningProcesses: [{ processIdentifier: 42, executable: 'file:///var/containers/Bundle/Application/X/E.app/E' }] } }) };
            return { stdout: '{}' };
        },
        log: () => undefined,
    });
    return { remote, pointerEyesClosed: () => closed };
}

test('BleHands without a lock screen helper: no buttons, no lock state, the swipe limits, apps over devicectl', async () => {
    const commands: DevicectlCommand[] = [];
    const { remote, pointerEyesClosed } = fakeBle(commands);
    const hands: Hands = remote.hands;
    assert.ok(hands instanceof BleHands);
    assert.deepEqual(hands.can, { buttons: false, lockState: false, unlock: false });
    assert.deepEqual(hands.limits, { minSwipeTravelPt: BLE_MIN_SWIPE_TRAVEL_PT, maxSwipeStartYPt: BLE_MAX_SWIPE_START_Y_PT });
    assert.equal((remote.hands as Hands).performTapSequence, undefined, 'one tap per perform');
    assert.equal(hands.withLockScreenHands, undefined);
    await assert.rejects(hands.button('home'), (error: unknown) => error instanceof BleRemoteError && error.kind === 'unsupported');
    await assert.rejects(hands.goHome(), (error: unknown) => error instanceof BleRemoteError && error.kind === 'unsupported');
    await assert.rejects(hands.isLocked(), (error: unknown) => error instanceof BleRemoteError && error.kind === 'unsupported');
    await assert.rejects(hands.perform(TAP), (error: unknown) => error instanceof BleRemoteError && error.kind === 'link-down', 'perform goes to the mouse link');
    assert.deepEqual(remote.pointerOcclusion(), hands.occlusion());

    const session = await hands.openApp('com.example.app', { launch: false });
    assert.ok(session instanceof DevicectlAppSession);
    assert.equal(await session.isAlive(), true, 'alive while the process runs');
    assert.equal(await hands.appState('com.example.app'), AppState.runningForeground);
    assert.equal(await hands.appState('com.not.installed'), AppState.unknown);
    await hands.activateApp('com.example.app');
    assert.deepEqual(commands.at(-1)!.args, ['devicectl', 'device', 'process', 'launch', '--device', 'ble-phone', 'com.example.app']);
    await hands.openUrl('https://example.com/a');
    assert.deepEqual(commands.at(-1)!.args.slice(-3), ['--payload-url', 'https://example.com/a', 'com.apple.mobilesafari']);
    await assert.rejects(hands.openUrl('snssdk1233://x'), (error: unknown) => error instanceof BleRemoteError && error.kind === 'unsupported');

    await remote.close();
    assert.equal(pointerEyesClosed(), 1, 'closing the control closes the hands and their pointer eyes');
});

test('BleHands with a lock screen helper: lock state and unlock go through it, and it is closed each time', async () => {
    const events: string[] = [];
    const lent = { isLocked: async () => { events.push('isLocked'); return true; } } as unknown as Hands;
    const { remote } = fakeBle([], async () => {
        events.push('open');
        return { hands: lent, close: async () => { events.push('close'); } };
    });
    const hands: Hands = remote.hands;
    assert.deepEqual(hands.can, { buttons: false, lockState: true, unlock: true });
    assert.equal(await hands.isLocked(), true);
    assert.deepEqual(events, ['open', 'isLocked', 'close']);
    assert.equal(await remote.isLocked('ble-phone'), true);

    events.length = 0;
    await assert.rejects(hands.withLockScreenHands!(async () => { throw new Error('boom'); }), /boom/);
    assert.deepEqual(events, ['open', 'close'], 'closed when the work fails too');

    const broken = fakeBle([], async () => { throw new Error('no tunnel'); });
    await assert.rejects(broken.remote.hands.isLocked(), /Could not open the lock screen helper: no tunnel/);
});

test('WdaHands.goHome uses the homescreen route, not the Home button press', async () => {
    const { sent, fetchImpl } = fakeWda('S1');
    const hands: Hands = new WdaHands(new WdaClient({ wdaUrl: 'http://127.0.0.1:8310/', mjpegUrl: 'http://127.0.0.1:9310', fetchImpl }), 'udid-1');
    await hands.goHome();
    assert.deepEqual(calls(sent), ['POST /wda/homescreen'], 'not /wda/pressButton, which does nothing inside an app');
});

test('WdaHands.button(lock) presses a second time in the same session when the first press did not lock', async () => {
    const sent: string[] = [];
    let checks = 0;
    const fetchImpl = (async (url: string, init?: RequestInit) => {
        const path = new URL(url).pathname;
        sent.push(`${init?.method ?? 'GET'} ${path}`);
        if (path === '/status') return Response.json({ value: {}, sessionId: 'S1' });
        // The first press is dropped: locked only after the second one.
        if (path === '/wda/locked') { checks += 1; return Response.json({ value: checks > 6 }); }
        return Response.json({ value: null });
    }) as typeof fetch;
    const hands = new WdaHands(new WdaClient({ wdaUrl: 'http://127.0.0.1:8310/', mjpegUrl: 'http://127.0.0.1:9310', fetchImpl }), 'udid-1');
    await hands.button('lock');
    assert.equal(sent.filter((call) => call === 'POST /session/S1/wda/performIoHidEvent').length, 2);
    assert.equal(sent.filter((call) => call === 'GET /status').length, 1, 'one session for both presses');
    assert.equal(checks, 7);
});
