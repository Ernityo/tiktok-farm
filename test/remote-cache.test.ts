import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// registry.ts reads DEVICES_CONFIG_PATH once, at first import: one file for every test here.
const configPath = path.join(await mkdtemp(path.join(os.tmpdir(), 'pf-remote-')), 'devices.json');
process.env.DEVICES_CONFIG_PATH = configPath;

test('RegistryWdaRemoteControl caches a client per device and forget() rebuilds it', async () => {
    const write = (passcode: string) => writeFile(configPath, JSON.stringify([
        { name: 'Phone', udid: 'u1', passcode, wdaLocalPort: 8100, mjpegLocalPort: 9100, pluginData: {} },
    ]));

    await write('1111');
    const { RegistryWdaRemoteControl } = await import('../src/devices/registry-remote.js');
    const { WdaRemoteControl } = await import('../src/devices/wda-remote.js');
    // Never reach a real wda-service from tests.
    const remote = new RegistryWdaRemoteControl({ verify: async () => {} });
    const wda = async (udid: string) => {
        const control = await remote.control(udid);
        assert.ok(control instanceof WdaRemoteControl, 'a phone without controlBackend is on WDA');
        return control;
    };

    const first = await wda('u1');
    assert.equal(await remote.control('u1'), first, 'same instance while cached');
    assert.equal(first.passcode, '1111');

    await write('2222');
    assert.equal(await remote.control('u1'), first, 'still the stale instance until forgotten');

    remote.forget('u1');
    const rebuilt = await wda('u1');
    assert.notEqual(rebuilt, first, 'rebuilt after forget()');
    assert.equal(rebuilt.passcode, '2222', 'picks up the new passcode');
});

test('RegistryWdaRemoteControl checks WDA identity once, again after a minute, and refuses on a problem', async () => {
    await writeFile(configPath, JSON.stringify([
        { name: 'Phone', udid: 'u1', passcode: '1111', wdaLocalPort: 8310, mjpegLocalPort: 9310, pluginData: {} },
    ]));
    const { RegistryWdaRemoteControl } = await import('../src/devices/registry-remote.js');
    const checks: string[] = [];
    let now = 0;
    let problem: string | undefined;
    const remote = new RegistryWdaRemoteControl({
        now: () => now,
        verify: async (udid, wdaUrl) => {
            checks.push(`${udid} ${wdaUrl}`);
            if (problem) throw new Error(problem);
        },
    });

    await remote.control('u1');
    await remote.control('u1');
    assert.deepEqual(checks, ['u1 http://127.0.0.1:8310'], 'one check, not one per call');

    now = 61_000;
    problem = 'Port 8310 is used by another process';
    await assert.rejects(remote.control('u1'), /another process/);
    await assert.rejects(remote.control('u1'), /another process/, 'stays refused until a check passes');
    problem = undefined;
    await remote.control('u1');
    assert.equal(checks.length, 4);
});
