import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// registry.ts resolves DEVICES_CONFIG_PATH at first import: one file for every test here.
const configPath = path.join(await mkdtemp(path.join(os.tmpdir(), 'pf-ble-registry-')), 'devices.json');
process.env.DEVICES_CONFIG_PATH = configPath;
delete process.env.WDA_REMOTE_PORT;
delete process.env.MJPEG_REMOTE_PORT;

const {
    controlBackend, eyesOf, loadRegisteredDevices, saveRegisteredDevices, validateBleSettings, validateEyesSetting, validatePhonePorts, wdaDevices,
} = await import('../src/devices/registry.js');
type Device = Parameters<typeof validateBleSettings>[0];

const ble: Device = {
    name: 'BLE 11 Pro Max',
    udid: '00008030-00096C380238802E',
    controlBackend: 'ble',
    bleSerialPort: '/dev/cu.usbserial-0001',
    bleCalibration: { offsetPt: 2.8, gainPerUnit: 1.09, minStep: 8, maxStep: 22, homeX: 38.85, homeY: -0.35, gainModel: 'vector' },
    blePointer: { radiusPt: 36.7, border: { color: [175, 34, 14], widthPt: 7.7 } },
    pluginData: {},
};
const wda = (udid: string): Device => ({ name: udid, udid, pluginData: {} });

test('controlBackend defaults to wda; wdaDevices leaves BLE and disabled phones out of WDA supervision', () => {
    assert.equal(controlBackend(wda('a')), 'wda');
    assert.equal(controlBackend(ble), 'ble');
    const devices = [wda('a'), ble, { ...wda('c'), disabled: true }];
    assert.deepEqual(wdaDevices(devices).map(({ udid }) => udid), ['a']);
});

test('validateBleSettings accepts the measured 11 Pro Max entry and refuses malformed fields', () => {
    validateBleSettings(ble);
    validateBleSettings(wda('plain'));
    assert.throws(() => validateBleSettings({ ...ble, controlBackend: 'usb' as never }), /controlBackend must be one of wda, coredevice, ble/);
    assert.throws(() => validateBleSettings({ ...ble, bleSerialPort: ' ' }), /bleSerialPort/);
    assert.throws(() => validateBleSettings({ ...ble, bleCalibration: { offsetPt: 2, maxStep: 3, homeX: 0, homeY: 0 } }), /bleCalibration .* is invalid/);
    assert.throws(() => validateBleSettings({ ...ble, bleCalibration: { ...ble.bleCalibration!, gainPerUnit: 5 } }), /invalid/);
    assert.throws(() => validateBleSettings({ ...ble, bleCalibration: { ...ble.bleCalibration!, gainModel: 'diagonal' as never } }), /invalid/);
    assert.throws(() => validateBleSettings({ ...ble, blePointer: { radiusPt: 0 } }), /radiusPt/);
    assert.throws(() => validateBleSettings({ ...ble, blePointer: { radiusPt: 10, border: { color: [300, 0, 0] as never } } }), /border.color/);
    assert.throws(() => validateBleSettings({ ...ble, blePointer: { radiusPt: 10, border: { color: [1, 2, 3], widthPt: -1 } } }), /widthPt/);
});

test('BLE phones run no WDA, so their default in-phone ports never clash', () => {
    validatePhonePorts([wda('a'), { ...ble, udid: 'b1' }, { ...ble, udid: 'b2' }]);
    assert.throws(() => validatePhonePorts([wda('a'), wda('b')]), /8100/, 'WDA phones are still checked');
});

test('devices.json round-trips the BLE fields and load refuses a bad calibration', async () => {
    await saveRegisteredDevices([ble, wda('w1')]);
    const saved = JSON.parse(await readFile(configPath, 'utf8')) as Device[];
    assert.deepEqual(saved[0]!.bleCalibration, ble.bleCalibration);
    assert.deepEqual(saved[0]!.blePointer, ble.blePointer);
    const loaded = await loadRegisteredDevices();
    assert.equal(loaded[0]!.controlBackend, 'ble');
    assert.equal(loaded[1]!.controlBackend, undefined, 'WDA entries are written exactly as before');

    await writeFile(configPath, JSON.stringify([{ ...ble, bleCalibration: { offsetPt: 'x' } }]));
    await assert.rejects(loadRegisteredDevices(), /bleCalibration/);
    await assert.rejects(saveRegisteredDevices([{ ...ble, controlBackend: 'nope' as never }]), /controlBackend/);
});

test('eyes default to wda on a WDA phone and dvt on the others; the old captureSource is still read', () => {
    assert.equal(eyesOf(wda('a')), 'wda');
    assert.equal(eyesOf(ble), 'dvt');
    assert.equal(eyesOf({ ...wda('a'), controlBackend: 'coredevice' }), 'dvt');
    assert.equal(eyesOf({ ...wda('a'), captureSource: 'dvt' }), 'dvt');
    assert.equal(eyesOf({ ...wda('a'), captureSource: 'auto' }), 'wda');
    assert.equal(eyesOf({ ...wda('a'), eyes: 'dvt' }), 'dvt');
    assert.equal(eyesOf({ ...wda('a'), eyes: 'wda', captureSource: 'dvt' }), 'wda', 'eyes wins over the old name');

    validateEyesSetting(wda('a'));
    validateEyesSetting({ ...wda('a'), eyes: 'dvt' });
    validateEyesSetting({ ...ble, eyes: 'dvt' });
    assert.throws(() => validateEyesSetting({ ...wda('a'), eyes: 'mjpeg' as never }), /eyes must be one of wda, dvt/);
    assert.throws(() => validateEyesSetting({ ...ble, eyes: 'wda' }), /eyes must be "dvt" on a ble phone/);
    assert.throws(() => validateEyesSetting({ ...wda('a'), controlBackend: 'coredevice', eyes: 'wda' }), /eyes must be "dvt" on a coredevice phone/);
});

test('devices.json: eyes is checked on load and save; the old captureSource is read, never written for an entry that has eyes', async () => {
    await saveRegisteredDevices([{ ...wda('w1'), eyes: 'dvt' }, { ...wda('w2'), wdaRemotePort: 8200, mjpegRemotePort: 9200, captureSource: 'dvt' }, ble]);
    const loaded = await loadRegisteredDevices();
    assert.deepEqual(loaded.map(eyesOf), ['dvt', 'dvt', 'dvt']);
    assert.equal(loaded[0]!.captureSource, undefined, 'eyes is not copied into the old field');
    assert.equal(loaded[1]!.captureSource, 'dvt', 'an old entry keeps its field');
    assert.equal(loaded[1]!.eyes, undefined, 'an old entry is left as written');
    assert.equal(loaded[2]!.captureSource, undefined);

    await assert.rejects(saveRegisteredDevices([{ ...ble, eyes: 'wda' }]), /eyes must be "dvt"/);
    await writeFile(configPath, JSON.stringify([{ ...wda('w1'), eyes: 'fast' }]));
    await assert.rejects(loadRegisteredDevices(), /eyes must be one of/);
});
