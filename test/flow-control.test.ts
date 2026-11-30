// The scripts' per-phone control (src/devices/flow-control.ts): WDA phones send exactly the WDA requests they sent
// before (same client options, same unlock, same app session), BLE phones get BleRemoteControl + devicectl apps.

import assert from 'node:assert/strict';
import test from 'node:test';

import { BleRemoteControl, type FrameGrabber } from '../src/devices/ble/ble-remote.js';
import type { DevicectlCommand } from '../src/devices/devicectl.js';
import { DevicectlAppSession, isBleRemote, openFlowApp, openFlowRemote, unlockPhone } from '../src/devices/flow-control.js';
import type { RegisteredDevice } from '../src/devices/registry.js';
import { openAppSession, WdaAppSession } from '../src/devices/wda-app-session.js';
import { WdaRemoteControl } from '../src/devices/wda-remote.js';

const WDA_UDID = 'wda-phone';
const BLE_UDID = 'ble-phone';

const wdaDevice: RegisteredDevice = { name: 'WDA phone', udid: WDA_UDID, wdaLocalPort: 8310, mjpegLocalPort: 9310 } as RegisteredDevice;
const bleDevice: RegisteredDevice = {
    name: 'BLE phone', udid: BLE_UDID, controlBackend: 'ble', bleSerialPort: '/dev/null-ble',
} as RegisteredDevice;

/** A WDA client whose HTTP calls are recorded (the phone answers: unlocked). */
function recordingWda(log: string[]): (options: ConstructorParameters<typeof WdaRemoteControl>[0]) => WdaRemoteControl {
    return (options) => new WdaRemoteControl({
        ...options,
        dvt: false,
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
            const url = String(input);
            log.push(`${init?.method ?? 'GET'} ${url}${init?.body ? ` ${String(init.body)}` : ''}`);
            if (url.endsWith('/wda/locked')) return Response.json({ value: false });
            if (url.endsWith('/session') && init?.method === 'POST') return Response.json({ value: { sessionId: 'S1' }, sessionId: 'S1' });
            return Response.json({ value: null });
        }) as typeof fetch,
    });
}

function fakeBle(commands: DevicectlCommand[]): BleRemoteControl {
    const capture: FrameGrabber = { grab: async () => Buffer.from(''), close: () => undefined };
    return new BleRemoteControl({
        udid: BLE_UDID,
        screen: { screenSize: { width: 414, height: 896 }, scale: 3 },
        idleCloseMs: 0,
        openLink: async () => { throw new Error('no link in this test'); },
        pointerCapture: capture,
        cleanCapture: capture,
        devicectl: async (command) => {
            commands.push(command);
            // `device info apps` / `device info processes` for terminateApp: one running TikTok process.
            if (command.args.includes('apps')) {
                return { stdout: JSON.stringify({ result: { apps: [{ bundleIdentifier: 'com.zhiliaoapp.musically', url: 'file:///private/var/containers/Bundle/Application/X/TikTok.app/' }] } }) };
            }
            if (command.args.includes('processes')) {
                return { stdout: JSON.stringify({ result: { runningProcesses: [{ processIdentifier: 42, executable: 'file:///private/var/containers/Bundle/Application/X/TikTok.app/TikTok' }] } }) };
            }
            return { stdout: '{}' };
        },
        log: () => undefined,
    });
}

test('WDA phone: the client is built from exactly the options the script passes', () => {
    const seen: unknown[] = [];
    const options = { deviceUdid: WDA_UDID, wdaUrl: 'http://127.0.0.1:8310', passcodeKeypadLayout: undefined };
    const remote = openFlowRemote(wdaDevice, options, {
        createWda: (o) => { seen.push(o); return new WdaRemoteControl(o); },
        createBle: () => { throw new Error('must not build a BLE client for a WDA phone'); },
    });
    assert.ok(remote instanceof WdaRemoteControl);
    assert.equal(isBleRemote(remote), false);
    assert.deepEqual(seen, [options]);
    // Default factory: a plain WdaRemoteControl with those options.
    const plain = openFlowRemote(wdaDevice, options);
    assert.ok(plain instanceof WdaRemoteControl);
    assert.equal(plain.wdaUrl, 'http://127.0.0.1:8310');
    assert.equal(plain.deviceUdid, WDA_UDID);
});

test('unregistered phone keeps the WDA path (as before)', () => {
    const remote = openFlowRemote(undefined, { deviceUdid: 'unknown', wdaUrl: 'http://127.0.0.1:8100' });
    assert.ok(remote instanceof WdaRemoteControl);
});

test('WDA phone: unlock + app session send the same WDA requests as the old direct calls', async () => {
    for (const launch of [true, false]) {
        const options = { deviceUdid: WDA_UDID, wdaUrl: 'http://127.0.0.1:8310', passcode: '1234' };
        const before: string[] = [];
        const old = recordingWda(before)(options);
        await old.unlock(WDA_UDID);
        await openAppSession(old, WDA_UDID, 'com.zhiliaoapp.musically', { launch });
        await old.deleteSession('S1');

        const after: string[] = [];
        const remote = openFlowRemote(wdaDevice, options, { createWda: recordingWda(after) });
        await unlockPhone(remote, WDA_UDID, () => undefined);
        const app = await openFlowApp(remote, WDA_UDID, 'com.zhiliaoapp.musically', { launch });
        assert.ok(app instanceof WdaAppSession);
        assert.equal(app.bundleId, 'com.zhiliaoapp.musically');
        await app.close();

        assert.deepEqual(after, before);
        assert.ok(after.some((line) => line.includes('/wda/locked')));
        assert.ok(after.some((line) => line.startsWith('POST http://127.0.0.1:8310/session ')));
        assert.ok(after.some((line) => line.startsWith('DELETE http://127.0.0.1:8310/session/S1')));
    }
});

test('BLE phone: BleRemoteControl, no WDA client, no unlock attempt', async () => {
    const remote = openFlowRemote(bleDevice, { deviceUdid: BLE_UDID, wdaUrl: 'http://127.0.0.1:8100' }, {
        createWda: () => { throw new Error('must not build a WDA client for a BLE phone'); },
        createBle: () => fakeBle([]),
    });
    assert.ok(remote instanceof BleRemoteControl);
    assert.ok(isBleRemote(remote));
    const logs: string[] = [];
    await unlockPhone(remote, BLE_UDID, (m) => logs.push(m));
    assert.match(logs.join('\n'), /unlocked \(by hand\)/);
    await assert.rejects(unlockPhone(remote, 'other-phone', () => undefined), /not configured for this device/);
});

test('BLE phone: the default factory reads the devices.json BLE fields', () => {
    const remote = openFlowRemote(bleDevice, { deviceUdid: BLE_UDID });
    assert.ok(remote instanceof BleRemoteControl);
    assert.equal(remote.deviceUdid, BLE_UDID);
    void remote.close();
});

test('BLE phone: app sessions over devicectl (cold launch / attach, close terminates only a launched app)', async () => {
    const commands: DevicectlCommand[] = [];
    const remote = fakeBle(commands);

    const launched = await openFlowApp(remote, BLE_UDID, 'com.zhiliaoapp.musically', { launch: true });
    assert.ok(launched instanceof DevicectlAppSession);
    assert.equal(await launched.isAlive(), true);
    assert.ok(commands[0]!.args.includes('--terminate-existing'), 'cold launch terminates a running copy first');
    assert.ok(commands[0]!.args.includes('com.zhiliaoapp.musically'));

    await launched.activate();
    assert.ok(!commands[1]!.args.includes('--terminate-existing'), 'activate brings it to the front');

    const n = commands.length;
    await launched.close();
    assert.equal(await launched.isAlive(), false);
    assert.ok(commands.slice(n).some((c) => c.args.includes('terminate')), 'launch: true closes the app at the end');
    const m = commands.length;
    await launched.close();
    assert.equal(commands.length, m, 'close runs once');

    commands.length = 0;
    const attached = await openFlowApp(remote, BLE_UDID, 'com.zhiliaoapp.musically', { launch: false });
    assert.ok(!commands[0]!.args.includes('--terminate-existing'), 'attach does not relaunch');
    await attached.close();
    assert.equal(commands.length, 1, 'attach leaves the app open at the end');

    await assert.rejects(openFlowApp(remote, 'other-phone', 'com.zhiliaoapp.musically', { launch: true }), /not configured for this device/);
});
