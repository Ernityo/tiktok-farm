// The unlock skill: wakes and unlocks a phone, and locks it, the same way on
// every backend. Brain code built on eyes and hands.
//
// The rule: never tap blind on a lock screen. Before every action the screen is
// read (lock-screen.ts). A tap goes only on a passcode key that was read at its
// place, or on the "Use Passcode" line that was read. A lock screen can hold
// notifications; they are never tapped and never swiped sideways. When the
// keypad is not found after the tries below, the skill stops with an error and
// touches nothing else.
//
// The flow depends on the phone, not on the backend:
// - Home-button phones (iPhone SE, 8): Home wakes the screen, Home again shows
//   the Touch ID screen, a tap on "Use Passcode" shows the keypad. Without a
//   passcode the second Home press unlocks. No swipe.
// - Face ID phones: Home (the HID Home usage) wakes the screen, a swipe up
//   from the bottom edge shows the keypad, or unlocks when there is no passcode.
//
// The passcode is entered once per call. If the phone is still locked after it,
// the skill throws and does not try again (wrong entries lock a phone out).

import sharp from 'sharp';

import { passcodeDigitPoint, planTouchGesture } from '../gestures.js';
import type { Random } from '../humanize.js';
import { RemoteDeviceError, type Eyes, type Hands, type PasscodeKeypadLayout, type ScreenInfo } from '../phone.js';
import { readLockScreen, type LockScreenRead } from './lock-screen.js';

export interface UnlockOptions {
    /** Digits only. Not given: the phone must have none. */
    passcode?: string;
    /** The phone's screen in points. */
    screen: ScreenInfo;
    /**
     * Where the profile expects the keypad's keys (coordinates.ts). The keys are tapped where they are seen;
     * this is only compared with what is seen, and a warning says when the profile is off.
     */
    keypad?: PasscodeKeypadLayout;
    /** The phone has a Home button. Default: read off the screen's shape (shorter than 2:1). */
    homeButton?: boolean;
    /** Reads a lock screen image (tests). Default: readLockScreen. */
    read?: (image: Buffer, scale: number) => Promise<LockScreenRead>;
    sleep?: (ms: number) => Promise<void>;
    random?: Random;
    log?: (message: string) => void;
}

/** What unlock did, for logs and measurements. */
export interface UnlockReport {
    /** False: the phone was not locked, nothing was done. */
    wasLocked: boolean;
    /** The steps taken, in order ('home', 'swipe-up', 'use-passcode', 'passcode', 'wait'). */
    steps: string[];
    /** Screens read. */
    looks: number;
}

/** Looks at the screen at most this many times before giving up. */
const MAX_LOOKS = 20;
/**
 * Looks after a Home press or a swipe before acting again while the screen still reads as unknown. The Touch ID /
 * "Use Passcode" screen of a Home-button phone can take over 2 s to slide in (seen on the SE3, iOS 27, while a
 * charging banner shows); pressing Home again before it is up cancels it back to the lock screen, over and over.
 */
const MAX_WAITS_AFTER_PRESS = 3;
const MAX_SWIPES = 3;
const MAX_HOME_PRESSES = 5;
const MAX_USE_PASSCODE_TAPS = 2;
/**
 * Home-button phones: lock-and-wake rounds before giving up. The SE3 (iOS 27) sometimes ignores the farm's Home
 * presses on its lock screen for a whole round, showing "Press home to unlock" for 15 s and more while they keep
 * coming; a fresh lock and wake then usually works (2026-12-04: 9 of 10 rounds opened the keypad).
 */
const HOME_BUTTON_ROUNDS = 2;
/** How far a profile's key may be from the seen one before the warning, points. */
const KEYPAD_PROFILE_TOLERANCE_PT = 12;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** True for the screens of Home-button iPhones (16:9); Face ID iPhones are taller than 2:1. */
export function hasHomeButton(screen: ScreenInfo): boolean {
    return screen.screenSize.height / screen.screenSize.width < 2;
}

/**
 * Wakes and unlocks the phone; does nothing when it is unlocked. Hands that cannot work the lock screen
 * themselves lend ones that can (`withLockScreenHands`).
 */
export async function unlock(eyes: Pick<Eyes, 'lossless'>, hands: Hands, options: UnlockOptions): Promise<UnlockReport> {
    if (!hands.can.unlock || !hands.can.lockState) {
        throw new RemoteDeviceError('This phone cannot be unlocked by the farm: its hands cannot read the lock state or work the lock screen. Unlock it by hand');
    }
    if (hands.withLockScreenHands) return hands.withLockScreenHands((lent) => unlockWith(eyes, lent, options));
    return unlockWith(eyes, hands, options);
}

/** The keypad (or, without a passcode, the unlock) never came in one round; nothing was tapped. */
class KeypadNotFound extends RemoteDeviceError {}

async function unlockWith(eyes: Pick<Eyes, 'lossless'>, hands: Hands, options: UnlockOptions): Promise<UnlockReport> {
    const report: UnlockReport = { wasLocked: false, steps: [], looks: 0 };
    if (!(await hands.isLocked())) return report;
    report.wasLocked = true;
    const { passcode } = options;
    if (passcode !== undefined && !/^\d+$/.test(passcode)) throw new RemoteDeviceError('IOS_PASSCODE must contain only digits');
    const sleep = options.sleep ?? defaultSleep;
    const rounds = (options.homeButton ?? hasHomeButton(options.screen)) && hands.can.buttons ? HOME_BUTTON_ROUNDS : 1;
    for (let round = 1; ; round += 1) {
        try {
            return await unlockRound(eyes, hands, options, report, sleep);
        } catch (error) {
            if (!(error instanceof KeypadNotFound) || round >= rounds) throw error;
            // Start over from a dark screen: the side button turns the lit lock screen off (it touches nothing on
            // the screen), then the next round wakes it again.
            await hands.button('lock');
            report.steps.push('relock');
            await sleep(1500);
        }
    }
}

async function unlockRound(
    eyes: Pick<Eyes, 'lossless'>, hands: Hands, options: UnlockOptions, report: UnlockReport, sleep: (ms: number) => Promise<void>,
): Promise<UnlockReport> {
    const { passcode, screen } = options;
    const log = options.log ?? ((message: string) => console.log(`[unlock] ${message}`));
    const read = options.read ?? readLockScreen;
    const homeButton = options.homeButton ?? hasHomeButton(screen);
    const { width, height } = screen.screenSize;
    const first = report.steps.length;
    // Steps of this round only.
    const count = (step: string) => report.steps.slice(first).filter((done) => done === step).length;
    let last: LockScreenRead['kind'] | 'none' = 'none';
    // True after a Home press or a swipe on a lit screen: the next screen may still be sliding in.
    let moving = false;
    let waitsSincePress = 0;

    for (let look = 0; look < MAX_LOOKS; look += 1) {
        if (look > 0 && !(await hands.isLocked())) return report;
        const image = await eyes.lossless();
        const seen = await read(image, await pixelsPerPoint(image, width));
        report.looks += 1;
        last = seen.kind;

        if (seen.kind === 'keypad') {
            if (!passcode) {
                throw new RemoteDeviceError('The phone asks for a passcode and none is saved; save it on the device page. Nothing was tapped');
            }
            warnWhenProfileIsOff(seen.keypad.layout, options.keypad, passcode, log);
            for (const character of passcode) {
                const { x, y } = passcodeDigitPoint(Number(character), seen.keypad.layout);
                const { actions } = planTouchGesture({ type: 'tap', x, y, humanize: true }, screen.screenSize, options.random);
                await hands.perform(actions);
                await sleep(250);
            }
            report.steps.push('passcode');
            for (let check = 0; check < 10; check += 1) {
                if (!(await hands.isLocked())) return report;
                await sleep(300);
            }
            throw new RemoteDeviceError('Device is still locked after entering the passcode once; not trying again. Check the saved passcode');
        }

        if (seen.kind === 'usePasscode') {
            if (count('use-passcode') >= MAX_USE_PASSCODE_TAPS) break;
            const { actions } = planTouchGesture({ type: 'tap', x: seen.at.x, y: seen.at.y, humanize: true }, screen.screenSize, options.random);
            await hands.perform(actions);
            report.steps.push('use-passcode');
            await sleep(900);
            continue;
        }

        if (seen.kind === 'other' && moving && waitsSincePress < MAX_WAITS_AFTER_PRESS) {
            // Right after a Home press or a swipe the next screen may still be fading in: look again first.
            waitsSincePress += 1;
            report.steps.push('wait');
            await sleep(900);
            continue;
        }
        moving = false;

        if (seen.kind === 'dark' || homeButton) {
            // The Home press touches nothing on the screen: it wakes a dark screen, and on a Home-button
            // phone it asks for Touch ID or the passcode (or unlocks a phone without passcode).
            if (count('home') >= MAX_HOME_PRESSES) break;
            await hands.button('home');
            report.steps.push('home');
            moving = seen.kind !== 'dark';
            waitsSincePress = 0;
            await sleep(1000);
            continue;
        }

        // A Face ID phone's lit lock screen.
        if (count('swipe-up') >= MAX_SWIPES) break;
        // Straight up from the bottom edge (the Home indicator): the system gesture, not a touch on a notification.
        const x = Math.round(width / 2);
        const gesture = planTouchGesture({
            type: 'swipe', startX: x, startY: height - 8, endX: x, endY: Math.round(height * 0.45), durationMs: 250, humanize: 'path',
        }, screen.screenSize, options.random);
        await hands.perform(gesture.actions);
        report.steps.push('swipe-up');
        moving = true;
        waitsSincePress = 0;
        await sleep(800);
    }
    if (!(await hands.isLocked())) return report;
    const where = last === 'other' ? 'the lock screen or an unknown screen' : last === 'dark' ? 'a dark screen' : last === 'usePasscode' ? 'the "Use Passcode" screen' : 'no screen';
    throw new KeypadNotFound(
        `Could not unlock: ${passcode ? 'the passcode keypad was not found' : 'the phone stayed locked; if it has a passcode, save it on the device page'} `
        + `(last seen: ${where}; steps: ${report.steps.join(', ') || 'none'}). Nothing else was tapped`,
    );
}

async function pixelsPerPoint(image: Buffer, widthPt: number): Promise<number> {
    const { width } = await sharp(image).metadata();
    if (!width) throw new RemoteDeviceError('Could not read the size of the screen image');
    return width / widthPt;
}

function warnWhenProfileIsOff(seen: PasscodeKeypadLayout, profile: PasscodeKeypadLayout | undefined, passcode: string, log: (message: string) => void): void {
    if (!profile) return;
    const off = [...new Set(passcode)].some((character) => {
        const a = passcodeDigitPoint(Number(character), seen);
        const b = passcodeDigitPoint(Number(character), profile);
        return Math.hypot(a.x - b.x, a.y - b.y) > KEYPAD_PROFILE_TOLERANCE_PT;
    });
    if (off) {
        log(`the profile's passcode keypad is off; using the keys seen on screen: columnX ${JSON.stringify(seen.columnX)}, rowY ${JSON.stringify(seen.rowY)} (fix it in coordinates.ts)`);
    }
}

/**
 * Locks the phone with a short side-button press; does nothing when it is locked. The press is checked through
 * the lock state and done once more when it did not take.
 */
export async function lock(hands: Hands, options: { sleep?: (ms: number) => Promise<void> } = {}): Promise<void> {
    if (hands.withLockScreenHands) return hands.withLockScreenHands((lent) => lockWith(lent, options.sleep ?? defaultSleep));
    return lockWith(hands, options.sleep ?? defaultSleep);
}

async function lockWith(hands: Hands, sleep: (ms: number) => Promise<void>): Promise<void> {
    if (!hands.can.buttons || !hands.can.lockState) {
        throw new RemoteDeviceError('This phone cannot be locked by the farm: its hands cannot press the side button. Lock it by hand');
    }
    if (await hands.isLocked()) return;
    for (let press = 0; press < 2; press += 1) {
        await hands.button('lock');
        for (let check = 0; check < 6; check += 1) {
            await sleep(200);
            if (await hands.isLocked()) return;
        }
    }
    throw new RemoteDeviceError('Device did not lock after pressing the side button');
}
