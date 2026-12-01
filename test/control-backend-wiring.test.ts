import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { HidButtonAction, HidButtonName, HidDeviceInfo, HidFrame, HidLinkHandle, HidTouchResult } from '../src/devices/coredevice/hid-link.js';
import type { CoreDeviceRemoteOptions } from '../src/devices/coredevice/coredevice-remote.js';

// registry.ts reads DEVICES_CONFIG_PATH once, at first import: one temp file for every test here.
const configPath = path.join(await mkdtemp(path.join(os.tmpdir(), 'pf-backend-')), 'devices.json');
process.env.DEVICES_CONFIG_PATH = configPath;

const { CoreDeviceRemoteControl } = await import('../src/devices/coredevice/coredevice-remote.js');
const { WdaRemoteControl } = await import('../src/devices/wda-remote.js');
const { BleRemoteControl } = await import('../src/devices/ble/ble-remote.js');
const {
    coreDeviceLeases, phoneControlFor, phoneControlForDevice, requireWdaBackend,
} = await import('../src/devices/phone-control-factory.js');
const { RegistryRemoteControl, RegistryWdaRemoteControl } = await import('../src/devices/registry-remote.js');
const { DeviceConnectionManager, COREDEVICE_READY_MESSAGE } = await import('../src/devices/connection-manager.js');
const { serviceVerdict } = await import('../src/devices/verify-wda.js');
const { resolveBuildTargets, resolveTargetUdid } = await import('../src/devices/wda/target-device.js');

class FakeLink implements HidLinkHandle {
    closed = false;
    screenshots = 0;
    async touch(frames: HidFrame[]): Promise<HidTouchResult> { return { sentMs: [], lateMs: 0, durationMs: frames.at(-1)!.t }; }
    async button(_name: HidButtonName, _action?: HidButtonAction, _holdMs?: number): Promise<void> {}
    async screenshot(): Promise<Buffer> { this.screenshots += 1; return Buffer.from('png'); }
    async lockState(): Promise<{ locked: boolean }> { return { locked: false }; }
    async info(): Promise<HidDeviceInfo> {
        return { udid: 'x', productVersion: '27.2.1', productType: 'iPhone14,6', buildVersion: 'X', touchServiceId: 1, display: { pointSize: [375, 667], pointScale: 2 } };
    }
    async ping(): Promise<void> {}
    close(): void { this.closed = true; }
}

function fakeCoreDevice(links: FakeLink[]) {
    return (options: CoreDeviceRemoteOptions) => {
        const link = new FakeLink();
        links.push(link);
        return new CoreDeviceRemoteControl({ ...options, link, devicectl: async () => ({ stdout: '{}' }), lastFrames: null });
    };
}

const WDA_PHONE = { name: 'XR', udid: 'wda-1', wdaLocalPort: 8310, mjpegLocalPort: 9310, pluginData: {} };
const CD_PHONE = { name: 'SE3', udid: 'cd-1', controlBackend: 'coredevice' as const, passcode: '123456', pluginData: {} };
const BLE_PHONE = { name: 'BLE', udid: 'ble-1', controlBackend: 'ble' as const, pluginData: {} };

test('the factory builds WDA for phones without controlBackend and CoreDevice for coredevice phones', async () => {
    await writeFile(configPath, JSON.stringify([WDA_PHONE, CD_PHONE, BLE_PHONE]));
    const links: FakeLink[] = [];
    const createCoreDevice = fakeCoreDevice(links);

    const wda = await phoneControlFor('wda-1', { wda: { wdaUrl: 'http://127.0.0.1:8310' }, createCoreDevice });
    assert.ok(wda instanceof WdaRemoteControl);
    assert.equal((wda as InstanceType<typeof WdaRemoteControl>).wdaUrl, 'http://127.0.0.1:8310');
    assert.equal(links.length, 0, 'no CoreDevice helper for a WDA phone');
    assert.equal((wda as InstanceType<typeof WdaRemoteControl>).eyesKind, 'wda');
    const dvtPhone = { ...WDA_PHONE, eyes: 'dvt' as const };
    assert.equal((phoneControlForDevice(dvtPhone, 'wda-1') as InstanceType<typeof WdaRemoteControl>).eyesKind, 'dvt', 'eyes from devices.json');
    assert.equal((phoneControlForDevice(dvtPhone, 'wda-1', { wda: { eyes: 'wda' } }) as InstanceType<typeof WdaRemoteControl>).eyesKind, 'wda', 'the caller\'s choice wins');

    const unregistered = phoneControlForDevice(undefined, 'loose', { createCoreDevice });
    assert.ok(unregistered instanceof WdaRemoteControl, 'an unregistered phone stays on WDA');

    const core = await phoneControlFor('cd-1', { createCoreDevice });
    assert.ok(core instanceof CoreDeviceRemoteControl);
    assert.equal((core as InstanceType<typeof CoreDeviceRemoteControl>).passcode, '123456', 'passcode from devices.json');
    assert.equal(links.length, 1);
    assert.equal((await core.getScreenInfo('cd-1')).screenSize.width, 375);
    core.close();

    const ble = await phoneControlFor('ble-1', { createCoreDevice });
    assert.ok(ble instanceof BleRemoteControl, 'a BLE phone gets the BLE mouse control');
    assert.equal(links.length, 1, 'and no CoreDevice helper');
    await ble.close();
});

test('CoreDevice controls are shared per phone; the helper stops when the last lease closes', async () => {
    const links: FakeLink[] = [];
    const createCoreDevice = fakeCoreDevice(links);
    const a = phoneControlForDevice(CD_PHONE, 'cd-1', { createCoreDevice });
    const b = phoneControlForDevice(CD_PHONE, 'cd-1', { createCoreDevice });
    assert.equal(links.length, 1, 'one helper for both');
    assert.equal(coreDeviceLeases('cd-1'), 2);
    await a.captureScreen('cd-1');
    await b.captureScreen('cd-1');
    assert.equal(links[0]!.screenshots, 2);

    a.close();
    a.close(); // a second close of the same lease changes nothing
    assert.equal(coreDeviceLeases('cd-1'), 1);
    assert.equal(links[0]!.closed, false, 'still used by b');
    b.close();
    assert.equal(links[0]!.closed, true);
    assert.equal(coreDeviceLeases('cd-1'), 0);

    const c = phoneControlForDevice(CD_PHONE, 'cd-1', { createCoreDevice });
    assert.equal(links.length, 2, 'a new helper after the last one stopped');
    // A new passcode: new leases get a new control, the old one lives until its lease closes.
    const d = phoneControlForDevice({ ...CD_PHONE, passcode: '654321' }, 'cd-1', { createCoreDevice });
    assert.equal(links.length, 3);
    assert.equal((d as InstanceType<typeof CoreDeviceRemoteControl>).passcode, '654321');
    c.close();
    assert.equal(links[1]!.closed, true);
    assert.equal(links[2]!.closed, false);
    d.close();
});

test('the registry picks the backend per phone and only verifies WDA phones', async () => {
    await writeFile(configPath, JSON.stringify([WDA_PHONE, CD_PHONE, BLE_PHONE]));
    const links: FakeLink[] = [];
    const verified: string[] = [];
    const remote = new RegistryRemoteControl({ verify: async (udid) => { verified.push(udid); }, createCoreDevice: fakeCoreDevice(links) });
    assert.equal(RegistryWdaRemoteControl, RegistryRemoteControl, 'old name kept');

    assert.ok(await remote.control('wda-1') instanceof WdaRemoteControl);
    assert.deepEqual(verified, ['wda-1']);

    const core = await remote.control('cd-1');
    assert.ok(core instanceof CoreDeviceRemoteControl);
    assert.equal(await remote.control('cd-1'), core, 'cached');
    assert.deepEqual(verified, ['wda-1'], 'a CoreDevice phone is never checked against wda-service');
    assert.equal(links.length, 1);

    remote.forget('cd-1');
    assert.equal(links[0]!.closed, true, 'forget releases the helper');

    const ble = await remote.control('ble-1');
    assert.ok(ble instanceof BleRemoteControl);
    assert.deepEqual(verified, ['wda-1'], 'nor is a BLE phone');
    remote.forget('ble-1');
});

test('requireWdaBackend refuses CoreDevice phones (frame-check, TikTok media import)', () => {
    assert.doesNotThrow(() => requireWdaBackend(WDA_PHONE, 'frame-check'));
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
    ];
    assert.equal(await resolveTargetUdid({ argv: [], env: {}, loadRegistered, loadConnected: async () => [] }), 'wda-1',
        'the only WDA phone is the default target');
    await assert.rejects(resolveTargetUdid({ argv: ['--udid', 'cd-1'], env: {}, loadRegistered, loadConnected: async () => [] }),
        /driven over CoreDevice .* never runs WDA/);
    await assert.rejects(resolveTargetUdid({ argv: [], env: { IOS_UDID: 'cd-1' }, loadRegistered, loadConnected: async () => [] }),
        /never runs WDA/);
    assert.deepEqual(await resolveBuildTargets({ argv: ['--all'], env: {}, loadRegistered }), ['wda-1']);
    // A plugged-in CoreDevice phone is not picked as "the only connected iPhone".
    const onlyCore = async () => [{ udid: 'cd-1', name: 'SE3', controlBackend: 'coredevice' as const }];
    assert.equal(await resolveTargetUdid({ argv: [], env: {}, loadRegistered: onlyCore, loadConnected: async () => ['cd-1', 'other'] }), 'other');
});
