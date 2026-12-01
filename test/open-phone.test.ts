// openPhone (src/devices/open-phone.ts): the one factory. A devices.json entry in, a Phone out, on fakes:
// which hands and eyes each backend gets, the WDA URL rule, the identity check before anything reaches the
// phone, the MJPEG stream settings of an app session, and what close() releases.

import assert from 'node:assert/strict';
import test from 'node:test';

import sharp from 'sharp';

import { BleHands } from '../src/devices/ble/ble-hands.js';
import type { DeviceHelperHandle, HelperChannel, HelperDeviceInfo, HidButtonAction, HidButtonName, HidFrame, HidTouchResult, KillResult } from '../src/devices/helper/device-helper-link.js';
import { CoreDeviceHands } from '../src/devices/hands/coredevice-hands.js';
import { WdaHands } from '../src/devices/hands/wda-hands.js';
import {
    coreDevicePhoneLeases, openBlePhone, openPhone, openPhoneByUdid, passcodeFor, wdaUrlsFor,
} from '../src/devices/open-phone.js';
import type { Eyes } from '../src/devices/phone.js';
import type { RegisteredDevice } from '../src/devices/registry.js';

const SCREEN = { screenSize: { width: 414, height: 896 }, scale: 2 };

// ---- a fake WDA ----

interface Sent { method: string; url: string; path: string; body: unknown }

/** Records every request and answers like WDA. `log` also gets the identity check, to see the order. */
function fakeWda(log: string[] = []) {
    const sent: Sent[] = [];
    let running: string | undefined;
    let settings: Record<string, unknown> = { mjpegScalingFactor: 50, mjpegServerScreenshotQuality: 25, mjpegServerFramerate: 10, other: 1 };
    const fetchImpl = (async (url: string, init?: RequestInit) => {
        const request: Sent = {
            method: init?.method ?? 'GET', url, path: new URL(url).pathname,
            body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
        };
        sent.push(request);
        log.push(`${request.method} ${request.path}`);
        if (request.path === '/status') return Response.json({ value: { ready: true }, sessionId: running ?? null });
        if (request.path === '/wda/screen') return Response.json({ value: SCREEN });
        if (request.path === '/wda/locked') return Response.json({ value: false });
        if (request.method === 'POST' && request.path === '/session') {
            running = 'NEW';
            return Response.json({ value: { sessionId: 'NEW', capabilities: {} }, sessionId: 'NEW' });
        }
        if (request.path.endsWith('/appium/settings')) {
            if (request.method === 'POST') settings = { ...settings, ...(request.body as { settings: Record<string, unknown> }).settings };
            return Response.json({ value: settings });
        }
        if (request.method === 'DELETE') running = undefined;
        return Response.json({ value: null });
    }) as typeof fetch;
    const verify = async (udid: string, wdaUrl: string) => { log.push(`verify ${udid} ${wdaUrl}`); };
    return { sent, log, fetchImpl, verify, settings: () => settings };
}

const calls = (sent: Sent[]) => sent.map(({ method, path }) => `${method} ${path}`);
const WDA_PHONE: RegisteredDevice = { name: 'XR', udid: 'wda-1', wdaLocalPort: 8310, mjpegLocalPort: 9310, pluginData: {} };

// ---- the WDA URL rule ----

test('wdaUrlsFor: env WDA_URL / MJPEG_URL, then the entry\'s ports, then env WDA_LOCAL_PORT / MJPEG_LOCAL_PORT, then 8100 / 9100', () => {
    const entry = { wdaLocalPort: 8310, mjpegLocalPort: 9310 };
    assert.deepEqual(wdaUrlsFor(entry, { WDA_URL: 'http://10.0.0.1:1', MJPEG_URL: 'http://10.0.0.1:2', WDA_LOCAL_PORT: '7', MJPEG_LOCAL_PORT: '8' }),
        { wdaUrl: 'http://10.0.0.1:1', mjpegUrl: 'http://10.0.0.1:2' });
    assert.deepEqual(wdaUrlsFor(entry, { WDA_LOCAL_PORT: '8500', MJPEG_LOCAL_PORT: '9500' }),
        { wdaUrl: 'http://127.0.0.1:8310', mjpegUrl: 'http://127.0.0.1:9310' });
    assert.deepEqual(wdaUrlsFor({}, { WDA_LOCAL_PORT: '8500', MJPEG_LOCAL_PORT: '9500' }),
        { wdaUrl: 'http://127.0.0.1:8500', mjpegUrl: 'http://127.0.0.1:9500' });
    assert.deepEqual(wdaUrlsFor({}, {}), { wdaUrl: 'http://127.0.0.1:8100', mjpegUrl: 'http://127.0.0.1:9100' });
    // Each URL on its own: WDA_URL does not move the MJPEG URL.
    assert.deepEqual(wdaUrlsFor(entry, { WDA_URL: 'http://10.0.0.1:1' }), { wdaUrl: 'http://10.0.0.1:1', mjpegUrl: 'http://127.0.0.1:9310' });
});

test('passcodeFor: the option, then the entry, then env IOS_PASSCODE', () => {
    assert.equal(passcodeFor({ passcode: '111111' }, { passcode: '222222', env: { IOS_PASSCODE: '333333' } }), '222222');
    assert.equal(passcodeFor({ passcode: '111111' }, { env: { IOS_PASSCODE: '333333' } }), '111111');
    assert.equal(passcodeFor({}, { env: { IOS_PASSCODE: '333333' } }), '333333');
    assert.equal(passcodeFor({}, { env: {} }), undefined);
});

// ---- WDA ----

test('WDA phone: WDA hands and eyes on the entry\'s ports, identity check first, screen read once', async () => {
    const wda = fakeWda();
    const phone = await openPhone(WDA_PHONE, { env: {}, lastFrames: null, wda: { fetchImpl: wda.fetchImpl, verify: wda.verify } });
    assert.equal(phone.backend, 'wda');
    assert.equal(phone.eyesKind, 'wda');
    assert.equal(phone.udid, 'wda-1');
    assert.equal(phone.device, WDA_PHONE);
    assert.ok(phone.hands instanceof WdaHands);
    assert.deepEqual(phone.screen, SCREEN);
    // The check ran before the first request, on the URL the requests then use.
    assert.deepEqual(wda.log, ['verify wda-1 http://127.0.0.1:8310', 'GET /wda/screen']);
    assert.equal(wda.sent[0]!.url, 'http://127.0.0.1:8310/wda/screen');

    // The skills are wired to these eyes, hands and screen: nothing asks for the screen size again.
    assert.deepEqual(await phone.unlock(), { wasLocked: false, steps: [], looks: 0 });
    await assert.rejects(phone.typeText(''), /Enter some text to type/);
    await assert.rejects(phone.typeText('a', { field: { x: 9999, y: 10 } }), /outside the device screen/);
    assert.equal(calls(wda.sent).filter((call) => call === 'GET /wda/screen').length, 1);

    await phone.close();
    await phone.close();
});

test('WDA phone: env WDA_URL wins over the entry\'s port, and the options win over both', async () => {
    const fromEnv = fakeWda();
    await (await openPhone(WDA_PHONE, { env: { WDA_URL: 'http://127.0.0.1:8555' }, lastFrames: null, wda: { fetchImpl: fromEnv.fetchImpl, verify: fromEnv.verify } })).close();
    assert.equal(fromEnv.log[0], 'verify wda-1 http://127.0.0.1:8555');
    assert.equal(fromEnv.sent[0]!.url, 'http://127.0.0.1:8555/wda/screen');

    const fromOption = fakeWda();
    await (await openPhone(WDA_PHONE, {
        env: { WDA_URL: 'http://127.0.0.1:8555' }, lastFrames: null,
        wda: { wdaUrl: 'http://127.0.0.1:8666', fetchImpl: fromOption.fetchImpl, verify: fromOption.verify },
    })).close();
    assert.equal(fromOption.log[0], 'verify wda-1 http://127.0.0.1:8666');
});

test('WDA phone: a failed identity check stops the open before any request', async () => {
    const wda = fakeWda();
    await assert.rejects(openPhone(WDA_PHONE, {
        env: {}, lastFrames: null,
        wda: { fetchImpl: wda.fetchImpl, verify: async () => { throw new Error('WDA at this port is not the one running on wda-1'); } },
    }), /not the one running on wda-1/);
    assert.deepEqual(wda.sent, []);
});

test('WDA phone: an app session sets the MJPEG stream to full resolution and puts the old values back when it closes', async () => {
    const wda = fakeWda();
    const phone = await openPhone(WDA_PHONE, { env: { AGENT_FRAME_QUALITY: '70' }, lastFrames: null, wda: { fetchImpl: wda.fetchImpl, verify: wda.verify } });
    wda.sent.length = 0;

    const app = await phone.hands.openApp('com.example.app', { launch: true });
    // The same requests, in the same order, as connectApp (src/agent/session.ts) sends today.
    assert.deepEqual(calls(wda.sent), [
        'POST /session',
        'POST /session/NEW/appium/settings', // defaultActiveApplication
        'GET /session/NEW/appium/settings', // what to put back
        'POST /session/NEW/appium/settings', // full resolution
    ]);
    assert.deepEqual(wda.sent[3]!.body, { settings: { mjpegScalingFactor: 100, mjpegServerScreenshotQuality: 70, mjpegServerFramerate: 30 } });

    wda.sent.length = 0;
    await app.close();
    assert.deepEqual(calls(wda.sent), ['POST /session/NEW/appium/settings', 'DELETE /session/NEW']);
    assert.deepEqual(wda.sent[0]!.body, { settings: { mjpegScalingFactor: 50, mjpegServerScreenshotQuality: 25, mjpegServerFramerate: 10 } });

    // Nothing is left to put back: closing the phone sends nothing.
    wda.sent.length = 0;
    await phone.close();
    assert.deepEqual(wda.sent, []);
});

test('WDA phone: close() puts the stream settings back when the app session was never closed, once', async () => {
    const wda = fakeWda();
    const phone = await openPhone(WDA_PHONE, { env: {}, lastFrames: null, wda: { fetchImpl: wda.fetchImpl, verify: wda.verify } });
    await phone.hands.openApp('com.example.app', { launch: false });
    assert.equal(wda.settings().mjpegScalingFactor, 100);
    wda.sent.length = 0;
    await Promise.all([phone.close(), phone.close()]);
    await phone.close();
    // Through the session that is still running.
    assert.deepEqual(calls(wda.sent), ['GET /status', 'POST /session/NEW/appium/settings']);
    assert.equal(wda.settings().mjpegScalingFactor, 50);
});

test('WDA phone: stream "now" sets the stream at open and puts it back at close; "off" and eyes "dvt" never touch it', async () => {
    const now = fakeWda();
    const phone = await openPhone(WDA_PHONE, { env: {}, lastFrames: null, wda: { stream: 'now', fetchImpl: now.fetchImpl, verify: now.verify } });
    assert.deepEqual(calls(now.sent), [
        'GET /wda/screen', 'GET /status', 'POST /session', 'GET /session/NEW/appium/settings', 'POST /session/NEW/appium/settings', 'DELETE /session/NEW',
    ]);
    assert.equal(now.settings().mjpegScalingFactor, 100);
    assert.equal(now.settings().mjpegServerScreenshotQuality, 80);
    // An app session opened meanwhile leaves the settings alone.
    now.sent.length = 0;
    await (await phone.hands.openApp('com.example.app', { launch: false })).close();
    assert.deepEqual(calls(now.sent), ['POST /session', 'POST /session/NEW/appium/settings', 'DELETE /session/NEW']);
    await phone.close();
    assert.equal(now.settings().mjpegScalingFactor, 50);

    for (const [device, stream] of [[WDA_PHONE, 'off'], [{ ...WDA_PHONE, eyes: 'dvt' }, 'app']] as const) {
        const wda = fakeWda();
        const quiet = await openPhone(device, { env: {}, lastFrames: null, wda: { stream, fetchImpl: wda.fetchImpl, verify: wda.verify } });
        assert.equal(quiet.eyesKind, device === WDA_PHONE ? 'wda' : 'dvt');
        await (await quiet.hands.openApp('com.example.app', { launch: false })).close();
        await quiet.close();
        assert.deepEqual(calls(wda.sent), ['GET /wda/screen', 'POST /session', 'POST /session/NEW/appium/settings', 'DELETE /session/NEW']);
    }
});

// ---- CoreDevice ----

class FakeLink implements DeviceHelperHandle {
    closed = 0;
    infos = 0;
    screenshots = 0;
    async touch(frames: HidFrame[]): Promise<HidTouchResult> { return { sentMs: [], lateMs: 0, durationMs: frames.at(-1)!.t }; }
    async button(_name: HidButtonName, _action?: HidButtonAction, _holdMs?: number): Promise<void> {}
    async screenshot(): Promise<Buffer> { this.screenshots += 1; return Buffer.from('png'); }
    async lockState(): Promise<{ locked: boolean }> { return { locked: false }; }
    async info(): Promise<HelperDeviceInfo> {
        this.infos += 1;
        return { udid: 'x', productVersion: '27.2.1', productType: 'iPhone14,6', buildVersion: 'X', touchServiceId: 1, display: { pointSize: [375, 667], pointScale: 2 }, open: [] };
    }
    async ping(): Promise<void> {}
    async kill(_bundleId: string): Promise<KillResult> { return { pid: 0, killed: false }; }
    async release(_channels: readonly HelperChannel[]): Promise<HelperChannel[]> { return []; }
    close(): void { this.closed += 1; }
    async stop(): Promise<void> { this.closed += 1; }
}

test('CoreDevice phone: one shared helper per phone, a lease per Phone, stopped when the last one closes', async () => {
    const device: RegisteredDevice = { name: 'SE3', udid: 'open-cd-1', hands: 'coredevice', passcode: '123456', pluginData: {} };
    const links: FakeLink[] = [];
    const options = {
        lastFrames: null,
        coreDevice: { link: () => { const link = new FakeLink(); links.push(link); return link; }, devicectl: async () => ({ stdout: '{}' }) },
        // Never used: a CoreDevice phone has no WDA.
        wda: { verify: async () => { throw new Error('no WDA check on a CoreDevice phone'); } },
    };
    const first = await openPhone(device, options);
    const second = await openPhone(device, options);
    assert.equal(first.backend, 'coredevice');
    assert.equal(first.eyesKind, 'helper');
    assert.ok(first.hands instanceof CoreDeviceHands);
    assert.equal(first.hands, second.hands);
    assert.deepEqual(first.screen, { screenSize: { width: 375, height: 667 }, scale: 2 });
    assert.equal(links.length, 1, 'one helper for both');
    assert.equal(links[0]!.infos, 1, 'the screen size is asked once');
    assert.equal(coreDevicePhoneLeases('open-cd-1'), 2);

    assert.deepEqual(await first.eyes.frame(), Buffer.from('png'));
    assert.deepEqual(await first.unlock(), { wasLocked: false, steps: [], looks: 0 });
    assert.equal(links[0]!.infos, 1);

    await first.close();
    await first.close();
    assert.equal(coreDevicePhoneLeases('open-cd-1'), 1, 'closing twice releases one lease');
    assert.equal(links[0]!.closed, 0);
    assert.deepEqual(await second.eyes.lossless(), Buffer.from('png'));
    await second.close();
    assert.equal(coreDevicePhoneLeases('open-cd-1'), 0);
    assert.equal(links[0]!.closed, 1);

    // The next open builds a new helper.
    const third = await openPhone(device, options);
    assert.equal(links.length, 2);
    await third.close();
    assert.equal(links[1]!.closed, 1);
});

test('CoreDevice phone: a failed open gives its lease back and stops the helper', async () => {
    const device: RegisteredDevice = { name: 'SE3', udid: 'open-cd-2', controlBackend: 'coredevice', pluginData: {} };
    const link = new FakeLink();
    link.info = async () => { throw new Error('helper is gone'); };
    await assert.rejects(openPhone(device, { lastFrames: null, coreDevice: { link: () => link } }), /helper is gone/);
    assert.equal(coreDevicePhoneLeases('open-cd-2'), 0);
    assert.equal(link.closed, 1);
});

// ---- BLE ----

function fakeEyes(image: Buffer = Buffer.from('')) {
    const state = { frames: 0, closed: 0 };
    const eyes: Eyes = {
        frame: async () => { state.frames += 1; return image; },
        lossless: async () => { state.frames += 1; return image; },
        close: async () => { state.closed += 1; },
    };
    return { eyes, state };
}

const BLE_PHONE: RegisteredDevice = {
    name: '11 Pro Max', udid: 'open-ble-1', hands: 'ble', bleSerialPort: '/dev/null-ble', blePointer: { radiusPt: 36.7 }, pluginData: {},
};

test('BLE phone: BLE hands from the entry\'s fields, DVT eyes, the screen read off one frame, close releases both eyes', async () => {
    const png = await sharp({ create: { width: 1242, height: 2688, channels: 3, background: '#000' } }).png().toBuffer();
    const brain = fakeEyes(png);
    const pointer = fakeEyes();
    const phone = await openPhone(BLE_PHONE, {
        ble: {
            eyes: brain.eyes, pointerEyes: pointer.eyes, idleCloseMs: 0,
            openLink: async () => { throw new Error('no link in this test'); },
            devicectl: async () => ({ stdout: '{}' }),
        },
        wda: { verify: async () => { throw new Error('no WDA check on a BLE phone'); } },
    });
    assert.equal(phone.backend, 'ble');
    assert.equal(phone.eyesKind, 'dvt');
    assert.ok(phone.hands instanceof BleHands);
    assert.deepEqual(phone.screen, { screenSize: { width: 414, height: 896 }, scale: 3 });
    assert.equal(brain.state.frames, 1, 'one frame for the screen size');
    assert.deepEqual(await (phone.hands as BleHands).screenInfo(), phone.screen);
    assert.equal(brain.state.frames, 1, 'the hands were given the screen');
    // The lock screen helper of step 5 is there by default (opened only for an unlock or a lock).
    assert.deepEqual(phone.hands.can, { buttons: false, lockState: true, unlock: true });
    assert.equal(typeof phone.hands.withLockScreenHands, 'function');

    await phone.close();
    await phone.close();
    assert.equal(brain.state.closed, 1);
    assert.equal(pointer.state.closed, 1);
});

test('BLE phone: options go to the hands; without a lock screen helper unlock and lock say so', async () => {
    const brain = fakeEyes();
    const phone = await openBlePhone(BLE_PHONE, {
        ble: {
            eyes: brain.eyes, pointerEyes: fakeEyes().eyes, screen: { screenSize: { width: 414, height: 896 }, scale: 3 },
            lockScreenHelper: null, idleCloseMs: 0, policy: { verifyEveryPress: true },
            openLink: async () => { throw new Error('no link in this test'); },
        },
    });
    assert.equal(brain.state.frames, 0, 'a given screen is not read again');
    assert.equal(phone.hands.policy.verifyEveryPress, true);
    assert.equal(phone.hands.can.unlock, false);
    await assert.rejects(phone.unlock(), /cannot be unlocked by the farm/);
    await assert.rejects(phone.lock(), /cannot be locked by the farm/);
    await phone.close();
});

test('BLE phone: a failed open closes the eyes it built', async () => {
    const brain = fakeEyes(Buffer.from('not an image'));
    await assert.rejects(openPhone(BLE_PHONE, { ble: { eyes: brain.eyes, pointerEyes: fakeEyes().eyes } }));
    assert.equal(brain.state.closed, 1);
});

// ---- by udid ----

test('openPhoneByUdid looks the phone up in devices.json and refuses one that is not there', async () => {
    const wda = fakeWda();
    const loadDevices = async () => [WDA_PHONE];
    const phone = await openPhoneByUdid('wda-1', { loadDevices, env: {}, lastFrames: null, wda: { fetchImpl: wda.fetchImpl, verify: wda.verify } });
    assert.equal(phone.device, WDA_PHONE);
    await phone.close();
    await assert.rejects(openPhoneByUdid('nobody', { loadDevices }), /nobody is not registered in devices.json/);
});
