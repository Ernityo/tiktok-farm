// PhonePool (src/devices/phone-pool.ts) on a real devices.json: the cache of open phones the dashboard and the
// MCP tools use. (More pool cases, on a fake list of devices: brain-phone.test.ts.)

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { fakePhone } from './fake-phone.js';

// registry.ts reads DEVICES_CONFIG_PATH once, at first import: one file for every test here.
const configPath = path.join(await mkdtemp(path.join(os.tmpdir(), 'pf-pool-')), 'devices.json');
process.env.DEVICES_CONFIG_PATH = configPath;

const { passcodeFor } = await import('../src/devices/open-phone.js');
const { PhonePool } = await import('../src/devices/phone-pool.js');

test('the pool caches one phone per device and forget() opens it again from devices.json', async () => {
    const write = (passcode: string) => writeFile(configPath, JSON.stringify([
        { name: 'Phone', udid: 'u1', passcode, wdaLocalPort: 8100, mjpegLocalPort: 9100, pluginData: {} },
    ]));
    await write('1111');
    const passcodes = new Map<object, string | undefined>();
    // Never reach a real wda-service or a real WDA from tests.
    const pool = new PhonePool({
        verify: async () => {},
        open: async (device, options) => {
            assert.equal(options.env?.WDA_URL, undefined, 'the entry\'s port is used, never WDA_URL');
            const phone = fakePhone({ device });
            // What openPhone gives phone.unlock().
            passcodes.set(phone, passcodeFor(device, options));
            return phone;
        },
    });

    const first = await pool.phone('u1');
    assert.equal(await pool.phone('u1'), first, 'same phone while cached');
    assert.equal(first.backend, 'wda', 'a phone without hands is on WDA');
    assert.equal(passcodes.get(first), '1111');

    await write('2222');
    assert.equal(await pool.phone('u1'), first, 'still the stale phone until forgotten');

    pool.forget('u1');
    const reopened = await pool.phone('u1');
    assert.notEqual(reopened, first, 'opened again after forget()');
    assert.equal(passcodes.get(reopened), '2222', 'picks up the new passcode');
    await pool.close();
});

test('the pool checks WDA identity once, again after a minute, and refuses on a problem', async () => {
    await writeFile(configPath, JSON.stringify([
        { name: 'Phone', udid: 'u1', passcode: '1111', wdaLocalPort: 8310, mjpegLocalPort: 9310, pluginData: {} },
    ]));
    const checks: string[] = [];
    let now = 0;
    let problem: string | undefined;
    const pool = new PhonePool({
        now: () => now,
        verify: async (udid, wdaUrl) => {
            checks.push(`${udid} ${wdaUrl}`);
            if (problem) throw new Error(problem);
        },
        // What openPhone does on a WDA phone before anything else.
        open: async (device, options) => {
            await options.wda!.verify!(device.udid, 'http://127.0.0.1:8310');
            return fakePhone({ device });
        },
    });

    await pool.phone('u1');
    await pool.phone('u1');
    assert.deepEqual(checks, ['u1 http://127.0.0.1:8310'], 'one check, not one per call');

    now = 61_000;
    problem = 'Port 8310 is used by another process';
    await assert.rejects(pool.phone('u1'), /another process/);
    await assert.rejects(pool.phone('u1'), /another process/, 'stays refused until a check passes');
    problem = undefined;
    await pool.phone('u1');
    assert.equal(checks.length, 4);
    await pool.close();
});
