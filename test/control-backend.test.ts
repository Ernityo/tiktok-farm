import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { controlBackendOf, loadRegisteredDevices, saveRegisteredDevices } from '../src/devices/registry.js';

test('controlBackend defaults to wda and survives a save and load', async () => {
    const configPath = path.join(await mkdtemp(path.join(os.tmpdir(), 'pf-backend-')), 'devices.json');
    await saveRegisteredDevices([
        { name: 'Old', udid: 'old', wdaRemotePort: 21490, mjpegRemotePort: 21491, pluginData: {} },
        { name: 'New', udid: 'new', controlBackend: 'coredevice', wdaRemotePort: 21492, mjpegRemotePort: 21493, pluginData: {} },
    ], configPath);
    const [old, fresh] = await loadRegisteredDevices(configPath);
    assert.equal(old!.controlBackend, undefined);
    assert.equal(controlBackendOf(old!), 'wda');
    assert.equal(fresh!.controlBackend, 'coredevice');
    assert.equal(controlBackendOf(fresh!), 'coredevice');
});

test('an unknown controlBackend is refused on load and on save', async () => {
    const configPath = path.join(await mkdtemp(path.join(os.tmpdir(), 'pf-backend-bad-')), 'devices.json');
    const bad = { name: 'Bad', udid: 'bad', controlBackend: 'usb', pluginData: {} };
    await writeFile(configPath, JSON.stringify([bad]));
    await assert.rejects(loadRegisteredDevices(configPath), /controlBackend must be one of wda, coredevice, ble/);
    await assert.rejects(saveRegisteredDevices([bad as never], configPath), /controlBackend must be one of/);
});
