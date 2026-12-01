import assert from 'node:assert/strict';
import test from 'node:test';

import { sessionStartSteps, withBenchOverrides, withControlBackend } from '../src/agent/session.js';
import type { RegisteredDevice } from '../src/devices/registry.js';

test('without Farm Bench the session starts exactly as before: relaunch, open the feed, honour account pauses', () => {
    assert.deepEqual(sessionStartSteps(false), { relaunch: true, openFeed: true, accountPauses: true });
});

test('on Farm Bench the real-app-only steps are left out', () => {
    assert.deepEqual(sessionStartSteps(true), { relaunch: false, openFeed: false, accountPauses: false });
});

test('the bench can put a phone on another control backend for its session; unset keeps devices.json', () => {
    const device = { name: 'SE3', udid: 'se3', pluginData: {} } as RegisteredDevice;
    assert.equal(withControlBackend(device, undefined), device);
    assert.equal(withControlBackend(device, 'coredevice').controlBackend, 'coredevice');
    assert.equal(withControlBackend(device, 'coredevice').hands, 'coredevice', 'hands is the field that wins');
    assert.equal(device.controlBackend, undefined);
    const onCoreDevice = { ...device, controlBackend: 'coredevice' as const };
    assert.equal(withControlBackend(onCoreDevice, undefined).controlBackend, 'coredevice');
});

test('bench:e2e can force the coordinate profile of the scenario\'s screens', () => {
    const device = { name: 'SE3', udid: 'u', coordinateProfile: 'iphone8', coordinates: { like: { x: 1, y: 2 } }, pluginData: {} } as never;
    assert.equal(withBenchOverrides(device, undefined), device);
    const forced = withBenchOverrides(device, { coordinateProfile: 'iphonese3', controlBackend: 'coredevice' }) as { coordinateProfile: string; controlBackend: string; coordinates?: unknown };
    assert.equal(forced.coordinateProfile, 'iphonese3');
    assert.equal(forced.controlBackend, 'coredevice');
    assert.equal(forced.coordinates, undefined, 'the phone\'s overrides were for its own layout');
    const same = withBenchOverrides(device, { coordinateProfile: 'iphone8' }) as { coordinates?: unknown };
    assert.deepEqual(same.coordinates, { like: { x: 1, y: 2 } });
});
