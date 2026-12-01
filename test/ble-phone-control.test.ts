// The scripts' per-phone control (phoneControlForDevice, src/devices/phone-control-factory.ts) on BLE phones:
// BleRemoteControl + devicectl apps, never a WDA client, no unlock attempt.

import assert from 'node:assert/strict';
import test from 'node:test';

import { BleRemoteControl, DevicectlAppSession } from '../src/devices/ble/ble-remote.js';
import type { DevicectlCommand } from '../src/devices/apps/devicectl.js';
import { phoneControlForDevice } from '../src/devices/phone-control-factory.js';
import type { Eyes } from '../src/devices/phone.js';
import type { RegisteredDevice } from '../src/devices/registry.js';
import { AppState, WdaRemoteControl } from '../src/devices/wda-remote.js';

const BLE_UDID = 'ble-phone';

const bleDevice: RegisteredDevice = {
    name: 'BLE phone', udid: BLE_UDID, controlBackend: 'ble', bleSerialPort: '/dev/null-ble',
} as RegisteredDevice;

function fakeBle(commands: DevicectlCommand[], logs: string[] = []): BleRemoteControl {
    let running = false;
    const capture: Eyes = { frame: async () => Buffer.from(''), lossless: async () => Buffer.from(''), close: async () => undefined };
    return new BleRemoteControl({
        lockScreenHelper: null,
        udid: BLE_UDID,
        screen: { screenSize: { width: 414, height: 896 }, scale: 3 },
        idleCloseMs: 0,
        openLink: async () => { throw new Error('no link in this test'); },
        pointerEyes: capture,
        eyes: capture,
        devicectl: async (command) => {
            commands.push(command);
            // `device info apps` / `device info processes`: TikTok is installed; it runs after a launch, until terminated.
            if (command.args.includes('apps')) {
                return { stdout: JSON.stringify({ result: { apps: [{ bundleIdentifier: 'com.zhiliaoapp.musically', url: 'file:///private/var/containers/Bundle/Application/X/TikTok.app/' }] } }) };
            }
            if (command.args.includes('processes')) {
                const runningProcesses = running ? [{ processIdentifier: 42, executable: 'file:///private/var/containers/Bundle/Application/X/TikTok.app/TikTok' }] : [];
                return { stdout: JSON.stringify({ result: { runningProcesses } }) };
            }
            running = command.args.includes('launch');
            return { stdout: '{}' };
        },
        log: (message) => logs.push(message),
    });
}

test('unregistered phone keeps the WDA path (as before)', () => {
    const remote = phoneControlForDevice(undefined, 'unknown', { wda: { wdaUrl: 'http://127.0.0.1:8100' } });
    assert.ok(remote instanceof WdaRemoteControl);
});

test('BLE phone without a lock screen helper: BleRemoteControl, no WDA client, no unlock attempt', async () => {
    const logs: string[] = [];
    const remote = phoneControlForDevice(bleDevice, BLE_UDID, {
        wda: { wdaUrl: 'http://127.0.0.1:8100' },
        createBle: () => fakeBle([], logs),
    });
    assert.ok(remote instanceof BleRemoteControl);
    await remote.unlock(BLE_UDID);
    assert.match(logs.join('\n'), /unlocked \(by hand\)/);
    await assert.rejects(remote.unlock('other-phone'), /not configured for this device/);
    await assert.rejects(remote.lock(BLE_UDID), /lock it by hand/);
});

test('BLE phone: the default factory reads the devices.json BLE fields', () => {
    const remote = phoneControlForDevice(bleDevice, BLE_UDID);
    assert.ok(remote instanceof BleRemoteControl);
    assert.equal(remote.deviceUdid, BLE_UDID);
    void remote.close();
});

test('BLE phone: app sessions over devicectl (cold launch / attach, close terminates only a launched app)', async () => {
    const commands: DevicectlCommand[] = [];
    const remote = fakeBle(commands);

    const launched = await remote.openApp(BLE_UDID, 'com.zhiliaoapp.musically', { launch: true });
    assert.ok(launched instanceof DevicectlAppSession);
    assert.equal(await launched.isAlive(), true);
    assert.ok(commands[0]!.args.includes('--terminate-existing'), 'cold launch terminates a running copy first');
    assert.ok(commands[0]!.args.includes('com.zhiliaoapp.musically'));
    assert.equal(await remote.appState(BLE_UDID, 'com.zhiliaoapp.musically'), AppState.runningForeground);

    await launched.activate();
    const activate = commands.filter((c) => c.args.includes('launch')).at(-1)!;
    assert.ok(!activate.args.includes('--terminate-existing'), 'activate brings it to the front');

    const n = commands.length;
    await launched.close();
    assert.equal(await launched.isAlive(), false);
    assert.ok(commands.slice(n).some((c) => c.args.includes('terminate')), 'launch: true closes the app at the end');
    const m = commands.length;
    await launched.close();
    assert.equal(commands.length, m, 'close runs once');

    commands.length = 0;
    const attached = await remote.openApp(BLE_UDID, 'com.zhiliaoapp.musically', { launch: false });
    assert.ok(!commands[0]!.args.includes('--terminate-existing'), 'attach does not relaunch');
    await attached.close();
    assert.equal(commands.length, 1, 'attach leaves the app open at the end');

    await assert.rejects(remote.openApp('other-phone', 'com.zhiliaoapp.musically', { launch: true }), /not configured for this device/);
});
