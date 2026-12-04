// The unlock and lock skills (src/devices/skills/unlock.ts) with fake eyes and hands, and the lock screen
// reader (lock-screen.ts) on real screenshots: iPhone SE3 and iPhone 11 Pro Max, iOS 27.2.1, 2026-12-01.
// The notification in 11pm-lock-notification.jpg is blurred.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { coordinatesForProfile } from '../src/devices/coordinates.js';
import { passcodeDigitPoint } from '../src/devices/gestures.js';
import { pathFromActions, type PointerAction } from '../src/devices/humanize.js';
import { RemoteDeviceError, type Eyes, type Hands, type PhoneButton, type ScreenInfo } from '../src/devices/phone.js';
import { findKeypad, findUsePasscode, readLockScreen } from '../src/devices/skills/lock-screen.js';
import { hasHomeButton, lock, unlock } from '../src/devices/skills/unlock.js';
import type { OcrWord } from '../src/tiktok/ocr.js';

const fixture = (name: string) => readFile(new URL(`./fixtures/lock-screen/${name}`, import.meta.url));

const SE3: ScreenInfo = { screenSize: { width: 375, height: 667 }, scale: 2 };
const PRO_MAX: ScreenInfo = { screenSize: { width: 414, height: 896 }, scale: 3 };

type Touch = { kind: 'tap' | 'swipe'; from: { x: number; y: number }; to: { x: number; y: number } };

function touchOf(actions: readonly PointerAction[]): Touch {
    const path = pathFromActions(actions);
    const from = path[0]!;
    const to = path.at(-1)!;
    return { kind: Math.hypot(to.x - from.x, to.y - from.y) > 20 ? 'swipe' : 'tap', from, to };
}

/**
 * A fake phone: `screens` by name, `on` says what a Home press, a swipe up or a tap does to the screen shown
 * and to the lock. Records every button and touch.
 */
function phone<S extends string>(options: {
    screens: Record<S, Buffer>;
    start: NoInfer<S>;
    locked?: boolean;
    on: (event: { type: 'home' } | { type: 'touch'; touch: Touch }, state: { screen: S; locked: boolean; taps: number }) => void;
}) {
    const state = { screen: options.start, locked: options.locked ?? true, taps: 0 };
    const buttons: PhoneButton[] = [];
    const touches: Touch[] = [];
    let looks = 0;
    const eyes: Pick<Eyes, 'lossless'> = { lossless: async () => { looks += 1; return options.screens[state.screen]; } };
    const hands = {
        can: { buttons: true, lockState: true, unlock: true },
        limits: {},
        occlusion: () => [],
        isLocked: async () => state.locked,
        button: async (name: PhoneButton) => {
            buttons.push(name);
            if (name === 'home') options.on({ type: 'home' }, state);
            if (name === 'lock') state.locked = true;
        },
        perform: async (actions: readonly PointerAction[]) => {
            const touch = touchOf(actions);
            touches.push(touch);
            if (touch.kind === 'tap') state.taps += 1;
            options.on({ type: 'touch', touch }, state);
        },
    } as unknown as Hands;
    return { eyes, hands, state, buttons, touches, looks: () => looks };
}

const quiet = { sleep: async () => undefined, log: () => undefined };
const near = (point: { x: number; y: number }, x: number, y: number, tolerance = 2) => Math.hypot(point.x - x, point.y - y) <= tolerance;

// ---- the reader on real screenshots ----

test('readLockScreen: the SE3 screens (dark, lock screen, Touch ID, keypad)', async () => {
    assert.deepEqual(await readLockScreen(await fixture('se3-dark.png'), 2), { kind: 'dark' });
    assert.equal((await readLockScreen(await fixture('se3-lock.jpg'), 2)).kind, 'other');
    const touchId = await readLockScreen(await fixture('se3-touch-id.jpg'), 2);
    assert.equal(touchId.kind, 'usePasscode');
    assert.ok(touchId.kind === 'usePasscode' && near(touchId.at, 188, 391));
    const keypad = await readLockScreen(await fixture('se3-keypad.jpg'), 2);
    assert.equal(keypad.kind, 'keypad');
    if (keypad.kind !== 'keypad') return;
    assert.ok(keypad.keypad.seen.length >= 8);
    // The profile's keypad is the one measured here.
    const profile = coordinatesForProfile('iphonese3').passcodeKeypad;
    for (let digit = 0; digit <= 9; digit += 1) {
        const seen = passcodeDigitPoint(digit, keypad.keypad.layout);
        const expected = passcodeDigitPoint(digit, profile);
        assert.ok(near(seen, expected.x, expected.y, 2), `key ${digit}: seen ${JSON.stringify(seen)}, profile ${JSON.stringify(expected)}`);
    }
});

test('readLockScreen: the 11 Pro Max screens (French; the BLE pointer is drawn over the keypad)', async () => {
    const keypad = await readLockScreen(await fixture('11pm-keypad.jpg'), 3);
    assert.equal(keypad.kind, 'keypad');
    if (keypad.kind !== 'keypad') return;
    // Key centres measured by hand on the screenshot: columns 91.5, 206.5, 322 pt; rows 371, 471, 570.5, 670 pt.
    assert.ok(near(passcodeDigitPoint(1, keypad.keypad.layout), 91.5, 371, 3));
    assert.ok(near(passcodeDigitPoint(8, keypad.keypad.layout), 206.5, 570.5, 3));
    assert.ok(near(passcodeDigitPoint(0, keypad.keypad.layout), 206.5, 670, 3));
    assert.equal((await readLockScreen(await fixture('11pm-lock.jpg'), 3)).kind, 'other');
    assert.equal((await readLockScreen(await fixture('11pm-lock-notification.jpg'), 3)).kind, 'other', 'a lock screen with a notification is not a keypad');
});

// ---- the grid check on OCR words ----

function word(text: string, cx: number, cy: number): OcrWord {
    return { text, x: cx - 10, y: cy - 10, width: 20, height: 20, confidence: 90 };
}

/** OCR words of a keypad on a 750 x 1334 image: columns 170, 375, 580; key rows 488, 664, 840, 1016 (spacing 176). */
function keypadWords(skip: number[] = []): OcrWord[] {
    const columns = [170, 375, 580];
    const letters = ['', 'ABC', 'DEF', 'GHI', 'JKL', 'MNO', 'PQRS', 'TUV', 'WXYZ'];
    const words: OcrWord[] = [];
    for (let digit = 1; digit <= 9; digit += 1) {
        if (skip.includes(digit)) continue;
        const row = Math.floor((digit - 1) / 3);
        const x = columns[(digit - 1) % 3]!;
        words.push(word(String(digit), x, 488 + 176 * row - 13));
        if (letters[digit - 1]) words.push(word(letters[digit - 1]!, x, 488 + 176 * row + 33));
    }
    if (!skip.includes(0)) words.push(word('0', 375, 1016));
    return words;
}

test('findKeypad: all keys on one grid give the key centres', () => {
    const found = findKeypad(keypadWords(), 750, 1334, 2);
    assert.deepEqual(found.keypad?.seen, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const layout = found.keypad!.layout;
    assert.ok(Math.abs(layout.columnX[0] - 85) <= 1 && Math.abs(layout.columnX[1] - 187.5) <= 1 && Math.abs(layout.columnX[2] - 290) <= 1);
    [244, 332, 420, 508].forEach((y, row) => assert.ok(Math.abs(layout.rowY[row]! - y) <= 1.5, `row ${row}: ${layout.rowY[row]}`));
});

test('findKeypad: misread and missing keys are tolerated, too few keys are not a keypad', () => {
    // "7" read as "/", "8" read as "3" (a 3 in the middle column is off the grid and ignored), "0" read as "O".
    const words = [...keypadWords([0]).filter((w) => w.text !== '7' && w.text !== '8'), word('/', 170, 827), word('3', 375, 827), word('O', 375, 1016)];
    const found = findKeypad(words, 750, 1334, 2);
    assert.deepEqual(found.keypad?.seen, [1, 2, 3, 4, 5, 6, 7, 8, 9], '7 and 8 are still seen through their letters');
    assert.ok(Math.abs(found.keypad!.layout.rowY[3] - 508) <= 1.5, 'the 0 key is placed by the grid');

    assert.equal(findKeypad(keypadWords([4, 5, 6, 7, 8, 9, 0]), 750, 1334, 2).keypad, undefined, 'three keys');
    // Digits that are not on a grid: a clock, a date, counters.
    const loose = [word('1', 100, 300), word('2', 600, 420), word('3', 380, 900), word('4', 50, 700), word('5', 375, 500), word('9', 700, 1200), word('7', 200, 800), word('8', 400, 1000), word('6', 580, 640)];
    assert.equal(findKeypad(loose, 750, 1334, 2).keypad, undefined);
    assert.equal(findKeypad([], 750, 1334, 2).keypad, undefined);
});

test('findUsePasscode: English and French, only when centred', () => {
    const line = (texts: string[], startX: number, y: number) => texts.map((text, index) => ({ text, x: startX + index * 110, y, width: 100, height: 24, confidence: 90 }));
    const english = findUsePasscode(line(['Use', 'Passcode'], 270, 770), 750);
    assert.ok(english && Math.abs(english.x - 375) < 5 && Math.abs(english.y - 782) < 2);
    assert.ok(findUsePasscode(line(['Utiliser', 'le', 'code'], 215, 770), 750));
    assert.equal(findUsePasscode(line(['Use', 'Passcode'], 20, 770), 750), undefined, 'at the left: a notification text, not the button');
    assert.equal(findUsePasscode(line(['Press', 'home', 'to', 'unlock'], 150, 1250), 750), undefined);
});

// ---- the unlock flows ----

test('unlock does nothing on an unlocked phone: no look, no button, no touch', async () => {
    const p = phone({ screens: { home: Buffer.alloc(0) }, start: 'home', locked: false, on: () => assert.fail('nothing may happen') });
    const report = await unlock(p.eyes, p.hands, { passcode: '123456', screen: SE3, ...quiet });
    assert.deepEqual(report, { wasLocked: false, steps: [], looks: 0 });
    assert.equal(p.looks() + p.buttons.length + p.touches.length, 0);
});

test('unlock, Home-button phone (SE3): Home, Home, tap "Use Passcode", the six keys; never a swipe', async () => {
    const screens = { dark: await fixture('se3-dark.png'), lock: await fixture('se3-lock.jpg'), touchId: await fixture('se3-touch-id.jpg'), keypad: await fixture('se3-keypad.jpg') };
    const p = phone({
        screens, start: 'dark',
        on: (event, state) => {
            if (event.type === 'home') state.screen = state.screen === 'dark' ? 'lock' : 'touchId';
            else if (state.screen === 'touchId') state.screen = 'keypad';
            else if (state.screen === 'keypad' && state.taps === 7) state.locked = false;
        },
    });
    assert.equal(hasHomeButton(SE3), true);
    const logs: string[] = [];
    const report = await unlock(p.eyes, p.hands, { passcode: '147258', screen: SE3, keypad: coordinatesForProfile('iphonese3').passcodeKeypad, sleep: async () => undefined, log: (m) => logs.push(m) });
    assert.deepEqual(report.steps, ['home', 'home', 'use-passcode', 'passcode']);
    assert.deepEqual(p.buttons, ['home', 'home']);
    assert.equal(p.touches.every((touch) => touch.kind === 'tap'), true);
    assert.ok(near(p.touches[0]!.from, 188, 391, 3));
    const keys = [[84, 244], [84, 332], [84, 420], [188, 244], [188, 332], [188, 420]];
    p.touches.slice(1).forEach((touch, index) => assert.ok(near(touch.from, keys[index]![0]!, keys[index]![1]!, 3), `digit ${index} at ${JSON.stringify(touch.from)}`));
    assert.deepEqual(logs, [], 'the profile agrees with the keys seen: no warning');
});

test('unlock, SE3 with a slow Touch ID screen: waits for it instead of pressing Home again (which cancels it)', async () => {
    // Seen on the SE3 (iOS 27, charging banner up): the Touch ID screen comes up only on the third look after the
    // second Home press, and a Home press on it goes back to the lock screen.
    const screens = { dark: await fixture('se3-dark.png'), lock: await fixture('se3-lock.jpg'), touchId: await fixture('se3-touch-id.jpg'), keypad: await fixture('se3-keypad.jpg') };
    let looksUntilTouchId = 0;
    const p = phone({
        screens, start: 'dark',
        on: (event, state) => {
            if (event.type === 'home') {
                if (state.screen === 'dark') state.screen = 'lock';
                else if (state.screen === 'touchId') { state.screen = 'lock'; looksUntilTouchId = 0; }
                else looksUntilTouchId = 3;
            } else if (state.screen === 'touchId') state.screen = 'keypad';
            else if (state.screen === 'keypad' && state.taps === 7) state.locked = false;
        },
    });
    const slowEyes = {
        lossless: async () => {
            if (looksUntilTouchId > 0) {
                looksUntilTouchId -= 1;
                if (looksUntilTouchId === 0) p.state.screen = 'touchId';
            }
            return p.eyes.lossless();
        },
    };
    const report = await unlock(slowEyes, p.hands, { passcode: '147258', screen: SE3, ...quiet });
    assert.deepEqual(report.steps, ['home', 'home', 'wait', 'wait', 'use-passcode', 'passcode']);
    assert.deepEqual(p.buttons, ['home', 'home']);
    assert.equal(p.state.locked, false);
});

test('unlock, SE3 ignoring Home presses for a whole round: locks, wakes again, and opens the keypad', async () => {
    // Seen on the SE3 (iOS 27, 2026-12-04): "Press home to unlock" stays up while Home presses keep coming, and
    // nothing happens; after a lock and a fresh wake the second Home press shows the keypad.
    const screens = { dark: await fixture('se3-dark.png'), lock: await fixture('se3-lock.jpg'), keypad: await fixture('se3-keypad.jpg') };
    let deaf = true;
    const p = phone({
        screens, start: 'dark',
        on: (event, state) => {
            if (event.type === 'home') state.screen = state.screen === 'dark' ? 'lock' : deaf ? 'lock' : 'keypad';
            else if (state.screen === 'keypad' && state.taps === 6) state.locked = false;
        },
    });
    const button = p.hands.button.bind(p.hands);
    p.hands.button = async (name) => {
        await button(name);
        if (name === 'lock') { p.state.screen = 'dark'; deaf = false; }
    };
    const report = await unlock(p.eyes, p.hands, { passcode: '147258', screen: SE3, ...quiet });
    assert.equal(p.state.locked, false);
    assert.equal(report.steps.filter((step) => step === 'relock').length, 1);
    assert.deepEqual(report.steps.slice(report.steps.indexOf('relock')), ['relock', 'home', 'home', 'passcode']);
    assert.equal(p.touches.length, 6, 'only the six keys were touched');
});

test('unlock warns when the profile keypad is off, and still taps the keys it sees', async () => {
    const screens = { keypad: await fixture('se3-keypad.jpg') };
    const p = phone({ screens, start: 'keypad', on: (_event, state) => { if (state.taps === 4) state.locked = false; } });
    const logs: string[] = [];
    await unlock(p.eyes, p.hands, {
        passcode: '1590', screen: SE3, keypad: { columnX: [103, 191, 275], rowY: [220, 347, 425, 506] }, sleep: async () => undefined, log: (m) => logs.push(m),
    });
    assert.match(logs.join('\n'), /profile's passcode keypad is off/);
    assert.ok(near(p.touches[0]!.from, 84, 244, 3) && near(p.touches[3]!.from, 188, 508, 3));
});

test('unlock, Face ID phone (11 Pro Max): Home wakes, one swipe up from the bottom edge, the keys', async () => {
    const screens = { dark: await fixture('se3-dark.png'), lock: await fixture('11pm-lock-notification.jpg'), keypad: await fixture('11pm-keypad.jpg') };
    const p = phone({
        screens, start: 'dark',
        on: (event, state) => {
            if (event.type === 'home') state.screen = 'lock';
            else if (event.touch.kind === 'swipe') state.screen = 'keypad';
            else if (state.taps === 6) state.locked = false;
        },
    });
    assert.equal(hasHomeButton(PRO_MAX), false);
    const report = await unlock(p.eyes, p.hands, { passcode: '908172', screen: PRO_MAX, ...quiet });
    assert.deepEqual(report.steps, ['home', 'swipe-up', 'passcode']);
    assert.deepEqual(p.buttons, ['home']);
    const swipe = p.touches[0]!;
    assert.equal(swipe.kind, 'swipe');
    assert.ok(swipe.from.y >= 896 - 10, 'starts on the bottom edge, below any notification');
    assert.ok(swipe.to.y < swipe.from.y - 300 && Math.abs(swipe.to.x - swipe.from.x) < 30, 'straight up, not sideways');
    const keys = [[322, 570.5], [206.5, 670], [206.5, 570.5], [91.5, 371], [91.5, 570.5], [206.5, 371]];
    p.touches.slice(1).forEach((touch, index) => {
        assert.equal(touch.kind, 'tap');
        assert.ok(near(touch.from, keys[index]![0]!, keys[index]![1]!, 4), `digit ${index} at ${JSON.stringify(touch.from)}`);
    });
});

test('unlock never taps when the keypad does not show: a notification lock screen ends in an error', async () => {
    const screens = { lock: await fixture('11pm-lock-notification.jpg') };
    // Face ID phone: the swipes change nothing (as when they scroll the notification list).
    const faceId = phone({ screens, start: 'lock', on: () => undefined });
    await assert.rejects(
        unlock(faceId.eyes, faceId.hands, { passcode: '123456', screen: PRO_MAX, ...quiet }),
        (error: unknown) => error instanceof RemoteDeviceError && /keypad was not found/.test(error.message) && /Nothing else was tapped/.test(error.message),
    );
    assert.equal(faceId.touches.filter((touch) => touch.kind === 'tap').length, 0, 'no tap at all');
    assert.ok(faceId.touches.length <= 3, 'at most three swipes');
    for (const swipe of faceId.touches) {
        assert.ok(swipe.from.y >= 896 - 10 && Math.abs(swipe.to.x - swipe.from.x) < 30, 'only straight up from the bottom edge');
    }

    // Home-button phone on the same kind of screen: Home presses only, the screen is never touched.
    const homeButton = phone({ screens: { lock: await fixture('se3-lock.jpg') }, start: 'lock', on: () => undefined });
    await assert.rejects(unlock(homeButton.eyes, homeButton.hands, { passcode: '123456', screen: SE3, ...quiet }), /keypad was not found/);
    assert.equal(homeButton.touches.length, 0);
    // Two rounds of at most five Home presses, a side-button press between them.
    const lockAt = homeButton.buttons.indexOf('lock');
    assert.ok(lockAt > 0 && lockAt <= 5, `buttons: ${homeButton.buttons.join(', ')}`);
    assert.equal(homeButton.buttons.filter((name) => name === 'lock').length, 1);
    assert.ok(homeButton.buttons.length - 1 <= 10);
});

test('unlock enters the passcode once: a phone that stays locked ends in an error, with no second entry', async () => {
    const p = phone({ screens: { keypad: await fixture('se3-keypad.jpg') }, start: 'keypad', on: () => undefined });
    await assert.rejects(unlock(p.eyes, p.hands, { passcode: '1111', screen: SE3, ...quiet }), /still locked after entering the passcode once/);
    assert.equal(p.touches.length, 4);
    assert.equal(p.looks(), 1);
});

test('unlock without a saved passcode: a phone without one opens (Face ID: swipe; Home button: Home), a keypad is an error', async () => {
    const faceId = phone({
        screens: { dark: await fixture('se3-dark.png'), lock: await fixture('11pm-lock.jpg') }, start: 'dark',
        on: (event, state) => { if (event.type === 'home') state.screen = 'lock'; else state.locked = false; },
    });
    assert.deepEqual((await unlock(faceId.eyes, faceId.hands, { screen: PRO_MAX, ...quiet })).steps, ['home', 'swipe-up']);

    const homeButton = phone({
        screens: { dark: await fixture('se3-dark.png'), lock: await fixture('se3-lock.jpg') }, start: 'dark',
        on: (_event, state) => { if (state.screen === 'lock') state.locked = false; else state.screen = 'lock'; },
    });
    assert.deepEqual((await unlock(homeButton.eyes, homeButton.hands, { screen: SE3, ...quiet })).steps, ['home', 'home']);
    assert.equal(homeButton.touches.length, 0);

    const asks = phone({ screens: { keypad: await fixture('11pm-keypad.jpg') }, start: 'keypad', on: () => undefined });
    await assert.rejects(unlock(asks.eyes, asks.hands, { screen: PRO_MAX, ...quiet }), /asks for a passcode and none is saved/);
    assert.equal(asks.touches.length, 0);
    await assert.rejects(unlock(asks.eyes, asks.hands, { passcode: '12ab', screen: PRO_MAX, ...quiet }), /only digits/);
});

test('unlock and lock use the hands lent for the lock screen, and refuse hands that cannot unlock', async () => {
    const inner = phone({ screens: { keypad: await fixture('se3-keypad.jpg') }, start: 'keypad', on: (_event, state) => { if (state.taps === 4) state.locked = false; } });
    const events: string[] = [];
    const outer = {
        can: { buttons: false, lockState: true, unlock: true },
        perform: async () => assert.fail('the outer hands must not touch the lock screen'),
        isLocked: async () => assert.fail('asked through the lent hands'),
        withLockScreenHands: async <T>(fn: (hands: Hands) => Promise<T>) => {
            events.push('open');
            try { return await fn(inner.hands); } finally { events.push('close'); }
        },
    } as unknown as Hands;
    await unlock(inner.eyes, outer, { passcode: '2580', screen: SE3, ...quiet });
    assert.equal(inner.state.locked, false);
    await lock(outer, quiet);
    assert.equal(inner.state.locked, true);
    assert.deepEqual(inner.buttons, ['lock']);
    assert.deepEqual(events, ['open', 'close', 'open', 'close']);

    const none = { can: { buttons: false, lockState: false, unlock: false } } as unknown as Hands;
    await assert.rejects(unlock(inner.eyes, none, { screen: SE3, ...quiet }), /cannot be unlocked by the farm/);
    await assert.rejects(lock(none, quiet), /cannot be locked by the farm/);
});

test('lock: nothing on a locked phone, a second press when the first did not take, then an error', async () => {
    const locked = phone({ screens: { x: Buffer.alloc(0) }, start: 'x', on: () => undefined });
    await lock(locked.hands, quiet);
    assert.deepEqual(locked.buttons, []);

    let presses = 0;
    const slow = phone({ screens: { x: Buffer.alloc(0) }, start: 'x', locked: false, on: () => undefined });
    const press = slow.hands.button.bind(slow.hands);
    slow.hands.button = async (name) => { presses += 1; await press(name); if (presses < 2) slow.state.locked = false; };
    await lock(slow.hands, quiet);
    assert.equal(presses, 2);

    const stuck = phone({ screens: { x: Buffer.alloc(0) }, start: 'x', locked: false, on: () => undefined });
    stuck.hands.button = async () => undefined;
    await assert.rejects(lock(stuck.hands, quiet), /did not lock/);
});
