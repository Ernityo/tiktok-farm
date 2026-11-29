import { inject } from './support.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { PluginRegistry } from '../src/registry.js';
import type { SchedulerRepository } from '../src/scheduler/repository.js';

const configPath = path.join(await mkdtemp(path.join(os.tmpdir(), 'pf-coords-')), 'devices.json');
process.env.DEVICES_CONFIG_PATH = configPath;
const onDisk = async () => JSON.parse(await readFile(configPath, 'utf8')) as Array<{ name: string; coordinates?: Record<string, unknown> }>;

const scheduler = { async activeExecution() { return null; }, async listSchedules() { return []; } } as unknown as SchedulerRepository;

test('PATCH keeps a hand-edited coordinate override and no longer edits it', async (context) => {
    await writeFile(configPath, JSON.stringify([
        { name: 'Phone', udid: 'u1', coordinateProfile: 'iphone8', coordinates: { like: { x: 350, y: 320 } }, pluginData: {} },
    ]));
    const { createApp } = await import('../src/api/app.js');
    const app = await createApp({ plugins: new PluginRegistry([]), scheduler });
    context.after(() => app.close());

    const response = await inject(app, {
        method: 'PATCH', url: '/api/devices/u1',
        payload: { name: 'Renamed', coordinates: {} }, headers: { 'content-type': 'application/json' },
    });
    assert.equal(response.statusCode, 200);
    const [device] = await onDisk();
    assert.equal(device!.name, 'Renamed');
    assert.deepEqual(device!.coordinates, { like: { x: 350, y: 320 } });

    const gone = await inject(app, { method: 'GET', url: '/api/devices/u1/coordinates' });
    assert.equal(gone.statusCode, 404);
});
