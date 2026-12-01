// The hands of a CoreDevice phone (src/devices/hands/coredevice-hands.ts) on a fake helper link and a fake
// devicectl, reached the way brain code reaches them: a Phone from openCoreDevicePhone, performAction, the skills.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import sharp from 'sharp';

import { pidsForApp, type DevicectlRunner } from '../src/devices/apps/devicectl.js';
import { DevicectlAppSession } from '../src/devices/apps/devicectl-app-session.js';
import { CoreDeviceHands, pointerActionsToFrames, TOUCH_SAMPLE_PERIOD_MS } from '../src/devices/hands/coredevice-hands.js';
import type { DeviceHelperHandle, HelperChannel, HelperDeviceInfo, HidButtonAction, HidButtonName, HidFrame, HidTouchResult, KillResult } from '../src/devices/helper/device-helper-link.js';
import type { PointerAction } from '../src/devices/humanize.js';
import type { LastFrameStore } from '../src/devices/eyes/last-frame.js';
import { openCoreDevicePhone } from '../src/devices/open-phone.js';
import { AppState, RemoteDeviceError } from '../src/devices/phone.js';
import type { RegisteredDevice } from '../src/devices/registry.js';
import { performAction } from '../src/devices/skills/actions.js';
import { lock, unlock } from '../src/devices/skills/unlock.js';

/** The udid the fake devicectl is asked about; every rig gets its own (see rig). */
let UDID = '';
const SCREEN = { width: 375, height: 667 };
const SETTINGS_URL = 'file:///Applications/Preferences.app/';

class FakeLink implements DeviceHelperHandle {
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
    async info(): Promise<HelperDeviceInfo> {
        return {
            udid: UDID, productVersion: '27.2.1', productType: 'iPhone14,6', buildVersion: 'X', touchServiceId: 1,
            display: { nativeSize: [750, 1334], pointSize: [375, 667], pointScale: 2 }, open: [],
        };
    }
    async ping(): Promise<void> {}
    async kill(_bundleId: string): Promise<KillResult> { return { pid: 0, killed: false }; }
    async release(_channels: readonly HelperChannel[]): Promise<HelperChannel[]> { return []; }
    close(): void { this.closed = true; }
    async stop(): Promise<void> { this.closed = true; }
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

/** A keypad that is not the one on the screenshots: the unlock must tap the keys it sees. */
const MADE_UP_KEYPAD = { columnX: [90, 187, 285] as [number, number, number], rowY: [300, 380, 460, 540] as [number, number, number, number] };
let rigs = 0;

/**
 * A CoreDevice Phone from openCoreDevicePhone on a fake helper link and a fake devicectl. openPhone shares one
 * helper per udid in a process, so every rig is its own phone (UDID is set to it).
 */
async function rig(options: { pids?: number[]; passcode?: string; installed?: boolean; lastFrames?: LastFrameStore | null } = {}) {
    rigs += 1;
    UDID = `00008110-0004189901FB8${String(rigs).padStart(3, '0')}`;
    const link = new FakeLink(await png());
    const ctl = { pids: options.pids ?? [], installed: options.installed, calls: [] as string[][] };
    const sleeps: number[] = [];
    const sleep = async (ms: number) => { sleeps.push(ms); };
    const device: RegisteredDevice = { name: 'SE3', udid: UDID, hands: 'coredevice', ...(options.passcode ? { passcode: options.passcode } : {}), pluginData: {} };
    const phone = await openCoreDevicePhone(device, {
        env: {}, lastFrames: options.lastFrames ?? null,
        coreDevice: { link: () => link, devicectl: fakeDevicectl(ctl), sleep },
    });
    return { phone, hands: phone.hands, link, ctl, sleeps, sleep };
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
    const { phone, hands, link } = await rig();
    await hands.perform([
        { type: 'pointerMove', duration: 0, x: 20, y: 20 },
        { type: 'pointerDown', button: 0 },
        { type: 'pause', duration: 90 },
        { type: 'pointerUp', button: 0 },
    ]);
    assert.equal(link.touches.length, 1);

    await performAction(phone, { type: 'tap', x: 187, y: 470, humanize: true });
    const tap = link.touches[1]!;
    assert.ok(tap.at(-1)!.t >= 45 && tap.at(-1)!.t <= 180, `tap hold ${tap.at(-1)!.t} ms`);
    assert.equal(new Set(tap.map((frame) => `${downContact(frame).x},${downContact(frame).y}`)).size, 1, 'a tap does not move');
    assert.deepEqual({ x: downContact(tap[0]!).x, y: downContact(tap[0]!).y }, { x: Math.round((187 / 375) * 65535), y: Math.round((470 / 667) * 65535) });

    await performAction(phone, { type: 'swipe', startX: 200, startY: 520, endX: 200, endY: 220, durationMs: 300, humanize: 'path' });
    const swipe = link.touches[2]!;
    const lastT = swipe.at(-1)!.t;
    assert.ok(lastT > 300 - 10 && lastT < 300 + 10, `swipe lasts its planned 300 ms (got ${lastT})`);
    assert.equal(downContact(swipe[0]!).y, Math.round((520 / 667) * 65535), "'path' keeps the start point");
    assert.equal(downContact(swipe.at(-1)!).y, Math.round((220 / 667) * 65535), "'path' keeps the end point");
    assert.ok(swipe.length > 30, 'sampled at ~120 Hz');
    assert.ok(new Set(swipe.map((frame) => downContact(frame).x)).size > 1, 'the path bows sideways');

    await assert.rejects(performAction(phone, { type: 'tap', x: 400, y: 10 }), /outside the device screen/);
    assert.equal(link.touches.length, 3);
});

test('actions that never touch the screen just wait', async () => {
    const { phone, hands, link, sleeps } = await rig();
    await hands.perform([{ type: 'pause', duration: 120 }]);
    assert.equal(link.touches.length, 0);
    assert.deepEqual(sleeps, [120]);
});

test('buttons: home, volume, lock (short press, checked), wake only when locked', async () => {
    const { phone, hands, link } = await rig();
    await performAction(phone, { type: 'home' });
    await performAction(phone, { type: 'volumeUp' });
    await performAction(phone, { type: 'volumeDown' });
    assert.deepEqual(link.buttons.map((b) => b.name), ['home', 'volumeUp', 'volumeDown']);

    await performAction(phone, { type: 'wake' });
    assert.equal(link.buttons.length, 3, 'wake presses nothing on an unlocked phone');

    await performAction(phone, { type: 'lock' });
    const lock = link.buttons.at(-1)!;
    assert.equal(lock.name, 'lock');
    assert.ok(lock.holdMs! < 300, 'a short press (a long hold opens Siri)');
    assert.equal(await hands.isLocked(), true);

    await performAction(phone, { type: 'lock' });
    assert.equal(link.buttons.filter((b) => b.name === 'lock').length, 1, 'locking a locked phone presses nothing');

    await performAction(phone, { type: 'wake' });
    assert.equal(link.buttons.at(-1)!.name, 'home', 'wake on a locked phone is one Home press');
});

test('lock presses a second time when the first press did not take, then gives up', async () => {
    const { hands, link, sleep } = await rig();
    link.lockAfterPresses = 2;
    await lock(hands, { sleep });
    assert.equal(link.buttons.filter((b) => b.name === 'lock').length, 2);

    const second = await rig();
    second.link.lockAfterPresses = 99;
    await assert.rejects(lock(second.hands, { sleep: second.sleep }), /did not lock/);
});

test('unlock on a Home-button phone: Home, Home, "Use Passcode", then the keys where they are seen', async () => {
    const { phone, hands, link, sleep } = await rig({ passcode: '1590' });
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
    await unlock(phone.eyes, hands, { passcode: '1590', keypad: MADE_UP_KEYPAD, screen: phone.screen, sleep });
    assert.deepEqual(link.buttons.map((b) => b.name), ['home', 'home']);
    assert.equal(link.touches.length, 5, 'the "Use Passcode" tap + four digits, no swipe');
    const at = (frames: HidFrame[]) => ({ x: Math.round((downContact(frames[0]!).x / 65535) * 375), y: Math.round((downContact(frames[0]!).y / 65535) * 667) });
    const near = (point: { x: number; y: number }, x: number, y: number) => Math.hypot(point.x - x, point.y - y) <= 2;
    assert.ok(near(at(link.touches[0]!), 188, 391), 'the tap is on the "Use Passcode" line');
    // The keys of 1, 5, 9, 0 as seen on the screenshot (not the made-up layout given to the skill).
    const expected = [[84, 244], [188, 332], [291, 420], [188, 508]];
    link.touches.slice(1).forEach((frames, index) => {
        assert.ok(near(at(frames), expected[index]![0]!, expected[index]![1]!), `digit ${index}: ${JSON.stringify(at(frames))}`);
        assert.equal(frames.filter((frame) => downContact(frame).down).every((frame) => Math.abs(downContact(frame).y - downContact(frames[0]!).y) < 700), true, 'a tap, not a swipe');
    });
    assert.equal(await hands.isLocked(), false);
});

test('Home on a locked phone does not mark the front app as left; Home on an unlocked one does', async () => {
    const { phone, hands, link } = await rig({ pids: [10] });
    await hands.activateApp('com.apple.Preferences');
    assert.equal(await hands.appState('com.apple.Preferences'), AppState.runningForeground);
    link.locked = true;
    await hands.button('home');
    assert.equal(await hands.appState('com.apple.Preferences'), AppState.runningForeground);
    link.locked = false;
    await hands.goHome();
    assert.equal(await hands.appState('com.apple.Preferences'), AppState.runningBackground);
});

test('unlock does nothing on an unlocked phone and refuses a non-numeric passcode', async () => {
    const { phone, hands, link } = await rig({ passcode: '12ab' });
    // phone.unlock(): the skill with the entry's passcode.
    await phone.unlock();
    assert.equal(link.buttons.length + link.touches.length + link.screenshots, 0);
    link.locked = true;
    await assert.rejects(phone.unlock(), /only digits/);
    assert.equal(link.buttons.length + link.touches.length, 0);
});

// ---- screen ----

test('the screen size comes from the display info, read once at open; the eyes return the helper PNG', async () => {
    const { phone, link } = await rig();
    assert.deepEqual(phone.screen, { screenSize: { width: 375, height: 667 }, scale: 2 });
    assert.equal(phone.eyesKind, 'helper');
    const image = await png();
    assert.deepEqual(await phone.eyes.frame(), image);
    assert.deepEqual(await phone.eyes.lossless(), image);
    assert.equal(link.screenshots, 2);
    link.failScreenshots = true;
    await assert.rejects(phone.eyes.frame(), (error: unknown) => error instanceof RemoteDeviceError && /DVT gone/.test(error.message));
});

test('the eyes of an opened phone keep every image as the last frame', async () => {
    const recorded: string[] = [];
    const lastFrames = { record(udid: string) { recorded.push(udid); return Promise.resolve(); } } as unknown as LastFrameStore;
    const { phone, link } = await rig({ lastFrames });
    await phone.eyes.frame();
    await phone.eyes.lossless();
    assert.equal(link.screenshots, 2);
    assert.deepEqual(recorded, [UDID, UDID]);
});

// ---- apps (devicectl) ----

test('launch relaunches from cold, activate brings to front, with the right devicectl arguments', async () => {
    const { phone, hands, ctl } = await rig({ pids: [100] });
    await hands.launchApp('com.apple.Preferences');
    assert.deepEqual(ctl.calls.at(-1), ['device', 'process', 'launch', '--device', UDID, '--terminate-existing', 'com.apple.Preferences']);
    assert.deepEqual(ctl.pids, [101], 'a fresh process');
    await hands.activateApp('com.apple.Preferences');
    assert.deepEqual(ctl.calls.at(-1), ['device', 'process', 'launch', '--device', UDID, 'com.apple.Preferences']);
    assert.deepEqual(ctl.pids, [101], 'the same process');
});

test('appState: unknown when not installed, notRunning, foreground after these hands opened it, background after Home', async () => {
    const { phone, hands, ctl } = await rig({ pids: [] });
    assert.equal(await hands.appState('com.example.missing'), AppState.unknown);
    assert.equal(await hands.appState('com.apple.Preferences'), AppState.notRunning);
    ctl.pids = [42];
    assert.equal(await hands.appState('com.apple.Preferences'), AppState.runningBackground, 'running, not known to be in front');
    await hands.activateApp('com.apple.Preferences');
    assert.equal(await hands.appState('com.apple.Preferences'), AppState.runningForeground);
    await performAction(phone, { type: 'home' });
    assert.equal(await hands.appState('com.apple.Preferences'), AppState.runningBackground);
    assert.deepEqual(ctl.calls.find((args) => args[2] === 'apps'), ['device', 'info', 'apps', '--device', UDID, '--include-default-apps', '--bundle-id', 'com.example.missing']);
    assert.deepEqual(ctl.calls.find((args) => args[2] === 'processes'), ['device', 'info', 'processes', '--device', UDID]);
});

test('terminateApp signals the app process (not its extensions) and reports whether it ran', async () => {
    const { phone, hands, ctl } = await rig({ pids: [42] });
    assert.equal(await hands.terminateApp('com.apple.Preferences'), true);
    const terminates = ctl.calls.filter((args) => args[2] === 'terminate');
    assert.deepEqual(terminates, [['device', 'process', 'terminate', '--device', UDID, '--pid', '42']]);
    assert.equal(await hands.terminateApp('com.apple.Preferences'), false);
});

test('openUrl passes the URL to the app; http(s) without an app opens Safari, other schemes need one', async () => {
    const { phone, hands, ctl } = await rig({ pids: [42] });
    await hands.openUrl('App-prefs:General', { bundleId: 'com.apple.Preferences' });
    assert.deepEqual(ctl.calls.at(-1), ['device', 'process', 'launch', '--device', UDID, '--payload-url', 'App-prefs:General', 'com.apple.Preferences']);
    assert.equal(await hands.appState('com.apple.Preferences'), AppState.runningForeground);
    await hands.openUrl('https://example.com/a');
    assert.deepEqual(ctl.calls.at(-1)!.slice(-3), ['--payload-url', 'https://example.com/a', 'com.apple.mobilesafari']);
    await assert.rejects(hands.openUrl('snssdk1233://x'), /bundle id/);
});

test('openApp sessions: launch or activate, alive while the process runs, close terminates only when asked', async () => {
    const { phone, hands, ctl } = await rig({ pids: [] });
    const session = await hands.openApp('com.apple.Preferences', { launch: true });
    assert.ok(ctl.calls.at(-1)!.includes('--terminate-existing'));
    assert.equal(await session.isAlive(), true);
    await session.close();
    assert.equal(ctl.pids.length, 0, 'launch: true terminates on close by default');
    assert.equal(await session.isAlive(), false);

    const attached = await hands.openApp('com.apple.Preferences', { launch: false });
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

test('CoreDeviceHands: can, limits, perform, tap sequences, buttons, apps', async () => {
    const { hands, link, ctl } = await rig({ pids: [42] });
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
