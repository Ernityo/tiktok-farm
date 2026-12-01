import { inject } from './support.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// registry.ts freezes its default path at first import, so set the env before
// any src module loads and pull everything in dynamically.
test('the device routes accept hands, and still accept its old name controlBackend', async (context) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'pf-hands-api-'));
    const configPath = path.join(directory, 'devices.json');
    await writeFile(configPath, JSON.stringify([
        { name: 'Phone A', udid: 'udid-a', wdaRemotePort: 21500, mjpegRemotePort: 21501, pluginData: {} },
        { name: 'Phone B', udid: 'udid-b', controlBackend: 'coredevice', pluginData: {} },
    ]));
    process.env.DEVICES_CONFIG_PATH = configPath;

    const { createApp } = await import('../src/api/app.js');
    const { defaultDashboardTheme } = await import('../src/dashboard-theme.js');
    const { PluginRegistry } = await import('../src/registry.js');
    type SchedulerRepository = import('../src/scheduler/repository.js').SchedulerRepository;

    const scheduler = { async activeExecution() { return null; } } as unknown as SchedulerRepository;
    const forgotten: string[] = [];
    const remote = { forget: (udid: string) => { forgotten.push(udid); } } as never;
    const app = await createApp({ plugins: new PluginRegistry([]), scheduler, dashboardTheme: defaultDashboardTheme, remote });
    context.after(() => app.close());
    const saved = async (udid: string) => (JSON.parse(await readFile(configPath, 'utf8')) as Array<{ udid: string; hands?: string; controlBackend?: string }>)
        .find((entry) => entry.udid === udid)!;
    const patch = (udid: string, payload: Record<string, unknown>) => inject(app, { method: 'PATCH', url: `/api/devices/${udid}`, payload });

    // hands on a phone that had nothing.
    const toBle = await patch('udid-a', { hands: 'ble' });
    assert.equal(toBle.statusCode, 200);
    assert.equal(toBle.json().hands, 'ble');
    assert.deepEqual([(await saved('udid-a')).hands, (await saved('udid-a')).controlBackend], ['ble', undefined]);

    // The old name still works, and the entry keeps one field: the one the request named.
    assert.equal((await patch('udid-a', { controlBackend: 'coredevice' })).statusCode, 200);
    assert.deepEqual([(await saved('udid-a')).hands, (await saved('udid-a')).controlBackend], [undefined, 'coredevice']);
    assert.equal((await patch('udid-b', { hands: 'ble' })).statusCode, 200);
    assert.deepEqual([(await saved('udid-b')).hands, (await saved('udid-b')).controlBackend], ['ble', undefined]);

    // hands wins when a request has both.
    assert.equal((await patch('udid-b', { hands: 'coredevice', controlBackend: 'ble' })).statusCode, 200);
    assert.deepEqual([(await saved('udid-b')).hands, (await saved('udid-b')).controlBackend], ['coredevice', undefined]);

    // null or 'wda' puts the phone back on WDA: no field left.
    assert.equal((await patch('udid-b', { hands: null })).statusCode, 200);
    assert.deepEqual([(await saved('udid-b')).hands, (await saved('udid-b')).controlBackend], [undefined, undefined]);
    assert.equal((await patch('udid-a', { hands: 'wda' })).statusCode, 200);
    assert.deepEqual([(await saved('udid-a')).hands, (await saved('udid-a')).controlBackend], [undefined, undefined]);

    // A PATCH without either leaves the field alone.
    await patch('udid-a', { hands: 'ble' });
    await patch('udid-a', { name: 'Renamed' });
    assert.deepEqual([(await saved('udid-a')).hands, (await saved('udid-a')).controlBackend], ['ble', undefined]);

    // An unknown value is refused and nothing is saved.
    assert.notEqual((await patch('udid-a', { hands: 'usb' })).statusCode, 200);
    assert.equal((await saved('udid-a')).hands, 'ble');

    // POST: hands, or the old name.
    const created = await inject(app, { method: 'POST', url: '/api/devices', payload: { udid: 'udid-c', hands: 'coredevice' } });
    assert.equal(created.statusCode, 201);
    assert.equal((await saved('udid-c')).hands, 'coredevice');
    const old = await inject(app, { method: 'POST', url: '/api/devices', payload: { udid: 'udid-d', controlBackend: 'ble' } });
    assert.equal(old.statusCode, 201);
    assert.equal((await saved('udid-d')).controlBackend, 'ble');
    assert.ok(forgotten.includes('udid-a'));
});
