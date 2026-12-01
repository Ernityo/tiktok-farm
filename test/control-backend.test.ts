import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { controlBackendOf, eyesOf, handsOf, loadRegisteredDevices, saveRegisteredDevices } from '../src/devices/registry.js';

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

test('hands is the new name of controlBackend: either one is read, hands is kept in the file', async () => {
    const configPath = path.join(await mkdtemp(path.join(os.tmpdir(), 'pf-hands-')), 'devices.json');
    await writeFile(configPath, JSON.stringify([
        { name: 'New', udid: 'new', hands: 'coredevice', pluginData: {} },
        { name: 'Old', udid: 'old', controlBackend: 'ble', pluginData: {} },
        { name: 'Both', udid: 'both', hands: 'ble', controlBackend: 'ble', pluginData: {} },
        { name: 'None', udid: 'none', pluginData: {} },
    ]));
    const [fresh, old, both, none] = await loadRegisteredDevices(configPath);
    assert.equal(controlBackendOf(fresh!), 'coredevice');
    assert.equal(handsOf(fresh!), 'coredevice');
    // Code that still reads the old field itself sees the same value.
    assert.equal(fresh!.controlBackend, 'coredevice');
    assert.equal(eyesOf(fresh!), 'dvt');
    assert.equal(controlBackendOf(old!), 'ble');
    assert.equal(old!.hands, undefined);
    assert.equal(controlBackendOf(both!), 'ble');
    assert.equal(controlBackendOf(none!), 'wda');

    await saveRegisteredDevices([fresh!, old!, both!, none!], configPath);
    const saved = JSON.parse(await readFile(configPath, 'utf8')) as Array<{ hands?: string; controlBackend?: string }>;
    assert.equal(saved[0]!.hands, 'coredevice');
    assert.equal(saved[0]!.controlBackend, undefined, 'the in-memory copy is not written');
    assert.deepEqual([saved[2]!.hands, saved[2]!.controlBackend], ['ble', undefined]);
    assert.equal(saved[1]!.controlBackend, 'ble');
    assert.equal(saved[1]!.hands, undefined);
});

test('hands wins over controlBackend in memory; a devices.json where they differ is refused', async () => {
    assert.equal(controlBackendOf({ hands: 'ble', controlBackend: 'coredevice' }), 'ble');
    assert.equal(controlBackendOf({ hands: 'wda', controlBackend: 'coredevice' }), 'wda');

    const configPath = path.join(await mkdtemp(path.join(os.tmpdir(), 'pf-hands-bad-')), 'devices.json');
    const differ = { name: 'Differ', udid: 'differ', hands: 'ble', controlBackend: 'coredevice', pluginData: {} };
    await writeFile(configPath, JSON.stringify([differ]));
    await assert.rejects(loadRegisteredDevices(configPath), /Differ: hands is "ble" but controlBackend is "coredevice"/);
    await assert.rejects(saveRegisteredDevices([differ as never], configPath), /hands is "ble" but controlBackend is "coredevice"/);

    const unknown = { name: 'Bad', udid: 'bad', hands: 'usb', pluginData: {} };
    await writeFile(configPath, JSON.stringify([unknown]));
    await assert.rejects(loadRegisteredDevices(configPath), /hands must be one of wda, coredevice, ble/);
    await assert.rejects(saveRegisteredDevices([unknown as never], configPath), /hands must be one of/);

    // eyes "wda" does not fit a phone whose hands have no WDA, whichever name says so.
    await writeFile(configPath, JSON.stringify([{ name: 'Eyes', udid: 'eyes', hands: 'coredevice', eyes: 'wda', pluginData: {} }]));
    await assert.rejects(loadRegisteredDevices(configPath), /eyes must be "dvt" on a coredevice phone/);
});
