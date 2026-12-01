// Backend-neutral gesture code: turns a tap or swipe into the pointer actions
// a phone's hands play, checks coordinates, and unlocks with the keypad. No
// WDA here; every backend uses the same plans.

import { humanSwipe, humanTap, pathFromActions, type PointerAction, type Random } from './humanize.js';
import { RemoteDeviceError, type PasscodeKeypadLayout, type RemoteAction, type ScreenSize, type TouchEvent } from './phone.js';

// Standard iOS numeric keypad: 1-9 in a 3x3 grid, 0 centered beneath it.
// Row spacing may vary by device profile, so rows are stored explicitly.
export function passcodeDigitPoint(digit: number, layout: PasscodeKeypadLayout): { x: number; y: number } {
    if (digit === 0) {
        return { x: layout.columnX[1], y: layout.rowY[3] };
    }
    const index = digit - 1;
    return {
        x: layout.columnX[index % 3],
        y: layout.rowY[Math.floor(index / 3)],
    };
}

/** What unlockWithKeypad needs from a phone. */
export interface UnlockDevice {
    isLocked(): Promise<boolean>;
    /** Wakes the screen (WDA: the Home button). */
    pressHome(): Promise<void>;
    screenSize(): Promise<ScreenSize>;
    perform(actions: readonly PointerAction[]): Promise<void>;
    sleep?(ms: number): Promise<void>;
}

/**
 * Wakes and unlocks a phone, the same way for every backend: press Home to
 * wake the screen, swipe up from the bottom edge, then tap the passcode on the
 * keypad. Does nothing when the phone is unlocked.
 *
 * WDA's own /wda/unlock just presses Home twice, which only works on
 * Home-button phones: on Face ID models (iPhone X and later) the lock screen
 * stays up until it is swiped away. Without a passcode the swipe lands on the
 * last app / Home Screen; with one, on the keypad.
 */
export async function unlockWithKeypad(
    device: UnlockDevice,
    passcode: string | undefined,
    layout: PasscodeKeypadLayout,
): Promise<void> {
    const wait = device.sleep ?? sleep;
    if (!(await device.isLocked())) return;
    if (passcode !== undefined && !/^\d+$/.test(passcode)) {
        throw new RemoteDeviceError('IOS_PASSCODE must contain only digits');
    }
    const swipeUpFromBottom = async ({ width, height }: ScreenSize): Promise<void> => {
        const x = Math.round(width / 2);
        const gesture = planTouchGesture({
            type: 'swipe', startX: x, startY: height - 8, endX: x, endY: Math.round(height * 0.45),
            durationMs: 250, humanize: 'path',
        }, { width, height });
        await device.perform(gesture.actions);
    };
    await device.pressHome();
    await wait(600);
    const screenSize = await device.screenSize();
    await swipeUpFromBottom(screenSize);
    await wait(800);
    if (!passcode) {
        if (await device.isLocked()) {
            // A notification or the screen dimming can eat the first swipe.
            await device.pressHome();
            await wait(600);
            await swipeUpFromBottom(screenSize);
            await wait(800);
        }
        if (await device.isLocked()) {
            throw new RemoteDeviceError('Device is still locked after swiping up; if it has a passcode, save it on the device page');
        }
        return;
    }
    for (const character of passcode) {
        const digit = Number(character);
        if (!Number.isInteger(digit) || digit < 0 || digit > 9) {
            throw new RemoteDeviceError('IOS_PASSCODE must contain only digits');
        }
        const { x, y } = passcodeDigitPoint(digit, layout);
        const { actions } = planTouchGesture({ type: 'tap', x, y, humanize: true }, { width: Infinity, height: Infinity });
        await device.perform(actions);
        await wait(250);
    }
    if (await device.isLocked()) {
        throw new RemoteDeviceError('Device is still locked after entering the passcode');
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export function validatePoint(x: number, y: number, { width, height }: ScreenSize): boolean {
    return Number.isFinite(x) && Number.isFinite(y)
        && x >= 0 && x <= width && y >= 0 && y <= height;
}

export function validateAction(action: RemoteAction, screenSize: ScreenSize): void {
    if (action.type !== 'tap' && action.type !== 'swipe') return;
    const valid = action.type === 'tap'
        ? validatePoint(action.x, action.y, screenSize)
        : validatePoint(action.startX, action.startY, screenSize)
            && validatePoint(action.endX, action.endY, screenSize);
    if (!valid) {
        throw new RemoteDeviceError('Touch coordinates are outside the device screen');
    }
}

export interface TouchGesture {
    actions: PointerAction[];
    touch: TouchEvent;
}

const EXACT_TAP_HOLD_MS = 80;
const EXACT_SWIPE_HOLD_MS = 100;

/**
 * Turn a tap/swipe action into the pointer actions to perform plus a summary
 * of the touch they make, applying the requested randomization.
 * Points are kept on screen.
 */
export function planTouchGesture(
    action: Extract<RemoteAction, { type: 'tap' | 'swipe' }>,
    screenSize: ScreenSize,
    random: Random = Math.random,
): TouchGesture {
    const keepOnScreen = (items: PointerAction[]): PointerAction[] => items.map((item) => item.type === 'pointerMove'
        ? { ...item, x: Math.min(screenSize.width, Math.max(0, item.x)), y: Math.min(screenSize.height, Math.max(0, item.y)) }
        : item);
    if (action.type === 'tap') {
        const actions = keepOnScreen(action.humanize === true
            ? humanTap({ x: action.x, y: action.y }, { radius: 0 }, random).actions
            : [
                { type: 'pointerMove', duration: 0, x: action.x, y: action.y },
                { type: 'pointerDown', button: 0 },
                { type: 'pause', duration: EXACT_TAP_HOLD_MS },
                { type: 'pointerUp', button: 0 },
            ]);
        return { actions, touch: { type: 'tap', x: action.x, y: action.y } };
    }
    const from = { x: action.startX, y: action.startY };
    const to = { x: action.endX, y: action.endY };
    let actions: PointerAction[];
    if (action.humanize === 'full') {
        actions = humanSwipe(from, to, action.durationMs, {}, random).actions;
    } else if (action.humanize === 'path') {
        const none = { x: 0, y: 0 };
        actions = humanSwipe(from, to, action.durationMs, { startRadius: none, endRadius: none, durationJitter: 0 }, random).actions;
    } else {
        actions = [
            { type: 'pointerMove', duration: 0, x: from.x, y: from.y },
            { type: 'pointerDown', button: 0 },
            { type: 'pause', duration: EXACT_SWIPE_HOLD_MS },
            { type: 'pointerMove', duration: action.durationMs, x: to.x, y: to.y },
            { type: 'pointerUp', button: 0 },
        ];
    }
    actions = keepOnScreen(actions);
    const touch = swipeTouch(actions);
    // The exact swipe reports the movement time it was given (its fixed hold comes before it).
    return { actions, touch: action.humanize ? touch : { ...touch, durationMs: action.durationMs } };
}

/** Summary of a swipe, including its real trajectory. `durationMs` is finger down to lift, the touch-down pause included (as the phone measures it). */
export function swipeTouch(actions: readonly PointerAction[]): Extract<TouchEvent, { type: 'swipe' }> {
    const path = pathFromActions(actions);
    const start = path[0] ?? { x: 0, y: 0, t: 0 };
    const end = path.at(-1) ?? start;
    return { type: 'swipe', startX: start.x, startY: start.y, endX: end.x, endY: end.y, durationMs: end.t - start.t, path };
}
