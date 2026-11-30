import assert from 'node:assert/strict';
import test from 'node:test';

import {
    CALIBRATABLE_POINTS, coordinatesForProfile, resolveDeviceCoordinates, validateCoordinateOverrides,
} from '../src/devices/coordinates.js';

test('resolveDeviceCoordinates applies single-tap overrides over the profile', () => {
    const base = coordinatesForProfile('iphone8');
    assert.equal(resolveDeviceCoordinates('iphone8', undefined), base);

    const resolved = resolveDeviceCoordinates('iphone8', { like: { x: 350, y: 320 } });
    assert.deepEqual(resolved.tiktok.like, { x: 350, y: 320 });
    assert.deepEqual(resolved.tiktok.save, base.tiktok.save, 'untouched points keep the profile value');
    assert.deepEqual(resolved.tiktok.picker, base.tiktok.picker, 'non-calibratable fields are untouched');
});

test('validateCoordinateOverrides enforces known keys, numbers and screen bounds', () => {
    assert.deepEqual(validateCoordinateOverrides({ like: { x: 10.6, y: 20.2 } }, 'iphone8'), { like: { x: 11, y: 20 } });
    assert.throws(() => validateCoordinateOverrides({ nope: { x: 1, y: 1 } }, 'iphone8'), /Unknown calibratable point/);
    assert.throws(() => validateCoordinateOverrides({ like: { x: 1, y: 999 } }, 'iphone8'), /outside the 375×667 screen/);
    assert.throws(() => validateCoordinateOverrides({ like: { x: 'a', y: 1 } }, 'iphone8'), /must be numbers/);
    assert.throws(() => validateCoordinateOverrides([], 'iphone8'), /must be an object/);
});

test('every calibratable point exists on the profile', () => {
    const tiktok = coordinatesForProfile('iphone8').tiktok;
    for (const name of CALIBRATABLE_POINTS) {
        const point = tiktok[name];
        assert.equal(typeof point.x, 'number', name);
        assert.equal(typeof point.y, 'number', name);
    }
});

test('the SE 2nd/3rd gen gets its own measured profile from its product type', async () => {
    const { profileForProductType, modelNameForProductType } = await import('../src/devices/coordinates.js');
    assert.equal(profileForProductType('iPhone14,6'), 'iphonese3');
    assert.equal(profileForProductType('iPhone12,8'), 'iphonese3');
    assert.equal(profileForProductType('iPhone10,1'), 'iphone8');
    assert.equal(profileForProductType('iPhone11,8'), 'iphonexr');
    assert.equal(modelNameForProductType('iPhone14,6'), 'iPhone SE (2nd/3rd gen)');
    const se = coordinatesForProfile('iphonese3');
    assert.deepEqual(se.screenSize, { width: 375, height: 667 });
    // Measured on the SE3: the rail, the tab bar and the profile "<" (20 pt status bar, not the XR's 44).
    assert.deepEqual(se.tiktok.like, { x: 344, y: 315 });
    assert.deepEqual(se.tiktok.save, { x: 344, y: 444 });
    assert.deepEqual(se.tiktok.profileTab, { x: 337, y: 643 });
    assert.deepEqual(se.tiktok.profileBack, { x: 29, y: 42 });
    assert.deepEqual(coordinatesForProfile('iphonexr').tiktok.profileBack, { x: 29, y: 70 });
    for (const name of CALIBRATABLE_POINTS) {
        const point = se.tiktok[name];
        assert.ok(point.x > 0 && point.x < 375 && point.y > 0 && point.y < 667, name);
    }
});
