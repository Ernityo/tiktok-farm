// The backend-neutral side of a phone: what brain code (flows, the agent, the
// MCP tools, the dashboard) may know about it, whatever tool drives it (WDA,
// CoreDevice HID or the BLE mouse). See docs/hands-eyes-brain-plan.md.
//
// Phone, Eyes and Hands are the target interfaces. Eyes are implemented in
// eyes/, Hands in hands/ (and ble/ble-hands.ts). Typing and unlock are skills
// built on both (skills/). A Phone is built by openPhone (open-phone.ts).
// Brain code (flows, the agent, the MCP tools, the dashboard) gets a Phone and
// nothing else; test/brain-imports.test.ts keeps that border.

import type { PointerAction } from './humanize.js';
import type { RegisteredDevice } from './registry.js';
import type { TypeTextOptions, TypingReport } from './skills/typing.js';
import type { UnlockReport } from './skills/unlock.js';

export interface ScreenSize {
    width: number;
    height: number;
}

export interface ScreenInfo {
    screenSize: ScreenSize;
    scale: number;
    statusBarSize?: ScreenSize;
}

export type RemoteAction =
    // `humanize`: vary press length and add a tiny finger roll; the point
    // itself is kept (a mouse click is already imprecise).
    | { type: 'tap'; x: number; y: number; humanize?: boolean }
    | { type: 'home' }
    | { type: 'lock' }
    | { type: 'wake' }
    | { type: 'unlock' }
    | { type: 'volumeUp' }
    | { type: 'volumeDown' }
    // Type text by tapping each key on the on-screen keyboard, with human
    // timing (see skills/typing.ts). Opens the keyboard first if needed: by tapping
    // (x, y) when given, else the first text field on screen.
    | { type: 'type'; text: string; x?: number; y?: number; wpm?: number; typoRate?: number }
    | {
        type: 'swipe';
        startX: number;
        startY: number;
        endX: number;
        endY: number;
        durationMs: number;
        // 'path': keep the given endpoints and duration but follow a curved,
        // variable-speed trajectory. 'full': also randomize endpoints and
        // duration. Omitted: exact straight-line swipe (calibration, plugins).
        humanize?: 'path' | 'full';
    };

/** A point the finger passed through, `t` ms after touch-down. */
export interface TouchPathPoint { x: number; y: number; t: number }

/** What a tap or swipe actually does on screen (after any randomization). */
export type TouchEvent =
    | { type: 'tap'; x: number; y: number }
    | {
        type: 'swipe'; startX: number; startY: number; endX: number; endY: number; durationMs: number;
        /** The real trajectory (curved path, variable speed). */
        path?: TouchPathPoint[];
    };

export interface PasscodeKeypadLayout {
    // x for columns [1,4,7/0], [2,5,8], [3,6,9]
    columnX: [number, number, number];
    // y for rows [1,2,3], [4,5,6], [7,8,9], [0]
    rowY: [number, number, number, number];
}

export class RemoteDeviceError extends Error {
    /** WDA's HTTP status, when WDA answered with an error (unset when it couldn't be reached). */
    status?: number;
}

/** XCUIApplicationState, as WDA's /wda/apps/state answers it. */
export const AppState = {
    unknown: 0,
    notRunning: 1,
    runningBackgroundSuspended: 2,
    runningBackground: 3,
    runningForeground: 4,
} as const;
export type AppState = typeof AppState[keyof typeof AppState];

/**
 * A phone's touch screen as automation sees it: `perform` plays one
 * finger's pointer actions on the device (WDA: straight through its
 * coordinate route). Flows build one from a Phone's hands (touchOf in
 * src/tiktok/actions.ts).
 */
export interface PhoneTouch {
    readonly udid: string;
    perform(actions: readonly PointerAction[]): Promise<void>;
}

/** How to open an app for automation (Hands.openApp). */
export interface AppSessionOptions {
    /**
     * true: relaunch the app from cold (terminating it first if it runs).
     * false: attach to it as it is: launched if not running, brought to the
     * front if in the background, left alone if already in front.
     */
    launch: boolean;
    /** Close the app when the session closes. Defaults to `launch`. */
    terminateOnClose?: boolean;
}

/** One app opened for automation (WDA: a WDA session on that app). */
export interface AppSession {
    readonly udid: string;
    readonly bundleId: string;
    /** False once the app session is gone (WDA: another session replaced it, or WDA restarted). */
    isAlive(): Promise<boolean>;
    /** Brings the app back to the front (launching it if it was closed). */
    activate(): Promise<void>;
    /** Ends the session (once); closes the app when it was opened with terminateOnClose. */
    close(): Promise<void>;
}

/** A screen area something may cover, in points (BLE: the AssistiveTouch pointer). */
export interface ScreenOcclusion { x: number; y: number; radiusPt: number }

/** The hardware buttons hands can press. */
export type PhoneButton = 'home' | 'lock' | 'volumeUp' | 'volumeDown';

/** What a gesture is for, when the hands may play it differently (BLE only; the other hands ignore it). */
export interface PerformHint {
    /** 'key': a key of the on-screen keyboard. BLE: the key tolerance and correction, and no rest glide after the press. */
    press?: 'key';
}

/** 'jpg' or 'png', from the bytes: an image from the eyes can be either (frame() may be a JPEG). */
export function imageExtension(image: Buffer): 'jpg' | 'png' {
    return image[0] === 0xff && image[1] === 0xd8 ? 'jpg' : 'png';
}

export function imageMimeType(image: Buffer): 'image/jpeg' | 'image/png' {
    return imageExtension(image) === 'jpg' ? 'image/jpeg' : 'image/png';
}

/** Returns images of the screen. Reading them (OCR, pixel checks) is the brain's job. */
export interface Eyes {
    /** The screen now, full resolution, as fast as the tool allows. May be JPEG. */
    frame(): Promise<Buffer>;
    /** The screen now as a lossless PNG (keyboard matching, fixtures). */
    lossless(): Promise<Buffer>;
    /** Stops what these eyes started (a screenshot helper process). */
    close(): Promise<void>;
}

/** Acts on the phone: the same actions on every phone, different tools underneath. */
export interface Hands {
    /** What this phone's hands can do, so the brain never tests the class. */
    readonly can: {
        /** Hardware buttons (`button`). */
        buttons: boolean;
        /** Reading the lock state (`isLocked`). */
        lockState: boolean;
        /**
         * The phone can be unlocked without a human (skills/unlock.ts): its lock screen can be worked through
         * these hands, or through the ones `withLockScreenHands` lends. A phone with a passcode still needs
         * that passcode saved.
         */
        unlock: boolean;
    };
    /** Limits the brain must respect when it plans a gesture (BLE: minimum swipe travel, highest swipe start). */
    readonly limits: { minSwipeTravelPt?: number; maxSwipeStartYPt?: number };
    /** Plays one planned gesture (the PointerAction lists from humanize.ts / gestures.ts), exactly as given. */
    perform(actions: readonly PointerAction[], hint?: PerformHint): Promise<void>;
    /**
     * Runs `fn` alone on these hands: other gestures wait until it ends. `fn` must use the hands it is given
     * (`held`), not the outer ones. Only on hands that queue their gestures (BLE: typing holds the pointer
     * for a whole text). Without it, call `fn(hands)`.
     */
    exclusive?<T>(fn: (held: Hands) => Promise<T>): Promise<T>;
    /**
     * Lends hands that can work the lock screen (buttons, lock state, touches there) for the time of `fn`.
     * Only on hands that cannot do it themselves (BLE: a CoreDevice helper is opened for `fn` and closed
     * completely before this returns). Without it, the hands themselves are used.
     */
    withLockScreenHands?<T>(fn: (hands: Hands) => Promise<T>): Promise<T>;
    /**
     * Several taps in one go, for fast typing (WDA's tap-sequence route).
     * False when these hands cannot: the caller then plays one tap per `perform`.
     */
    performTapSequence?(actions: readonly PointerAction[]): Promise<boolean>;
    /** Where the hands may cover the screen now (BLE: the pointer). Empty on WDA and CoreDevice. */
    occlusion(): ScreenOcclusion[];
    /**
     * Presses a hardware button. Throws when `can.buttons` is false. 'home' is the button press only: it
     * lights a dark screen and works on the lock screen, but on a WDA phone it does not leave an app. To
     * reach the Home Screen, use goHome().
     */
    button(name: PhoneButton): Promise<void>;
    /** Goes to the Home Screen from an app, the way that works on this phone. Throws when `can.buttons` is false. */
    goHome(): Promise<void>;
    /** Throws when `can.lockState` is false. */
    isLocked(): Promise<boolean>;
    /** Opens `bundleId` for automation and hands back its session. */
    openApp(bundleId: string, options: AppSessionOptions): Promise<AppSession>;
    /**
     * Brings an app to the front, launching it if it isn't running, without
     * opening a session (WDA: the running session is kept; openApp would replace it).
     */
    activateApp(bundleId: string): Promise<void>;
    /** Closes an app. False when it wasn't running. */
    terminateApp(bundleId: string): Promise<boolean>;
    appState(bundleId: string): Promise<AppState>;
    /** Opens a URL (a deep link, say), in `bundleId` when given. */
    openUrl(url: string, options?: { bundleId?: string }): Promise<void>;
}

/** What drives a phone: the `hands` field of its devices.json entry. */
export type PhoneBackend = 'wda' | 'coredevice' | 'ble';

/**
 * Where a phone's images come from, for logs and traces: 'wda' (MJPEG frame, lossless PNG), 'dvt' (DVT PNG)
 * or 'helper' (PNG from the device helper of a CoreDevice phone).
 */
export type PhoneEyesKind = 'wda' | 'dvt' | 'helper';

/** One phone, opened by openPhone (open-phone.ts). The only thing brain code receives. */
export interface Phone {
    readonly udid: string;
    /** The phone's devices.json entry (name, coordinate profile, plugin data). */
    readonly device: RegisteredDevice;
    /** What drives the phone. For logs and traces only: brain code asks `hands.can` and `hands.limits`, never this. */
    readonly backend: PhoneBackend;
    /** Where the images come from. For logs and traces only. */
    readonly eyesKind: PhoneEyesKind;
    /** Screen size in points and the points → pixels scale, read once. */
    readonly screen: ScreenInfo;
    readonly eyes: Eyes;
    readonly hands: Hands;
    /** The typing skill (skills/typing.ts) on this phone. */
    typeText(text: string, options?: Omit<TypeTextOptions, 'screen'>): Promise<TypingReport>;
    /**
     * The unlock skill (skills/unlock.ts) with this phone's passcode; does nothing when it is unlocked.
     * Throws when `hands.can.unlock` is false.
     */
    unlock(): Promise<UnlockReport>;
    /** The lock skill; does nothing when the phone is locked. */
    lock(): Promise<void>;
    /** Releases everything the phone holds (helpers, serial port, eyes). Safe to call twice. */
    close(): Promise<void>;
}
