// Brain code on a Phone (step 7 of docs/hands-eyes-brain-plan.md): the agent
// session's connect, the MCP tools, the phone pool of the dashboard, the
// plugin automation and the trace labels, all on the fake Phone of
// test/fake-phone.ts. No backend is named here.

import assert from 'node:assert/strict';
import test from 'node:test';

import { frameRecord, frameSource } from '../src/agent/dataset.js';
import { typeOnPhone, unlockPhoneTool } from '../src/agent/phone-tools.js';
import { connectApp, disconnectApp, lockAfterFailedStart, frameSourceLabel, sessionFrames, withBenchOverrides, withControlBackend } from '../src/agent/session.js';
import type { OpenPhoneOptions } from '../src/devices/open-phone.js';
import type { Hands } from '../src/devices/phone.js';
import { PhonePool, phoneRemote, REVERIFY_AFTER_MS } from '../src/devices/phone-pool.js';
import { controlBackendOf, type RegisteredDevice } from '../src/devices/registry.js';
import { performAction } from '../src/devices/skills/actions.js';
import { deviceAutomation } from '../src/scheduler/executor.js';
import { touchOf, unlockPhone } from '../src/tiktok/actions.js';
import { fakePhone, type FakePhone } from './fake-phone.js';

const DEVICE: RegisteredDevice = { name: 'Phone', udid: 'udid-1', pluginData: {} };
const quiet = async <T>(run: () => Promise<T>): Promise<T> => {
    const log = console.log;
    console.log = () => undefined;
    try { return await run(); } finally { console.log = log; }
};

test('connectApp opens the phone, unlocks it, opens the app, and hands out a context built on the Phone', async () => {
    const phone = fakePhone({ device: DEVICE, locked: true, frame: () => Buffer.from('frame') });
    const context = await quiet(() => connectApp(DEVICE, 'com.example.app', { launch: false, open: async () => phone }));
    assert.deepEqual(phone.calls, ['unlock', 'openApp com.example.app']);
    assert.equal(phone.state.locked, false);
    assert.equal(context.phone, phone);
    assert.equal(context.device, DEVICE);
    assert.deepEqual([context.scale, context.window], [2, { width: 414, height: 896 }]);
    assert.equal((await context.screenshot()).toString(), 'frame');
    await context.touch.perform([{ type: 'pointerDown', button: 0 }]);
    assert.deepEqual(phone.performed, [[{ type: 'pointerDown', button: 0 }]]);
    await disconnectApp(context);
    assert.deepEqual(phone.calls.slice(-2), ['app.close com.example.app', 'close']);
});

test('disconnectApp with lock closes the app, locks the screen, then releases the phone; only when the farm can unlock it again', async () => {
    const phone = fakePhone({ device: DEVICE });
    const context = await quiet(() => connectApp(DEVICE, 'com.example.app', { launch: true, open: async () => phone }));
    await quiet(() => disconnectApp(context, { lock: true }));
    assert.deepEqual(phone.calls.slice(-3), ['app.close com.example.app', 'lock', 'close']);
    assert.equal(phone.state.locked, true);

    const byHand = fakePhone({ device: DEVICE, can: { unlock: false } });
    const handContext = await quiet(() => connectApp(DEVICE, 'com.example.app', { launch: true, open: async () => byHand }));
    await quiet(() => disconnectApp(handContext, { lock: true }));
    assert.ok(!byHand.calls.includes('lock'), 'a phone the farm cannot unlock stays unlocked');

    // BLE: no buttons of its own, but it lends CoreDevice hands for the lock screen, so it is locked too.
    const ble = fakePhone({
        device: DEVICE,
        can: { buttons: false },
        hands: { withLockScreenHands: async <T>(fn: (hands: Hands) => Promise<T>) => fn(undefined as unknown as Hands) },
    });
    const bleContext = await quiet(() => connectApp(DEVICE, 'com.example.app', { launch: true, open: async () => ble }));
    await quiet(() => disconnectApp(bleContext, { lock: true }));
    assert.ok(ble.calls.includes('lock'), 'a BLE phone is locked through its lent lock screen hands');

    const stuck = fakePhone({ device: DEVICE, lock: async () => { throw new Error('side button ignored'); } });
    const stuckContext = await quiet(() => connectApp(DEVICE, 'com.example.app', { launch: true, open: async () => stuck }));
    await quiet(() => disconnectApp(stuckContext, { lock: true }));
    assert.equal(stuck.state.closed, 1, 'a failed lock still releases the phone');
});

test('lockAfterFailedStart opens the phone, locks it and releases it; it never throws', async () => {
    const phone = fakePhone({ device: DEVICE });
    await quiet(() => lockAfterFailedStart(DEVICE, async () => phone));
    assert.deepEqual(phone.calls.slice(-2), ['lock', 'close']);

    const byHand = fakePhone({ device: DEVICE, can: { unlock: false } });
    await quiet(() => lockAfterFailedStart(DEVICE, async () => byHand));
    assert.ok(!byHand.calls.includes('lock'), 'a phone the farm cannot unlock stays unlocked');
    assert.equal(byHand.state.closed, 1);

    await quiet(() => lockAfterFailedStart(DEVICE, async () => { throw new Error('phone not found'); }));
});

test('connectApp asks the hands whether the phone can be unlocked, and releases the phone when the app does not open', async () => {
    const byHand = fakePhone({ device: DEVICE, can: { unlock: false } });
    await quiet(() => connectApp(DEVICE, 'com.example.app', { launch: false, open: async () => byHand }));
    assert.deepEqual(byHand.calls, ['openApp com.example.app'], 'no unlock on hands that cannot');

    const broken = fakePhone({ device: DEVICE, hands: { openApp: async () => { throw new Error('no such app'); } } });
    await assert.rejects(quiet(() => connectApp(DEVICE, 'com.example.app', { launch: false, open: async () => broken })), /no such app/);
    assert.equal(broken.state.closed, 1);
});

test('unlockPhone and touchOf are the flows\' shared start: unlock when the hands can, taps through hands.perform', async () => {
    const lines: string[] = [];
    const cannot = fakePhone({ can: { unlock: false } });
    await unlockPhone(cannot, (line) => lines.push(line));
    assert.deepEqual(cannot.calls, []);
    assert.match(lines[0]!, /must already be unlocked/);
    const can = fakePhone({ locked: true });
    await unlockPhone(can);
    assert.deepEqual(can.calls, ['unlock']);
    await touchOf(can).perform([{ type: 'pause', duration: 1 }]);
    assert.equal(can.performed.length, 1);
});

test('the trace labels a run by its eyes: mjpeg (WDA), dvt (BLE, WDA with DVT eyes), coredevice (helper)', () => {
    assert.deepEqual([frameSourceLabel('wda'), frameSourceLabel('dvt'), frameSourceLabel('helper')], ['mjpeg', 'dvt', 'coredevice']);
    const wda = sessionFrames({ eyesKind: 'wda', backend: 'wda' });
    assert.deepEqual([wda.source, wda.eyes, wda.hands, typeof wda.quality], ['mjpeg', 'wda', 'wda', 'number']);
    // A BLE run was labelled mjpeg before step 7.
    assert.deepEqual(sessionFrames({ eyesKind: 'dvt', backend: 'ble' }), { source: 'dvt', eyes: 'dvt', hands: 'ble' });
    assert.deepEqual(sessionFrames({ eyesKind: 'helper', backend: 'coredevice' }), { source: 'coredevice', eyes: 'helper', hands: 'coredevice' });
});

test('a dataset frame names its source; old rows (no eyes given) read as before', () => {
    assert.equal(frameSource('jpg'), 'mjpeg');
    assert.equal(frameSource('png'), 'screenshot');
    assert.equal(frameSource('png', 'wda'), 'screenshot');
    assert.equal(frameSource('png', 'dvt'), 'dvt');
    assert.equal(frameSource('png', 'helper'), 'coredevice');
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    assert.equal(frameRecord(png, '0001', { width: 1, height: 1, scale: 3, grabMs: 900, capturedAt: 0, eyes: 'dvt' }).source, 'dvt');
});

test('the bench\'s forced backend sets hands, the field that wins', () => {
    const onBle: RegisteredDevice = { ...DEVICE, hands: 'ble' };
    const forced = withControlBackend(onBle, 'coredevice');
    assert.equal(forced.hands, 'coredevice');
    assert.equal(controlBackendOf(forced), 'coredevice');
    assert.equal(controlBackendOf(withBenchOverrides(onBle, { controlBackend: 'coredevice' })), 'coredevice');
    assert.equal(onBle.hands, 'ble', 'the entry itself is not changed');
    assert.equal(withControlBackend(onBle, undefined), onBle);
});

// ---- the phone pool (dashboard, MCP tools) ----

function pool(devices: RegisteredDevice[], extra: { env?: NodeJS.ProcessEnv } = {}) {
    const opened: Array<{ device: RegisteredDevice; options: OpenPhoneOptions; phone: FakePhone }> = [];
    const verified: string[] = [];
    let now = 1_000_000;
    const phones = new PhonePool({
        loadDevices: async () => devices,
        verify: async (udid, wdaUrl) => { verified.push(`${udid} ${wdaUrl}`); },
        now: () => now,
        env: extra.env ?? {},
        open: async (device, options) => {
            // What openPhone does on a WDA phone before anything else.
            if (controlBackendOf(device) === 'wda') await options.wda!.verify!(device.udid, 'unused');
            const phone = fakePhone({ device, backend: controlBackendOf(device) });
            opened.push({ device, options, phone });
            return phone;
        },
    });
    return { phones, opened, verified, tick: (ms: number) => { now += ms; } };
}

test('the pool keeps one open Phone per udid and checks a WDA phone\'s identity at most once a minute', async () => {
    const wda: RegisteredDevice = { ...DEVICE, wdaLocalPort: 8310 };
    const { phones, opened, verified, tick } = pool([wda], { env: { WDA_URL: 'http://127.0.0.1:1', MJPEG_URL: 'http://127.0.0.1:2', IOS_PASSCODE: '0000' } });
    const first = await phones.phone('udid-1');
    assert.equal(await phones.phone('udid-1'), first);
    assert.equal(opened.length, 1);
    // WDA_URL names one phone; a process with several ignores it and uses the entry's port.
    assert.deepEqual([opened[0]!.options.env?.WDA_URL, opened[0]!.options.env?.MJPEG_URL, opened[0]!.options.env?.IOS_PASSCODE], [undefined, undefined, '0000']);
    assert.equal(opened[0]!.options.wda?.stream, 'off');
    assert.equal(verified.length, 1, 'checked at open, not again on the next call');
    tick(REVERIFY_AFTER_MS - 1);
    await phones.phone('udid-1');
    assert.equal(verified.length, 1);
    tick(1);
    await phones.phone('udid-1');
    assert.deepEqual(verified.at(-1), 'udid-1 http://127.0.0.1:8310');
    assert.equal(verified.length, 2);

    phones.forget('udid-1');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(opened[0]!.phone.calls.at(-1), 'close');
    assert.notEqual(await phones.phone('udid-1'), first, 'opened again from devices.json');
    await phones.close();
    assert.equal(opened[1]!.phone.state.closed, 1);
});

test('the pool never checks WDA for a phone with other hands, refuses an unregistered phone, and retries a failed open', async () => {
    const ble: RegisteredDevice = { ...DEVICE, udid: 'ble-1', hands: 'ble' };
    const { phones, verified, tick } = pool([ble]);
    await phones.phone('ble-1');
    tick(10 * REVERIFY_AFTER_MS);
    await phones.phone('ble-1');
    assert.deepEqual(verified, []);
    await assert.rejects(phones.phone('nobody'), /not configured for this device/);

    let attempts = 0;
    const flaky = new PhonePool({
        loadDevices: async () => [ble],
        open: async (device) => {
            attempts += 1;
            if (attempts === 1) throw new Error('cable out');
            return fakePhone({ device });
        },
    });
    await assert.rejects(flaky.phone('ble-1'), /cable out/);
    assert.equal((await flaky.phone('ble-1')).udid, 'ble-1');
});

test('the plugin-facing remote is a few calls by udid on the pool\'s phones', async () => {
    const { phones, opened } = pool([{ ...DEVICE, hands: 'coredevice' }]);
    const remote = phoneRemote(phones);
    assert.deepEqual(await remote.getScreenInfo('udid-1'), { screenSize: { width: 414, height: 896 }, scale: 2 });
    await remote.captureScreen('udid-1');
    await remote.getScreenshot('udid-1');
    assert.equal(await remote.isLocked('udid-1'), false);
    await remote.performAction('udid-1', { type: 'tap', x: 10, y: 20 });
    await remote.performAction('udid-1', { type: 'home' });
    const phone = opened[0]!.phone;
    assert.deepEqual(phone.calls, ['frame', 'lossless', 'isLocked', 'perform', 'goHome']);
    remote.forget('udid-1');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(phone.state.closed, 1);
});

// ---- one RemoteAction on a Phone ----

test('performAction plans taps and swipes for the hands and maps the other actions to hands and skills', async () => {
    const phone = fakePhone({ locked: true });
    await performAction(phone, { type: 'tap', x: 100, y: 200 });
    assert.deepEqual(phone.performed[0]![0], { type: 'pointerMove', duration: 0, x: 100, y: 200 });
    await performAction(phone, { type: 'swipe', startX: 100, startY: 700, endX: 100, endY: 200, durationMs: 300 });
    assert.deepEqual(phone.performed[1]!.at(-2), { type: 'pointerMove', duration: 300, x: 100, y: 200 });
    await assert.rejects(performAction(phone, { type: 'tap', x: 9999, y: 1 }), /outside the device screen/);
    phone.calls.length = 0;
    await performAction(phone, { type: 'wake' });
    await performAction(phone, { type: 'unlock' });
    await performAction(phone, { type: 'wake' });
    await performAction(phone, { type: 'home' });
    await performAction(phone, { type: 'volumeUp' });
    await performAction(phone, { type: 'type', text: 'salut', x: 5, y: 6 });
    await performAction(phone, { type: 'lock' });
    // Reaching the Home Screen is goHome, never the bare Home button (which only wakes a locked phone).
    assert.deepEqual(phone.calls, ['isLocked', 'button home', 'unlock', 'isLocked', 'goHome', 'button volumeUp', 'typeText', 'lock']);
    assert.deepEqual(phone.typed, [{ text: 'salut', field: { x: 5, y: 6 } }]);
});

// ---- the MCP tools without an app session ----

test('unlock_phone works on any phone whose hands can unlock (a BLE phone too) and refuses only when they cannot', async () => {
    const ble = fakePhone({ device: { ...DEVICE, hands: 'ble' }, backend: 'ble', eyesKind: 'dvt', locked: true });
    let now = 0;
    const unlocked = await unlockPhoneTool({ phone: async () => ble }, DEVICE, () => (now += 4300));
    assert.deepEqual(unlocked, { ok: true, text: 'Unlocked Phone in 4.3s' });
    assert.equal(ble.state.locked, false);
    assert.deepEqual(await unlockPhoneTool({ phone: async () => ble }, DEVICE), { ok: true, text: 'Phone is already unlocked' });

    const byHand = fakePhone({ can: { unlock: false }, locked: true });
    const refused = await unlockPhoneTool({ phone: async () => byHand }, DEVICE);
    assert.equal(refused.ok, false);
    assert.match(refused.text, /unlock it by hand/);
    assert.deepEqual(byHand.calls, [], 'nothing was tried');
});

test('type_text types through the phone\'s typing skill', async () => {
    const phone = fakePhone();
    const asked: string[] = [];
    const report = await typeOnPhone({ phone: async (udid) => { asked.push(udid); return phone; } }, DEVICE, 'trop bien', { field: { x: 1, y: 2 }, wpm: 30 });
    assert.equal(report.text, 'trop bien');
    assert.deepEqual(asked, ['udid-1']);
    assert.deepEqual(phone.typed, [{ text: 'trop bien', field: { x: 1, y: 2 } }]);
});

// ---- what a plugin task gets ----

test('the plugin automation is a small facade on one Phone, opened on first use and closed with the task', async () => {
    const opened: Array<{ options: OpenPhoneOptions; phone: FakePhone }> = [];
    const automation = deviceAutomation({ ...DEVICE, hands: 'coredevice', wdaLocalPort: 8310 }, '123456', async (device, options) => {
        const phone = fakePhone({ device, frame: () => Buffer.from('shot') });
        opened.push({ options, phone });
        return phone;
    });
    assert.equal(opened.length, 0, 'nothing is opened before the first call');
    await automation.tap(10, 20);
    await automation.swipe(100, 700, 100, 200, 300);
    assert.equal((await automation.screenshot()).toString(), 'shot');
    await automation.activateApp('com.example.app');
    await automation.terminateApp('com.example.app');
    assert.equal(opened.length, 1);
    const { options, phone } = opened[0]!;
    assert.equal(options.passcode, '123456');
    assert.deepEqual([options.wda?.wdaUrl, options.wda?.stream], ['http://127.0.0.1:8310', 'off']);
    assert.deepEqual(phone.calls, ['perform', 'perform', 'frame', 'activateApp com.example.app', 'terminateApp com.example.app']);
    // Exact taps and swipes: plugins add their own variation.
    assert.deepEqual(phone.performed[0]![0], { type: 'pointerMove', duration: 0, x: 10, y: 20 });
    await automation.close();
    assert.equal(phone.state.closed, 1);
});
