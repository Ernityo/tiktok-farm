import assert from 'node:assert/strict';
import test from 'node:test';

import { sessionStartSteps, withControlBackend } from '../src/agent/session.js';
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
    assert.equal(device.controlBackend, undefined);
    const onCoreDevice = { ...device, controlBackend: 'coredevice' as const };
    assert.equal(withControlBackend(onCoreDevice, undefined).controlBackend, 'coredevice');
});
