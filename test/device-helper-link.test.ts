import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { dvtKillApp } from '../src/devices/apps/devicectl.js';
import {
    defaultPymobiledevice3Python,
    DeviceHelperLink,
    HID_COORD_MAX,
    iosMajor,
    pointToHid,
    RestartingHelperLink,
    singleFingerFrames,
    type DeviceHelperHandle,
    type DeviceHelperLinkOptions,
} from '../src/devices/helper/device-helper-link.js';
import { LOCK_SCREEN_CHANNELS, openLockScreenHelper } from '../src/devices/helper/lock-screen-helper.js';
import { deviceHelperLeases, leaseDeviceHelper } from '../src/devices/helper/shared-helper.js';

const fakeHelper = fileURLToPath(new URL('./fixtures/helper/fake-device-helper.mjs', import.meta.url));
const realHelper = fileURLToPath(new URL('../src/devices/helper/device_helper.py', import.meta.url));
const DVT_PNG = [0x89, 0x50, 0x4e, 0x47, 0x0a, 0x00, 0xff, 0x0a];
const CAPTURE_PNG = [0x89, 0x50, 0x4e, 0x47, 0x0a, 0x7b, 0x7d, 0x0a, 0x01];

function fake(mode = 'normal', extra: Partial<DeviceHelperLinkOptions> = {}): DeviceHelperLinkOptions {
    return { udid: 'FAKE', spawnCommand: { command: process.execPath, args: [fakeHelper, mode] }, ...extra };
}

/** A restarting link on the fake helper, as the shared helper of a phone would be. */
function fakeShared(mode = 'normal'): DeviceHelperHandle {
    return new RestartingHelperLink({ udid: 'FAKE' }, (options) => DeviceHelperLink.start({ ...options, ...fake(mode) }));
}

test('starts once the helper is ready and answers ping, info, lockstate and button', async () => {
    const link = await DeviceHelperLink.start(fake());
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

test('a screenshot comes as raw bytes after its reply line, from the service asked for', async () => {
    const link = await DeviceHelperLink.start(fake());
    try {
        // The bytes hold newlines and braces: they are never read as a reply line.
        assert.deepEqual([...await link.screenshot()], DVT_PNG);
        assert.deepEqual([...await link.screenshot('coredevice')], CAPTURE_PNG);
        assert.deepEqual([...await link.screenshot('dvt')], DVT_PNG);
        assert.equal(link.lastScreenshot?.service, 'dvt');
        assert.equal(link.lastScreenshot?.deviceMs, 3.5);
        assert.equal(link.lastScreenshot?.bytes, DVT_PNG.length);
        assert.equal(link.lastScreenshot!.totalMs >= 0, true);
        await link.ping();
    } finally {
        link.close();
    }
});

test('a screenshot that arrives in pieces is put together, and the next reply is still read', async () => {
    const link = await DeviceHelperLink.start(fake('pieces'));
    try {
        assert.deepEqual([...await link.screenshot('coredevice')], CAPTURE_PNG);
        assert.deepEqual([...await link.screenshot()], DVT_PNG);
        assert.deepEqual(await link.lockState(), { locked: true });
    } finally {
        link.close();
    }
});

test('sends touch frames and returns the measured send offsets', async () => {
    const link = await DeviceHelperLink.start(fake());
    try {
        const frames = singleFingerFrames([{ x: 100, y: 200, t: 0 }, { x: 110, y: 260, t: 16 }]);
        const result = await link.touch(frames);
        assert.deepEqual(result.sentMs, [0.5, 16.5, 16.5]);
        assert.equal(result.lateMs, 0.5);
    } finally {
        link.close();
    }
});

test('commands are sent one at a time, in the order they were asked', async () => {
    const link = await DeviceHelperLink.start(fake());
    try {
        const raw = link as unknown as { request(message: object): Promise<{ fields: { overlaps: number } }> };
        const order: string[] = [];
        const done = await Promise.all([
            raw.request({ cmd: 'ping' }).then((reply) => { order.push('first'); return reply; }),
            link.screenshot().then(() => { order.push('second'); }),
            raw.request({ cmd: 'ping' }).then((reply) => { order.push('third'); return reply; }),
        ]);
        assert.deepEqual(order, ['first', 'second', 'third']);
        // The fake helper counts a request that arrives while it still works on another one.
        assert.equal(done[2]!.fields.overlaps, 0);
    } finally {
        link.close();
    }
});

test('a helper error reply rejects only that request', async () => {
    const link = await DeviceHelperLink.start(fake());
    try {
        const raw = link as unknown as { request(message: object): Promise<unknown> };
        await assert.rejects(raw.request({ cmd: 'nope' }), /Device helper: unknown cmd 'nope'/);
        await link.ping();
    } finally {
        link.close();
    }
});

test('a command that times out fails and gives up on the helper; commands queued behind it fail too', async () => {
    const link = await DeviceHelperLink.start(fake('hang', { commandTimeoutMs: 200 }));
    const stuck = link.lockState();
    const queued = link.ping();
    await assert.rejects(stuck, /lockstate timed out after 200 ms/);
    await assert.rejects(queued, /abandoned|closed/);
    assert.equal(link.alive, false);
    await assert.rejects(link.ping(), /abandoned|closed/);
});

test('pending requests fail with the helper\'s last stderr lines when it exits', async () => {
    const link = await DeviceHelperLink.start(fake('die-on-touch'));
    await assert.rejects(
        link.touch(singleFingerFrames([{ x: 1, y: 1, t: 0 }])),
        /exited \(3\).*the phone went away/,
    );
    assert.equal(link.alive, false);
    await assert.rejects(link.ping(), /exited \(3\)/);
});

test('setup fails with the helper\'s error when it dies before ready', async () => {
    await assert.rejects(DeviceHelperLink.start(fake('die-in-setup')), /exited during setup \(1\).*no tunnel to the phone/);
});

test('setup times out when the helper never gets ready', async () => {
    await assert.rejects(DeviceHelperLink.start(fake('no-ready', { setupTimeoutMs: 1 })), /setup timed out/);
});

test('touches and buttons are refused below iOS 27, before anything is sent; screenshots are not', async () => {
    const link = await DeviceHelperLink.start(fake('old-ios'));
    try {
        await assert.rejects(link.touch(singleFingerFrames([{ x: 1, y: 1, t: 0 }])), /needs iOS 27\+.*26\.4/);
        await assert.rejects(link.button('home'), /needs iOS 27\+.*26\.4/);
        assert.deepEqual((await link.info()).open, [], 'no touch or button service was opened');
        assert.deepEqual([...await link.screenshot()], DVT_PNG, 'eyes work on any iOS');
    } finally {
        link.close();
    }
});

test('a service opens on the phone only when a command needs it: eyes never open the touch service', async () => {
    const link = await DeviceHelperLink.start(fake());
    try {
        assert.deepEqual((await link.info()).open, [], 'nothing is open after the start');
        await link.screenshot();
        await link.screenshot('coredevice');
        await link.kill('com.example.app');
        assert.deepEqual((await link.info()).open.sort(), ['capture', 'dvt']);
        await link.touch(singleFingerFrames([{ x: 1, y: 1, t: 0 }]));
        await link.button('lock');
        await link.lockState();
        assert.deepEqual((await link.info()).open.sort(), ['buttons', 'capture', 'dvt', 'lockstate', 'touch']);
        // release closes the named ones inside the live helper and says what is left.
        assert.deepEqual((await link.release(['touch', 'buttons', 'lockstate'])).sort(), ['capture', 'dvt']);
        assert.deepEqual((await link.info()).touchServiceId, null);
        // open is the other way round (for tools; no command needs it).
        assert.deepEqual((await link.open(['touch'])).sort(), ['capture', 'dvt', 'touch']);
        assert.deepEqual(await link.release(['touch', 'capture', 'dvt']), []);
        assert.deepEqual([...await link.screenshot()], DVT_PNG, 'the eyes go on');
    } finally {
        link.close();
    }
});

test('kill says whether the app was running, and rejects when it still runs', async () => {
    const link = await DeviceHelperLink.start(fake());
    try {
        assert.deepEqual(await link.kill('com.example.running'), { pid: 77, killed: true });
        assert.deepEqual(await link.kill('com.example.app'), { pid: 0, killed: false });
    } finally {
        link.close();
    }
    const stuck = await DeviceHelperLink.start(fake('stuck-app'));
    try {
        await assert.rejects(stuck.kill('com.example.app'), /DVT kill: com\.example\.app is still running/);
    } finally {
        stuck.close();
    }
});

test('a CoreDevice screenshot without the capture service says to mount the Developer Disk Image', async () => {
    const link = await DeviceHelperLink.start(fake('no-capture'));
    try {
        await assert.rejects(link.screenshot('coredevice'), /Developer Disk Image is probably not mounted.*mounter auto-mount --udid FAKE/);
        assert.deepEqual([...await link.screenshot('dvt')], DVT_PNG);
    } finally {
        link.close();
    }
});

test('RestartingHelperLink starts a new helper after the old one exits, and stop() waits for the process', async () => {
    let starts = 0;
    const modes = ['die-on-touch', 'normal'];
    const link = new RestartingHelperLink({ udid: 'FAKE' }, (options) => {
        starts += 1;
        return DeviceHelperLink.start({ ...options, ...fake(modes[starts - 1]) });
    });
    assert.deepEqual(await link.release(['touch']), [], 'nothing to release, and no helper is started for it');
    assert.equal(starts, 0);
    await link.ping();
    await assert.rejects(link.touch(singleFingerFrames([{ x: 1, y: 1, t: 0 }])), /exited/);
    await link.ping();
    assert.equal(starts, 2);
    assert.equal((await link.screenshot()).length > 0, true);
    assert.equal(link.lastScreenshot?.service, 'dvt');
    await link.stop();
    await assert.rejects(link.ping(), /closed/);
    assert.equal(starts, 2);
});

test('one helper per phone in a process: leases share the link, and the last one given back stops it', async () => {
    const udid = 'shared-helper-1';
    const built: DeviceHelperHandle[] = [];
    const create = () => { const link = fakeShared(); built.push(link); return link; };
    const eyes = leaseDeviceHelper(udid, create);
    const hands = leaseDeviceHelper(udid, create);
    const other = leaseDeviceHelper('shared-helper-2', create);
    assert.equal(built.length, 2, 'one link per phone');
    assert.equal(eyes.link, hands.link);
    assert.notEqual(eyes.link, other.link);
    assert.equal(deviceHelperLeases(udid), 2);
    await eyes.link.ping();
    await eyes.release();
    await eyes.release();
    assert.equal(deviceHelperLeases(udid), 1, 'giving a lease back twice counts once');
    await hands.link.ping();
    await hands.release();
    assert.equal(deviceHelperLeases(udid), 0);
    await assert.rejects(hands.link.ping(), /closed/, 'the helper is stopped');
    await other.release();
    // The next lease builds a new helper.
    const again = leaseDeviceHelper(udid, create);
    assert.equal(built.length, 3);
    await again.link.ping();
    await again.release();
});

test('the lock screen helper works on the phone\'s helper and closes touch, buttons and lock state again, leaving the eyes', async () => {
    const udid = 'shared-helper-lock';
    const eyes = leaseDeviceHelper(udid, () => fakeShared());
    try {
        await eyes.link.screenshot();
        const helper = await openLockScreenHelper(udid);
        assert.equal(deviceHelperLeases(udid), 2, 'the same helper process as the eyes');
        assert.equal(await helper.hands.isLocked(), true);
        await helper.hands.button('home');
        await helper.hands.perform([
            { type: 'pointerMove', duration: 0, x: 100, y: 200 },
            { type: 'pointerDown', button: 0 },
            { type: 'pause', duration: 20 },
            { type: 'pointerUp', button: 0 },
        ]);
        assert.deepEqual((await eyes.link.info()).open.sort(), ['buttons', 'dvt', 'lockstate', 'touch']);
        await helper.close();
        assert.deepEqual((await eyes.link.info()).open, ['dvt'], 'only the eyes\' channel is left');
        assert.equal(deviceHelperLeases(udid), 1);
        assert.deepEqual(LOCK_SCREEN_CHANNELS, ['touch', 'buttons', 'lockstate']);
    } finally {
        await eyes.release();
    }
    // Alone on the phone: the helper process stops with it.
    const alone = await openLockScreenHelper(udid, (target) => leaseDeviceHelper(target, () => fakeShared()));
    assert.equal(await alone.hands.isLocked(), true);
    await alone.close();
    assert.equal(deviceHelperLeases(udid), 0);
});

test('the DVT kill uses the helper the process already runs for the phone', async () => {
    const udid = 'shared-helper-kill';
    const held = leaseDeviceHelper(udid, () => fakeShared());
    try {
        assert.equal(await dvtKillApp(udid, 'com.example.running'), true);
        assert.equal(await dvtKillApp(udid, 'com.example.app'), false);
        assert.equal(deviceHelperLeases(udid), 1, 'its lease is given back');
        assert.deepEqual((await held.link.info()).open, ['dvt']);
    } finally {
        await held.release();
    }
    const stuck = leaseDeviceHelper('shared-helper-kill-2', () => fakeShared('stuck-app'));
    try {
        await assert.rejects(dvtKillApp('shared-helper-kill-2', 'com.example.app'), /DVT kill: com\.example\.app is still running/);
    } finally {
        await stuck.release();
    }
});

test('there is one Python helper and one Node link for it; the old helpers are gone', async () => {
    const devices = fileURLToPath(new URL('../src/devices/', import.meta.url));
    const files = (await readdir(devices, { recursive: true })).map((file) => file.split(path.sep).join('/'));
    assert.deepEqual(files.filter((file) => file.endsWith('.py')), ['helper/device_helper.py']);
    for (const gone of ['coredevice/hid-link.ts', 'coredevice/lock-screen-helper.ts', 'dvt-capture.ts', 'eyes/dvt-eyes.ts']) {
        assert.equal(files.includes(gone), false, `src/devices/${gone} is back`);
    }
    // Only the link starts the helper's interpreter.
    const starters: string[] = [];
    for (const file of files.filter((name) => name.endsWith('.ts'))) {
        if (/defaultPymobiledevice3Python\(\)|device_helper\.py', import\.meta/.test(await readFile(path.join(devices, file), 'utf8'))) starters.push(file);
    }
    assert.deepEqual(starters, ['helper/device-helper-link.ts']);
    // The helper never opens a media stream (it would set UIScreen.isCaptured on the phone).
    const code = (await readFile(realHelper, 'utf8')).split('"""').filter((_, index) => index % 2 === 0).join('');
    assert.doesNotMatch(code, /touch_session|media_stream|screen_stream|ScreenStream|MediaStream/);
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
spec = importlib.util.spec_from_file_location("device_helper", sys.argv[1])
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
