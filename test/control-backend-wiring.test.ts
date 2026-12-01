import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// What keeps WebDriverAgent away from a phone that is driven another way ("hands": "coredevice" or "ble"):
// the WDA-only tools refuse it, wda-service never launches or probes WDA on it, the identity check says so,
// and the WDA build and launch commands skip it. (Which hands and eyes a phone gets: open-phone.test.ts.)

// registry.ts reads DEVICES_CONFIG_PATH once, at first import: one temp file for every test here.
const configPath = path.join(await mkdtemp(path.join(os.tmpdir(), 'pf-backend-')), 'devices.json');
process.env.DEVICES_CONFIG_PATH = configPath;

const { requireWdaBackend } = await import('../src/devices/require-wda.js');
const { DeviceConnectionManager, COREDEVICE_READY_MESSAGE } = await import('../src/devices/connection-manager.js');
const { serviceVerdict } = await import('../src/devices/verify-wda.js');
const { resolveBuildTargets, resolveTargetUdid } = await import('../src/devices/wda/target-device.js');

const WDA_PHONE = { name: 'XR', udid: 'wda-1', wdaLocalPort: 8310, mjpegLocalPort: 9310, pluginData: {} };
const CD_PHONE = { name: 'SE3', udid: 'cd-1', controlBackend: 'coredevice' as const, passcode: '123456', pluginData: {} };

test('requireWdaBackend refuses CoreDevice phones (frame-check, TikTok media import)', () => {
    assert.doesNotThrow(() => requireWdaBackend(WDA_PHONE, 'frame-check'));
    assert.throws(() => requireWdaBackend({ udid: 'ble-1', hands: 'ble' }, 'frame-check'), /ble-1 is driven over BLE \("hands": "ble" in devices.json\)/);
    assert.doesNotThrow(() => requireWdaBackend(undefined, 'frame-check'));
    assert.throws(() => requireWdaBackend(CD_PHONE, 'frame-check (WDA /screenshot vs MJPEG)'),
        /frame-check \(WDA \/screenshot vs MJPEG\) needs WebDriverAgent, but cd-1 is driven over CoreDevice/);
});

function fakeChild(spawned: string[], killed: string[], udid: string) {
    const handlers: Record<string, Array<(...args: unknown[]) => void>> = {};
    const child = {
        exitCode: null as number | null, killed: false, stdout: null, stderr: null,
        once(event: string, callback: (...args: unknown[]) => void) { (handlers[event] ??= []).push(callback); },
        kill() {
            child.killed = true; child.exitCode = 0; killed.push(udid);
            setImmediate(() => handlers.exit?.forEach((fn) => fn(0, null)));
        },
    };
    spawned.push(udid);
    return child as unknown as import('node:child_process').ChildProcess;
}

test('the WDA service never launches or health-checks WDA for a CoreDevice phone', async () => {
    let devices: object[] = [WDA_PHONE, CD_PHONE];
    let connected = ['wda-1', 'cd-1'];
    const spawned: string[] = [];
    const killed: string[] = [];
    const probed: string[] = [];
    const manager = new DeviceConnectionManager({
        loadDevices: async () => devices as never,
        connectedUdids: async () => connected,
        endpointReady: async (url) => { probed.push(url); return false; },
        spawnSupervisor: (device) => fakeChild(spawned, killed, device.udid),
        now: () => 0,
    });

    await manager.reconcile();
    assert.deepEqual(spawned, ['wda-1'], 'no WDA supervisor for the CoreDevice phone');
    assert.deepEqual(probed, ['http://127.0.0.1:8310/status'], 'only the WDA phone\'s port is probed');
    const core = manager.status('cd-1')!;
    assert.equal(core.physical, 'connected');
    assert.equal(core.wda, 'ready');
    assert.equal(core.controlBackend, 'coredevice');
    assert.equal(core.message, COREDEVICE_READY_MESSAGE);
    assert.equal(manager.status('wda-1')!.controlBackend, undefined);

    await manager.reconnect('cd-1');
    assert.deepEqual(spawned, ['wda-1'], 'reconnect does not start WDA on it either');

    connected = ['wda-1'];
    await manager.reconcile();
    assert.equal(manager.status('cd-1')!.wda, 'disconnected');
    assert.equal(manager.status('cd-1')!.physical, 'disconnected');

    // Switching a WDA phone to CoreDevice stops its WDA.
    devices = [{ ...WDA_PHONE, controlBackend: 'coredevice' }, CD_PHONE];
    await manager.reconcile();
    assert.deepEqual(killed, ['wda-1']);
    assert.equal(manager.status('wda-1')!.wda, 'ready');
    assert.equal(manager.status('wda-1')!.controlBackend, 'coredevice');
    await manager.close();
});

test('a WDA identity check on a CoreDevice phone says it has no WDA', () => {
    const verdict = serviceVerdict('cd-1', 'http://127.0.0.1:8100', {
        kind: 'status',
        status: { udid: 'cd-1', physical: 'connected', wda: 'ready', managed: true, message: COREDEVICE_READY_MESSAGE, retryCount: 0, updatedAt: '', controlBackend: 'coredevice' },
    });
    assert.ok('problem' in verdict && /has no WDA: it is driven over CoreDevice/.test(verdict.problem));
});

test('WDA build and launch commands skip or refuse CoreDevice phones', async () => {
    const loadRegistered = async () => [
        { udid: 'wda-1', name: 'XR' },
        { udid: 'cd-1', name: 'SE3', controlBackend: 'coredevice' as const },
        // The field's new name is read the same way.
        { udid: 'ble-1', name: '11 Pro Max', hands: 'ble' as const },
    ];
    assert.equal(await resolveTargetUdid({ argv: [], env: {}, loadRegistered, loadConnected: async () => [] }), 'wda-1',
        'the only WDA phone is the default target');
    await assert.rejects(resolveTargetUdid({ argv: ['--udid', 'cd-1'], env: {}, loadRegistered, loadConnected: async () => [] }),
        /driven over CoreDevice .* never runs WDA/);
    await assert.rejects(resolveTargetUdid({ argv: [], env: { IOS_UDID: 'cd-1' }, loadRegistered, loadConnected: async () => [] }),
        /never runs WDA/);
    assert.deepEqual(await resolveBuildTargets({ argv: ['--all'], env: {}, loadRegistered }), ['wda-1']);
    await assert.rejects(resolveTargetUdid({ argv: ['--udid', 'ble-1'], env: {}, loadRegistered, loadConnected: async () => [] }),
        /driven over ble .* never runs WDA/);
    // A plugged-in CoreDevice phone is not picked as "the only connected iPhone".
    const onlyCore = async () => [{ udid: 'cd-1', name: 'SE3', controlBackend: 'coredevice' as const }];
    assert.equal(await resolveTargetUdid({ argv: [], env: {}, loadRegistered: onlyCore, loadConnected: async () => ['cd-1', 'other'] }), 'other');
});
