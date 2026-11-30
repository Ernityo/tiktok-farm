import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
    CoreDeviceHidLink,
    HID_COORD_MAX,
    iosMajor,
    pointToHid,
    RestartingHidLink,
    singleFingerFrames,
    startCoreDeviceHidLink,
    type CoreDeviceHidLinkOptions,
} from '../src/devices/coredevice/hid-link.js';
import { defaultPymobiledevice3Python } from '../src/devices/dvt-capture.js';

const fakeHelper = fileURLToPath(new URL('./fixtures/coredevice/fake-hid-helper.mjs', import.meta.url));
const realHelper = fileURLToPath(new URL('../src/devices/coredevice/hid_helper.py', import.meta.url));

function fake(mode = 'normal', extra: Partial<CoreDeviceHidLinkOptions> = {}): CoreDeviceHidLinkOptions {
    return { udid: 'FAKE', spawnCommand: { command: process.execPath, args: [fakeHelper, mode] }, ...extra };
}

test('starts once the helper is ready and answers ping, info, lockstate and button', async () => {
    const link = await CoreDeviceHidLink.start(fake());
    try {
        assert.equal(link.setupMs, 12);
        assert.equal(link.productVersion, '27.2.1');
        await link.ping();
        const info = await link.info();
        assert.equal(info.productVersion, '27.2.1');
        assert.deepEqual(info.display?.pointSize, [375, 667]);
        assert.equal('id' in info, false);
        assert.deepEqual(await link.lockState(), { locked: true });
        await link.button('home');
    } finally {
        link.close();
    }
});

test('decodes the base64 screenshot', async () => {
    const link = await CoreDeviceHidLink.start(fake());
    try {
        assert.deepEqual([...await link.screenshot()], [0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
    } finally {
        link.close();
    }
});

test('sends touch frames and returns the measured send offsets', async () => {
    const link = await CoreDeviceHidLink.start(fake());
    try {
        const frames = singleFingerFrames([{ x: 100, y: 200, t: 0 }, { x: 110, y: 260, t: 16 }]);
        const result = await link.touch(frames);
        assert.deepEqual(result.sentMs, [0.5, 16.5, 16.5]);
        assert.equal(result.lateMs, 0.5);
    } finally {
        link.close();
    }
});

test('matches replies to requests by id, even out of order', async () => {
    const link = await CoreDeviceHidLink.start(fake('reverse'));
    try {
        const first = link.ping();
        const second = link.ping();
        await Promise.all([first, second]);
    } finally {
        link.close();
    }
});

test('a helper error reply rejects only that request', async () => {
    const link = await CoreDeviceHidLink.start(fake());
    try {
        const raw = link as unknown as { request(message: object): Promise<unknown> };
        await assert.rejects(raw.request({ cmd: 'nope' }), /CoreDevice HID: unknown cmd 'nope'/);
        await link.ping();
    } finally {
        link.close();
    }
});

test('a command that times out fails and gives up on the helper', async () => {
    const link = await CoreDeviceHidLink.start(fake('hang', { commandTimeoutMs: 200 }));
    await assert.rejects(link.lockState(), /lockstate timed out after 200 ms/);
    assert.equal(link.alive, false);
    await assert.rejects(link.ping(), /abandoned|closed/);
});

test('pending requests fail with the helper\'s last stderr lines when it exits', async () => {
    const link = await CoreDeviceHidLink.start(fake('die-on-touch'));
    await assert.rejects(
        link.touch(singleFingerFrames([{ x: 1, y: 1, t: 0 }])),
        /exited \(3\).*the phone went away/,
    );
    assert.equal(link.alive, false);
    await assert.rejects(link.ping(), /exited \(3\)/);
});

test('setup fails with the helper\'s error when it dies before ready', async () => {
    await assert.rejects(CoreDeviceHidLink.start(fake('die-in-setup')), /exited during setup \(1\).*no tunnel to the phone/);
});

test('setup times out when the helper never gets ready', async () => {
    await assert.rejects(CoreDeviceHidLink.start(fake('no-ready', { setupTimeoutMs: 1 })), /setup timed out/);
});

test('startCoreDeviceHidLink refuses phones below iOS 27', async () => {
    await assert.rejects(startCoreDeviceHidLink(fake('old-ios')), /needs iOS 27\+.*26\.4/);
    const link = await startCoreDeviceHidLink(fake());
    link.close();
});

test('RestartingHidLink starts a new helper after the old one exits', async () => {
    let starts = 0;
    const modes = ['die-on-touch', 'normal'];
    const link = new RestartingHidLink({ udid: 'FAKE' }, (options) => {
        starts += 1;
        return CoreDeviceHidLink.start({ ...options, ...fake(modes[starts - 1]) });
    });
    try {
        await link.ping();
        await assert.rejects(link.touch(singleFingerFrames([{ x: 1, y: 1, t: 0 }])), /exited/);
        await link.ping();
        assert.equal(starts, 2);
        assert.equal((await link.screenshot()).length > 0, true);
    } finally {
        link.close();
    }
    await assert.rejects(link.ping(), /closed/);
});

test('pointToHid scales points to 0–65535, clamped and rounded', () => {
    const screen = { width: 375, height: 667 };
    assert.deepEqual(pointToHid({ x: 0, y: 0 }, screen), { x: 0, y: 0 });
    assert.deepEqual(pointToHid({ x: 375, y: 667 }, screen), { x: HID_COORD_MAX, y: HID_COORD_MAX });
    assert.deepEqual(pointToHid({ x: 187.5, y: 333.5 }, screen), { x: 32768, y: 32768 });
    assert.deepEqual(pointToHid({ x: -20, y: 900 }, screen), { x: 0, y: HID_COORD_MAX });
    assert.deepEqual(pointToHid({ x: 100, y: 100 }, screen), { x: Math.round(100 / 375 * 65535), y: Math.round(100 / 667 * 65535) });
    assert.throws(() => pointToHid({ x: 1, y: 1 }, { width: 0, height: 10 }), /positive/);
});

test('singleFingerFrames keeps the finger down on every sample and releases at the last point', () => {
    const frames = singleFingerFrames([
        { x: 1000.4, y: 2000, t: 500 },
        { x: 1500, y: 2500.6, t: 516.4 },
        { x: 70_000, y: -5, t: 530 },
    ]);
    assert.deepEqual(frames, [
        { t: 0, contacts: [{ id: 0, x: 1000, y: 2000, down: true }] },
        { t: 16, contacts: [{ id: 0, x: 1500, y: 2501, down: true }] },
        { t: 30, contacts: [{ id: 0, x: HID_COORD_MAX, y: 0, down: true }] },
        { t: 30, contacts: [{ id: 0, x: HID_COORD_MAX, y: 0, down: false }] },
    ]);
    // a tap: one sample, then the release at the same time and place
    assert.deepEqual(singleFingerFrames([{ x: 5, y: 6, t: 0 }], 2).map((f) => f.contacts[0].down), [true, false]);
    assert.throws(() => singleFingerFrames([]), /at least one point/);
});

test('iosMajor reads the major version', () => {
    assert.equal(iosMajor('27.2.1'), 27);
    assert.equal(iosMajor('26'), 26);
    assert.equal(iosMajor(undefined), undefined);
    assert.equal(iosMajor('x'), undefined);
});

const python = defaultPymobiledevice3Python();
test('the real helper validates touch timelines (pymobiledevice3 interpreter)', { skip: !existsSync(python) && 'pymobiledevice3 not installed' }, () => {
    const script = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("hid_helper", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
def check(frames):
    try:
        return [(t, [tuple(c) for c in cs]) for t, cs in m.parse_frames(frames)]
    except m.CommandError as e:
        return "error: " + str(e)
d = lambda i, x, y, down=True: {"id": i, "x": x, "y": y, "down": down}
print(json.dumps({
    "tap": check([{"t": 0, "contacts": [d(0, 10, 20)]}, {"t": 50, "contacts": [d(0, 10, 20, False)]}]),
    "back": check([{"t": 10, "contacts": [d(0, 1, 1)]}, {"t": 5, "contacts": [d(0, 1, 1, False)]}]),
    "range": check([{"t": 0, "contacts": [d(0, 70000, 1)]}]),
    "six": check([{"t": 0, "contacts": [d(i % 5, 1, 1) for i in range(6)]}]),
    "stuck": check([{"t": 0, "contacts": [d(0, 1, 1)]}]),
    "missing": check([{"t": 0, "contacts": [d(0, 1, 1), d(1, 2, 2)]}, {"t": 5, "contacts": [d(0, 1, 1, False)]}]),
    "upnotdown": check([{"t": 0, "contacts": [d(3, 1, 1, False)]}]),
    "two": check([{"t": 0, "contacts": [d(0, 1, 1), d(1, 2, 2)]}, {"t": 5, "contacts": [d(0, 1, 1, False), d(1, 2, 2)]}, {"t": 9, "contacts": [d(1, 3, 3, False)]}]),
}))
`;
    const run = spawnSync(python, ['-I', '-B', '-c', script, realHelper], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const out = JSON.parse(run.stdout) as Record<string, unknown>;
    assert.deepEqual(out.tap, [[0, [[0, 10, 20, true]]], [50, [[0, 10, 20, false]]]]);
    assert.match(String(out.back), /goes back/);
    assert.match(String(out.range), /0\.\.65535/);
    assert.match(String(out.six), /at most 5 contacts/);
    assert.match(String(out.stuck), /still down/);
    assert.match(String(out.missing), /\[1\] are down but missing/);
    assert.match(String(out.upnotdown), /goes up without being down/);
    assert.deepEqual(out.two, [[0, [[0, 1, 1, true], [1, 2, 2, true]]], [5, [[0, 1, 1, false], [1, 2, 2, true]]], [9, [[1, 3, 3, false]]]]);
});
