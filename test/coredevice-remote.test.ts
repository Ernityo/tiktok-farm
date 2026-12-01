import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import sharp from 'sharp';

import { pidsForApp, type DevicectlRunner } from '../src/devices/apps/devicectl.js';
import { DevicectlAppSession } from '../src/devices/apps/devicectl-app-session.js';
import { CoreDeviceRemoteControl } from '../src/devices/coredevice/coredevice-remote.js';
import { CoreDeviceHands, pointerActionsToFrames, TOUCH_SAMPLE_PERIOD_MS } from '../src/devices/hands/coredevice-hands.js';
import type { HidButtonAction, HidButtonName, HidDeviceInfo, HidFrame, HidLinkHandle, HidTouchResult } from '../src/devices/coredevice/hid-link.js';
import type { PointerAction } from '../src/devices/humanize.js';
import type { LastFrameStore } from '../src/devices/last-frame.js';
import { AppState, RemoteDeviceError } from '../src/devices/wda-remote.js';

const UDID = '00008110-0004189901FB801E';
const SCREEN = { width: 375, height: 667 };
const SETTINGS_URL = 'file:///Applications/Preferences.app/';

class FakeLink implements HidLinkHandle {
    touches: HidFrame[][] = [];
    buttons: Array<{ name: HidButtonName; action?: HidButtonAction; holdMs?: number }> = [];
    locked = false;
    /** Locks when the lock button is pressed (after `lockAfterPresses` presses). */
    lockAfterPresses = 1;
    screenshots = 0;
    failScreenshots = false;
    closed = false;
    png: Buffer;

    constructor(png: Buffer) { this.png = png; }

    async touch(frames: HidFrame[]): Promise<HidTouchResult> {
        this.touches.push(frames);
        return { sentMs: frames.map((frame) => frame.t), lateMs: 0, durationMs: frames.at(-1)!.t };
    }
    async button(name: HidButtonName, action?: HidButtonAction, holdMs?: number): Promise<void> {
        this.buttons.push({ name, action, holdMs });
        if (name === 'lock' && this.buttons.filter((b) => b.name === 'lock').length >= this.lockAfterPresses) this.locked = true;
    }
    async screenshot(): Promise<Buffer> {
        this.screenshots += 1;
        if (this.failScreenshots) throw new Error('DVT gone');
        return this.png;
    }
    async lockState(): Promise<{ locked: boolean }> { return { locked: this.locked }; }
    async info(): Promise<HidDeviceInfo> {
        return {
            udid: UDID, productVersion: '27.2.1', productType: 'iPhone14,6', buildVersion: 'X', touchServiceId: 1,
            display: { nativeSize: [750, 1334], pointSize: [375, 667], pointScale: 2 },
        };
    }
    async ping(): Promise<void> {}
    close(): void { this.closed = true; }
}

let pngCache: Buffer | undefined;
async function png(): Promise<Buffer> {
    pngCache ??= await sharp({ create: { width: 30, height: 40, channels: 3, background: { r: 10, g: 200, b: 30 } } }).png().toBuffer();
    return pngCache;
}

/**
 * A fake devicectl: Settings installed at SETTINGS_URL, running with `pids` (mutable). `calls` are the
 * arguments after `devicectl`, without the JSON output flag.
 */
function fakeDevicectl(state: { pids: number[]; installed?: boolean; calls: string[][] }): DevicectlRunner {
    const answer = fakeDevicectlResults(state);
    return async (command) => {
        assert.equal(command.command, 'xcrun');
        assert.equal(command.args[0], 'devicectl');
        const args = command.args.slice(1).filter((arg, index, all) => !(arg === '--json-output' || all[index - 1] === '--json-output'));
        return { stdout: JSON.stringify({ info: { outcome: 'success' }, result: await answer(args) }) };
    };
}

function fakeDevicectlResults(state: { pids: number[]; installed?: boolean; calls: string[][] }): (args: string[]) => Promise<Record<string, unknown>> {
    return async (args) => {
        state.calls.push(args);
        const joined = args.join(' ');
        if (joined.startsWith('device info apps')) {
            const bundle = args[args.indexOf('--bundle-id') + 1];
            return { apps: state.installed === false || bundle !== 'com.apple.Preferences' ? [] : [{ bundleIdentifier: bundle, url: SETTINGS_URL }] };
        }
        if (joined.startsWith('device info processes')) {
            return {
                runningProcesses: [
                    { executable: 'file:///sbin/launchd', processIdentifier: 1 },
                    { executable: 'file:///System/Library/ExtensionKit/Extensions/X.appex/X', processIdentifier: 7 },
                    ...state.pids.map((pid) => ({ executable: 'file:///Applications/Preferences.app/Preferences', processIdentifier: pid })),
                    { executable: 'file:///Applications/Preferences.app/PlugIns/Widget.appex/Widget', processIdentifier: 99 },
                ],
            };
        }
        if (joined.startsWith('device process terminate')) {
            const pid = Number(args[args.indexOf('--pid') + 1]);
            state.pids = state.pids.filter((p) => p !== pid);
            return {};
        }
        if (joined.startsWith('device process launch')) {
            if (args.includes('--terminate-existing') || !state.pids.length) state.pids = [state.pids.length ? state.pids[0] + 1 : 500];
            return { process: { processIdentifier: state.pids[0] } };
        }
        throw new Error(`unexpected devicectl ${joined}`);
    };
}

async function control(options: { pids?: number[]; passcode?: string; installed?: boolean } = {}) {
    const link = new FakeLink(await png());
    const ctl = { pids: options.pids ?? [], installed: options.installed, calls: [] as string[][] };
    const sleeps: number[] = [];
    const remote = new CoreDeviceRemoteControl({
        deviceUdid: UDID, link, devicectl: fakeDevicectl(ctl), passcode: options.passcode, lastFrames: null,
        sleep: async (ms) => { sleeps.push(ms); },
        passcodeKeypadLayout: { columnX: [90, 187, 285], rowY: [300, 380, 460, 540] },
    });
    return { remote, link, ctl, sleeps };
}

/** A seeded generator so jitter is reproducible. */
function seeded(seed = 1): () => number {
    let s = seed;
    return () => {
        s = (s * 16807) % 2147483647;
        return (s - 1) / 2147483646;
    };
}

function downContact(frame: HidFrame) { return frame.contacts[0]!; }

// ---- pointer actions → frames ----

test('a tap becomes touch-down, held samples every ~8.3 ms, and one release at the planned time', () => {
    const actions: PointerAction[] = [
        { type: 'pointerMove', duration: 0, x: 187.5, y: 333.5 },
        { type: 'pointerDown', button: 0 },
        { type: 'pause', duration: 100 },
        { type: 'pointerUp', button: 0 },
    ];
    const frames = pointerActionsToFrames(actions, SCREEN, { random: seeded() });
    assert.equal(frames[0]!.t, 0);
    const releases = frames.filter((frame) => !downContact(frame).down);
    assert.equal(releases.length, 1, 'exactly one release');
    assert.equal(frames.at(-1), releases[0], 'the release is last');
    assert.ok(Math.abs(frames.at(-1)!.t - 100) <= TOUCH_SAMPLE_PERIOD_MS / 2 + 1.5, `lift near 100 ms, got ${frames.at(-1)!.t}`);
    assert.equal(frames.length, 13, '12 down samples (0..91.7 ms) + the lift');
    for (const frame of frames) {
        const { x, y, id } = downContact(frame);
        assert.equal(id, 0);
        assert.deepEqual({ x, y }, { x: 32768, y: 32768 }, 'the finger stays still in 0–65535 space');
    }
    const gaps = frames.slice(1).map((frame, i) => frame.t - frames[i]!.t);
    assert.ok(gaps.every((gap) => gap > 5 && gap < 12), `gaps near 8.3 ms: ${gaps.join(', ')}`);
    assert.ok(gaps.some((gap) => Math.abs(gap - TOUCH_SAMPLE_PERIOD_MS) > 0.05), 'the cadence is jittered, not a perfect 8.333 ms');
});

test('without jitter the samples sit exactly on the 120 Hz grid', () => {
    const frames = pointerActionsToFrames([
        { type: 'pointerMove', duration: 0, x: 0, y: 0 },
        { type: 'pointerDown', button: 0 },
        { type: 'pause', duration: 50 },
        { type: 'pointerUp', button: 0 },
    ], SCREEN, { jitterSdMs: 0 });
    assert.deepEqual(frames.map((frame) => frame.t), [0, 8.33, 16.67, 25, 33.33, 41.67, 50]);
});

test('a swipe is interpolated along its moves and released at its end point', () => {
    const frames = pointerActionsToFrames([
        { type: 'pointerMove', duration: 0, x: 100, y: 500 },
        { type: 'pointerDown', button: 0 },
        { type: 'pause', duration: 50 },
        { type: 'pointerMove', duration: 200, x: 100, y: 100 },
        { type: 'pointerUp', button: 0 },
    ], SCREEN, { jitterSdMs: 0 });
    const ys = frames.map((frame) => downContact(frame).y);
    const hidY = (y: number) => Math.round((y / 667) * 65535);
    assert.equal(ys[0], hidY(500));
    // Held during the 50 ms touch-down pause.
    assert.equal(frames.filter((frame) => frame.t <= 50).every((frame) => downContact(frame).y === hidY(500)), true);
    // Then moves up monotonically.
    for (let i = 1; i < ys.length; i += 1) assert.ok(ys[i]! <= ys[i - 1]!);
    const mid = frames.find((frame) => frame.t === 150)!;
    assert.equal(downContact(mid).y, hidY(300), 'halfway through the move is halfway along');
    const last = frames.at(-1)!;
    assert.deepEqual(downContact(last), { id: 0, x: Math.round((100 / 375) * 65535), y: hidY(100), down: false });
    assert.equal(last.t, 250);
    assert.ok(frames.every((frame) => frame.contacts.every((c) => c.x >= 0 && c.x <= 65535 && c.y >= 0 && c.y <= 65535)));
});

test('moves and pauses before touch-down only place the finger and delay it', () => {
    const frames = pointerActionsToFrames([
        { type: 'pointerMove', duration: 0, x: 10, y: 10 },
        { type: 'pause', duration: 40 },
        { type: 'pointerMove', duration: 20, x: 375, y: 667 },
        { type: 'pointerDown', button: 0 },
        { type: 'pointerUp', button: 0 },
    ], SCREEN, { jitterSdMs: 0 });
    assert.equal(frames[0]!.t, 60);
    assert.deepEqual(downContact(frames[0]!), { id: 0, x: 65535, y: 65535, down: true });
    assert.equal(frames.length, 2, 'a 0 ms press still lasts one sample');
    assert.equal(frames[1]!.t, 68.33);
});

test('a tap sequence is one timeline with the finger up between taps', () => {
    const frames = pointerActionsToFrames([
        { type: 'pointerMove', duration: 0, x: 50, y: 600 },
        { type: 'pointerDown', button: 0 },
        { type: 'pause', duration: 80 },
        { type: 'pointerUp', button: 0 },
        { type: 'pause', duration: 120 },
        { type: 'pointerMove', duration: 0, x: 300, y: 600 },
        { type: 'pointerDown', button: 0 },
        { type: 'pause', duration: 70 },
        { type: 'pointerUp', button: 0 },
    ], SCREEN, { random: seeded(7) });
    const releases = frames.map((frame, i) => ({ i, down: downContact(frame).down })).filter((entry) => !entry.down);
    assert.equal(releases.length, 2);
    const secondDown = frames[releases[0]!.i + 1]!;
    assert.equal(secondDown.t, 200, 'second touch-down after the 80 ms hold and the 120 ms gap');
    assert.equal(downContact(secondDown).x, Math.round((300 / 375) * 65535));
    for (let i = 1; i < frames.length; i += 1) assert.ok(frames[i]!.t >= frames[i - 1]!.t, 'times never go back');
});

test('refuses gestures that leave the finger down or are malformed', () => {
    assert.throws(() => pointerActionsToFrames([
        { type: 'pointerMove', duration: 0, x: 1, y: 1 },
        { type: 'pointerDown', button: 0 },
        { type: 'pause', duration: 10 },
    ], SCREEN), /finger still down/);
    assert.throws(() => pointerActionsToFrames([
        { type: 'pointerDown', button: 0 },
        { type: 'pointerDown', button: 0 },
        { type: 'pointerUp', button: 0 },
    ], SCREEN), /already down/);
    assert.throws(() => pointerActionsToFrames([{ type: 'pointerUp', button: 0 }], SCREEN), /without a finger down/);
    assert.throws(() => pointerActionsToFrames([
        { type: 'pointerDown', button: 0 },
        { type: 'pause', duration: 61_000 },
        { type: 'pointerUp', button: 0 },
    ], SCREEN), /too long/);
});

// ---- touch and actions through the link ----

test('touch().perform sends one helper timeline; a humanized tap and swipe give sane timelines', async () => {
    const { remote, link } = await control();
    await remote.touch(UDID).perform([
        { type: 'pointerMove', duration: 0, x: 20, y: 20 },
        { type: 'pointerDown', button: 0 },
        { type: 'pause', duration: 90 },
        { type: 'pointerUp', button: 0 },
    ]);
    assert.equal(link.touches.length, 1);

    await remote.performAction(UDID, { type: 'tap', x: 187, y: 470, humanize: true });
    const tap = link.touches[1]!;
    assert.ok(tap.at(-1)!.t >= 45 && tap.at(-1)!.t <= 180, `tap hold ${tap.at(-1)!.t} ms`);
    assert.equal(new Set(tap.map((frame) => `${downContact(frame).x},${downContact(frame).y}`)).size, 1, 'a tap does not move');
    assert.deepEqual({ x: downContact(tap[0]!).x, y: downContact(tap[0]!).y }, { x: Math.round((187 / 375) * 65535), y: Math.round((470 / 667) * 65535) });

    await remote.performAction(UDID, { type: 'swipe', startX: 200, startY: 520, endX: 200, endY: 220, durationMs: 300, humanize: 'path' });
    const swipe = link.touches[2]!;
    const lastT = swipe.at(-1)!.t;
    assert.ok(lastT > 300 - 10 && lastT < 300 + 10, `swipe lasts its planned 300 ms (got ${lastT})`);
    assert.equal(downContact(swipe[0]!).y, Math.round((520 / 667) * 65535), "'path' keeps the start point");
    assert.equal(downContact(swipe.at(-1)!).y, Math.round((220 / 667) * 65535), "'path' keeps the end point");
    assert.ok(swipe.length > 30, 'sampled at ~120 Hz');
    assert.ok(new Set(swipe.map((frame) => downContact(frame).x)).size > 1, 'the path bows sideways');

    await assert.rejects(remote.performAction(UDID, { type: 'tap', x: 400, y: 10 }), /outside the device screen/);
    assert.equal(link.touches.length, 3);
});

test('actions that never touch the screen just wait', async () => {
    const { remote, link, sleeps } = await control();
    await remote.touch(UDID).perform([{ type: 'pause', duration: 120 }]);
    assert.equal(link.touches.length, 0);
    assert.deepEqual(sleeps, [120]);
});

test('buttons: home, volume, lock (short press, checked), wake only when locked', async () => {
    const { remote, link } = await control();
    await remote.performAction(UDID, { type: 'home' });
    await remote.performAction(UDID, { type: 'volumeUp' });
    await remote.performAction(UDID, { type: 'volumeDown' });
    assert.deepEqual(link.buttons.map((b) => b.name), ['home', 'volumeUp', 'volumeDown']);

    await remote.performAction(UDID, { type: 'wake' });
    assert.equal(link.buttons.length, 3, 'wake presses nothing on an unlocked phone');

    await remote.performAction(UDID, { type: 'lock' });
    const lock = link.buttons.at(-1)!;
    assert.equal(lock.name, 'lock');
    assert.ok(lock.holdMs! < 300, 'a short press (a long hold opens Siri)');
    assert.equal(await remote.isLocked(UDID), true);

    await remote.performAction(UDID, { type: 'lock' });
    assert.equal(link.buttons.filter((b) => b.name === 'lock').length, 1, 'locking a locked phone presses nothing');

    await remote.performAction(UDID, { type: 'wake' });
    assert.equal(link.buttons.at(-1)!.name, 'home', 'wake on a locked phone is one Home press');
});

test('lock presses a second time when the first press did not take, then gives up', async () => {
    const { remote, link } = await control();
    link.lockAfterPresses = 2;
    await remote.lock(UDID);
    assert.equal(link.buttons.filter((b) => b.name === 'lock').length, 2);

    const second = await control();
    second.link.lockAfterPresses = 99;
    await assert.rejects(second.remote.lock(UDID), /did not lock/);
});

test('unlock on a Home-button phone: Home, Home, "Use Passcode", then the keys where they are seen', async () => {
    const { remote, link } = await control({ passcode: '1590' });
    const screens = {
        dark: await readFile(new URL('./fixtures/lock-screen/se3-dark.png', import.meta.url)),
        lock: await readFile(new URL('./fixtures/lock-screen/se3-lock.jpg', import.meta.url)),
        touchId: await readFile(new URL('./fixtures/lock-screen/se3-touch-id.jpg', import.meta.url)),
        keypad: await readFile(new URL('./fixtures/lock-screen/se3-keypad.jpg', import.meta.url)),
    };
    // The phone: Home wakes it, Home again shows Touch ID, a tap on "Use Passcode" shows the keypad, four digits unlock.
    let screen: keyof typeof screens = 'dark';
    let digits = 0;
    link.locked = true;
    link.png = screens.dark;
    const press = link.button.bind(link);
    link.button = async (name, action, holdMs) => {
        await press(name, action, holdMs);
        if (name === 'home') screen = screen === 'dark' ? 'lock' : 'touchId';
        link.png = screens[screen];
    };
    const touch = link.touch.bind(link);
    link.touch = async (frames) => {
        const result = await touch(frames);
        if (screen === 'touchId') screen = 'keypad';
        else if (screen === 'keypad') digits += 1;
        if (digits === 4) link.locked = false;
        link.png = screens[screen];
        return result;
    };
    await remote.unlock(UDID);
    assert.deepEqual(link.buttons.map((b) => b.name), ['home', 'home']);
    assert.equal(link.touches.length, 5, 'the "Use Passcode" tap + four digits, no swipe');
    const at = (frames: HidFrame[]) => ({ x: Math.round((downContact(frames[0]!).x / 65535) * 375), y: Math.round((downContact(frames[0]!).y / 65535) * 667) });
    const near = (point: { x: number; y: number }, x: number, y: number) => Math.hypot(point.x - x, point.y - y) <= 2;
    assert.ok(near(at(link.touches[0]!), 188, 391), 'the tap is on the "Use Passcode" line');
    // The keys of 1, 5, 9, 0 as seen on the screenshot (not the control's made-up layout).
    const expected = [[84, 244], [188, 332], [291, 420], [188, 508]];
    link.touches.slice(1).forEach((frames, index) => {
        assert.ok(near(at(frames), expected[index]![0]!, expected[index]![1]!), `digit ${index}: ${JSON.stringify(at(frames))}`);
        assert.equal(frames.filter((frame) => downContact(frame).down).every((frame) => Math.abs(downContact(frame).y - downContact(frames[0]!).y) < 700), true, 'a tap, not a swipe');
    });
    assert.equal(await remote.isLocked(UDID), false);
});

test('Home on a locked phone does not mark the front app as left; Home on an unlocked one does', async () => {
    const { remote, link } = await control({ pids: [10] });
    await remote.activateApp(UDID, 'com.apple.Preferences');
    assert.equal(await remote.appState(UDID, 'com.apple.Preferences'), AppState.runningForeground);
    link.locked = true;
    await remote.hands.button('home');
    assert.equal(await remote.appState(UDID, 'com.apple.Preferences'), AppState.runningForeground);
    link.locked = false;
    await remote.hands.goHome();
    assert.equal(await remote.appState(UDID, 'com.apple.Preferences'), AppState.runningBackground);
});

test('unlock does nothing on an unlocked phone and refuses a non-numeric passcode', async () => {
    const { remote, link } = await control({ passcode: '12ab' });
    await remote.unlock(UDID);
    assert.equal(link.buttons.length + link.touches.length + link.screenshots, 0);
    link.locked = true;
    await assert.rejects(remote.unlock(UDID), /only digits/);
    assert.equal(link.buttons.length + link.touches.length, 0);
});

// ---- screen ----

test('screen info comes from the display info; screenshots are the helper PNG', async () => {
    const { remote, link } = await control();
    assert.deepEqual(await remote.getScreenInfo(UDID), { screenSize: { width: 375, height: 667 }, scale: 2 });
    const image = await png();
    assert.deepEqual(await remote.captureScreen(UDID), image);
    assert.deepEqual(await remote.getScreenshot(UDID), image);
    assert.deepEqual(await remote.getLosslessScreenshot(UDID), image);
    assert.equal(link.screenshots, 3);
    link.failScreenshots = true;
    await assert.rejects(remote.captureScreen(UDID), (error: unknown) => error instanceof RemoteDeviceError && /DVT gone/.test(error.message));
});

test('captureScreen and getLosslessScreenshot go through the eyes, which keep the last frame; getScreenshot does not', async () => {
    const link = new FakeLink(await png());
    const recorded: string[] = [];
    const lastFrames = { record(udid: string) { recorded.push(udid); return Promise.resolve(); } } as unknown as LastFrameStore;
    const remote = new CoreDeviceRemoteControl({ deviceUdid: UDID, link, devicectl: fakeDevicectl({ pids: [], calls: [] }), lastFrames });
    await remote.captureScreen(UDID);
    await remote.getLosslessScreenshot(UDID);
    await remote.eyes.frame();
    await remote.getScreenshot(UDID);
    assert.equal(link.screenshots, 4);
    assert.deepEqual(recorded, [UDID, UDID, UDID]);

    const asked: string[] = [];
    const eyes = { frame: async () => { asked.push('frame'); return Buffer.from('f'); }, lossless: async () => { asked.push('lossless'); return Buffer.from('l'); }, close: async () => undefined };
    const injected = new CoreDeviceRemoteControl({ deviceUdid: UDID, link, devicectl: fakeDevicectl({ pids: [], calls: [] }), eyes });
    await injected.captureScreen(UDID);
    await injected.getLosslessScreenshot(UDID);
    assert.deepEqual(asked, ['frame', 'lossless']);
});

test('the MJPEG stream sends JPEG parts in WDA format until aborted', async () => {
    const link = new FakeLink(await png());
    const remote = new CoreDeviceRemoteControl({ deviceUdid: UDID, link, devicectl: fakeDevicectl({ pids: [], calls: [] }), lastFrames: null, mjpegFps: 50 });
    const abort = new AbortController();
    const response = await remote.getMjpegStream(UDID, abort.signal);
    assert.equal(response.headers.get('content-type'), 'multipart/x-mixed-replace; boundary=BoundaryString');
    const reader = response.body!.getReader();
    const parts: Buffer[] = [];
    for (let i = 0; i < 3; i += 1) {
        const { value, done } = await reader.read();
        assert.equal(done, false);
        parts.push(Buffer.from(value!));
    }
    for (const part of parts) {
        const headerEnd = part.indexOf('\r\n\r\n');
        const header = part.subarray(0, headerEnd).toString('latin1');
        assert.match(header, /^--BoundaryString\r\nContent-type: image\/jpeg\r\nContent-Length: \d+$/);
        const length = Number(/Content-Length: (\d+)/.exec(header)![1]);
        const jpeg = part.subarray(headerEnd + 4, headerEnd + 4 + length);
        assert.equal(jpeg[0], 0xff);
        assert.equal(jpeg[1], 0xd8, 'a JPEG');
        assert.equal((await sharp(jpeg).metadata()).width, 30);
    }
    abort.abort();
    let done = false;
    for (let i = 0; i < 3 && !done; i += 1) done = (await reader.read()).done;
    assert.equal(done, true, 'the stream ends after abort');
    const taken = link.screenshots;
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(link.screenshots, taken, 'no more screenshots after abort');
});

test('the MJPEG stream throws at once when the first screenshot fails, and stops when the reader cancels', async () => {
    const link = new FakeLink(await png());
    link.failScreenshots = true;
    const remote = new CoreDeviceRemoteControl({ deviceUdid: UDID, link, devicectl: fakeDevicectl({ pids: [], calls: [] }), lastFrames: null, mjpegFps: 50 });
    await assert.rejects(remote.getMjpegStream(UDID), /DVT gone/);
    link.failScreenshots = false;
    const response = await remote.getMjpegStream(UDID);
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();
    const taken = link.screenshots;
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.ok(link.screenshots <= taken + 1);
});

// ---- apps (devicectl) ----

test('launch relaunches from cold, activate brings to front, with the right devicectl arguments', async () => {
    const { remote, ctl } = await control({ pids: [100] });
    await remote.launchApp(UDID, 'com.apple.Preferences');
    assert.deepEqual(ctl.calls.at(-1), ['device', 'process', 'launch', '--device', UDID, '--terminate-existing', 'com.apple.Preferences']);
    assert.deepEqual(ctl.pids, [101], 'a fresh process');
    await remote.activateApp(UDID, 'com.apple.Preferences');
    assert.deepEqual(ctl.calls.at(-1), ['device', 'process', 'launch', '--device', UDID, 'com.apple.Preferences']);
    assert.deepEqual(ctl.pids, [101], 'the same process');
});

test('appState: unknown when not installed, notRunning, foreground after this control opened it, background after Home', async () => {
    const { remote, ctl } = await control({ pids: [] });
    assert.equal(await remote.appState(UDID, 'com.example.missing'), AppState.unknown);
    assert.equal(await remote.appState(UDID, 'com.apple.Preferences'), AppState.notRunning);
    ctl.pids = [42];
    assert.equal(await remote.appState(UDID, 'com.apple.Preferences'), AppState.runningBackground, 'running, not known to be in front');
    await remote.activateApp(UDID, 'com.apple.Preferences');
    assert.equal(await remote.appState(UDID, 'com.apple.Preferences'), AppState.runningForeground);
    await remote.performAction(UDID, { type: 'home' });
    assert.equal(await remote.appState(UDID, 'com.apple.Preferences'), AppState.runningBackground);
    assert.deepEqual(ctl.calls.find((args) => args[2] === 'apps'), ['device', 'info', 'apps', '--device', UDID, '--include-default-apps', '--bundle-id', 'com.example.missing']);
    assert.deepEqual(ctl.calls.find((args) => args[2] === 'processes'), ['device', 'info', 'processes', '--device', UDID]);
});

test('terminateApp signals the app process (not its extensions) and reports whether it ran', async () => {
    const { remote, ctl } = await control({ pids: [42] });
    assert.equal(await remote.terminateApp(UDID, 'com.apple.Preferences'), true);
    const terminates = ctl.calls.filter((args) => args[2] === 'terminate');
    assert.deepEqual(terminates, [['device', 'process', 'terminate', '--device', UDID, '--pid', '42']]);
    assert.equal(await remote.terminateApp(UDID, 'com.apple.Preferences'), false);
});

test('openUrl passes the URL to the app; http(s) without an app opens Safari, other schemes need one', async () => {
    const { remote, ctl } = await control({ pids: [42] });
    await remote.openUrl(UDID, 'App-prefs:General', { bundleId: 'com.apple.Preferences' });
    assert.deepEqual(ctl.calls.at(-1), ['device', 'process', 'launch', '--device', UDID, '--payload-url', 'App-prefs:General', 'com.apple.Preferences']);
    assert.equal(await remote.appState(UDID, 'com.apple.Preferences'), AppState.runningForeground);
    await remote.openUrl(UDID, 'https://example.com/a');
    assert.deepEqual(ctl.calls.at(-1)!.slice(-3), ['--payload-url', 'https://example.com/a', 'com.apple.mobilesafari']);
    await assert.rejects(remote.openUrl(UDID, 'snssdk1233://x'), /bundle id/);
});

test('openApp sessions: launch or activate, alive while the process runs, close terminates only when asked', async () => {
    const { remote, ctl } = await control({ pids: [] });
    const session = await remote.openApp(UDID, 'com.apple.Preferences', { launch: true });
    assert.ok(ctl.calls.at(-1)!.includes('--terminate-existing'));
    assert.equal(await session.isAlive(), true);
    await session.close();
    assert.equal(ctl.pids.length, 0, 'launch: true terminates on close by default');
    assert.equal(await session.isAlive(), false);

    const attached = await remote.openApp(UDID, 'com.apple.Preferences', { launch: false });
    assert.ok(!ctl.calls.at(-1)!.includes('--terminate-existing'));
    await attached.close();
    assert.equal(ctl.pids.length, 1, 'launch: false leaves the app running');
    ctl.pids = [];
    await attached.activate();
    assert.equal(ctl.pids.length, 1, 'activate relaunches a closed app');
});

test('pidsForApp matches the bundle executable across /var and /private/var, not extensions', () => {
    const processes = [
        { executable: 'file:///private/var/containers/Bundle/Application/AB/TikTok.app/TikTok', processIdentifier: 5 },
        { executable: 'file:///private/var/containers/Bundle/Application/AB/TikTok.app/PlugIns/Share.appex/Share', processIdentifier: 6 },
        { executable: 'file:///var/containers/Bundle/Application/CD/Other.app/Other', processIdentifier: 7 },
    ];
    assert.deepEqual(pidsForApp(processes, 'file:///var/containers/Bundle/Application/AB/TikTok.app/'), [5]);
    assert.deepEqual(pidsForApp(processes, 'file:///private/var/containers/Bundle/Application/AB/TikTok.app'), [5]);
});

test('the control delegates to its hands: can, limits, perform, button, apps', async () => {
    const { remote, link, ctl } = await control({ pids: [42] });
    const hands = remote.hands;
    assert.ok(hands instanceof CoreDeviceHands);
    assert.deepEqual(hands.can, { buttons: true, lockState: true, unlock: true });
    assert.deepEqual(hands.limits, {});
    assert.deepEqual(hands.occlusion(), []);
    await hands.perform([
        { type: 'pointerMove', duration: 0, x: 20, y: 20 },
        { type: 'pointerDown', button: 0 },
        { type: 'pause', duration: 90 },
        { type: 'pointerUp', button: 0 },
    ]);
    assert.equal(link.touches.length, 1);
    assert.equal(await hands.performTapSequence([
        { type: 'pointerMove', duration: 0, x: 20, y: 20 }, { type: 'pointerDown', button: 0 }, { type: 'pause', duration: 60 }, { type: 'pointerUp', button: 0 },
        { type: 'pause', duration: 80 },
        { type: 'pointerMove', duration: 0, x: 60, y: 20 }, { type: 'pointerDown', button: 0 }, { type: 'pause', duration: 60 }, { type: 'pointerUp', button: 0 },
    ]), true);
    assert.equal(link.touches.length, 2, 'a tap sequence is one timeline');
    assert.equal(await hands.isLocked(), false);

    const session = await hands.openApp('com.apple.Preferences', { launch: false, terminateOnClose: false });
    assert.ok(session instanceof DevicectlAppSession);
    assert.equal(await hands.appState('com.apple.Preferences'), AppState.runningForeground);
    await hands.button('volumeUp');
    assert.equal(await hands.appState('com.apple.Preferences'), AppState.runningForeground, 'a volume press leaves the app in front');
    await hands.button('home');
    assert.deepEqual(link.buttons.map((b) => b.name), ['volumeUp', 'home']);
    assert.equal(await hands.appState('com.apple.Preferences'), AppState.runningBackground);
    await hands.activateApp('com.apple.Preferences');
    assert.deepEqual(ctl.calls.at(-1), ['device', 'process', 'launch', '--device', UDID, 'com.apple.Preferences']);
    await hands.button('lock');
    assert.ok(link.buttons.at(-1)!.holdMs! < 300, 'the lock press is short');
    assert.equal(await hands.appState('com.apple.Preferences'), AppState.runningBackground);
    await assert.rejects(hands.launchApp('bad id; rm'), (error: unknown) => error instanceof RemoteDeviceError && /Not a bundle id/.test(error.message));
});

test('every method refuses another phone', async () => {
    const { remote, link, ctl } = await control();
    const other = '00008030-00096C380238802E';
    assert.throws(() => remote.touch(other), /not configured for this device/);
    await assert.rejects(remote.performAction(other, { type: 'home' }), /not configured/);
    await assert.rejects(remote.captureScreen(other), /not configured/);
    await assert.rejects(remote.getMjpegStream(other), /not configured/);
    await assert.rejects(remote.isLocked(other), /not configured/);
    await assert.rejects(remote.launchApp(other, 'com.apple.Preferences'), /not configured/);
    await assert.rejects(remote.openApp(other, 'com.apple.Preferences', { launch: false }), /not configured/);
    await assert.rejects(remote.typeText(other, 'hi'), /not configured/);
    assert.equal(link.buttons.length + link.touches.length + link.screenshots + ctl.calls.length, 0);
    remote.close();
    assert.equal(link.closed, true);
});
