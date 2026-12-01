// BleRemoteControl: the PhoneControl of a phone driven with the ESP32 BLE HID mouse + AssistiveTouch, with
// WebDriverAgent fully stopped (docs/ble-backend.md). A thin wrapper: it holds the phone's eyes (DVT frames:
// UI state, keyboard matching) and its hands (ble-hands.ts: everything that moves and presses the pointer, and
// apps over devicectl), and keeps what is not split out yet: performAction. Typing, unlock and lock are the
// skills in skills/. How a gesture becomes mouse reports is described in ble-hands.ts.

import sharp from 'sharp';

import { DvtEyes } from '../eyes/dvt-eyes.js';
import { withLastFrame } from '../eyes/with-last-frame.js';
import { planTouchGesture } from '../gestures.js';
import type { Point } from '../humanize.js';
import {
    RemoteDeviceError,
    type AppSession,
    type AppSessionOptions,
    type AppState,
    type Eyes,
    type PasscodeKeypadLayout,
    type PhoneTouch,
    type RemoteAction,
    type ScreenInfo,
    type ScreenSize,
} from '../phone.js';
import type { PhoneControl } from '../phone-control.js';
import { typeText, type TypingReport } from '../skills/typing.js';
import { lock, unlock } from '../skills/unlock.js';
import type { RemoteControl } from '../wda-remote.js';
import {
    BleHands,
    BleRemoteError,
    screenInfoFromPixels,
    type BleHandsOptions,
    type BleRemoteStats,
    type BleVerifyPolicy,
    type BleVerifyRecord,
    type PointerTracker,
} from './ble-hands.js';
import type { CursorObservation } from './cursor-tracker.js';
import type { ResolvedBleCalibration } from './pointer-planner.js';

// The pointer code moved to ble-hands.ts; re-exported so older imports keep working.
export * from './ble-hands.js';
export { DevicectlAppSession } from '../apps/devicectl-app-session.js';

export interface BleRemoteControlOptions extends Omit<BleHandsOptions, 'readScreen'> {
    /** The phone's eyes: DVT frames (UI state, keyboard matching). Default: a DvtEyes on the 'dvt' service. */
    eyes?: Eyes;
    /** The phone's passcode, for the unlock (devices.json `passcode`). Not given: the phone must have none. */
    passcode?: string;
    /** Where the profile expects the passcode keys; only compared with the keys seen on screen. */
    passcodeKeypadLayout?: PasscodeKeypadLayout;
}

function validPoint(x: number, y: number, { width, height }: ScreenSize): boolean {
    return Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= width && y >= 0 && y <= height;
}

const UNSUPPORTED: Partial<Record<RemoteAction['type'], string>> = {
    home: 'Home',
    lock: 'Lock',
    wake: 'Wake',
    unlock: 'Unlock',
    volumeUp: 'Volume up',
    volumeDown: 'Volume down',
};

export class BleRemoteControl implements RemoteControl, PhoneControl {
    readonly deviceUdid: string;
    /** The phone's eyes (DVT). */
    readonly eyes: Eyes;
    /** The pointer: strokes, verify/press policy, link handling, stats; and apps over devicectl. */
    readonly hands: BleHands;
    private readonly log: (message: string) => void;
    private readonly passcode: string | undefined;
    private readonly passcodeKeypadLayout: PasscodeKeypadLayout | undefined;

    constructor(options: BleRemoteControlOptions) {
        this.deviceUdid = options.udid;
        this.log = options.log ?? ((message) => console.log(`[ble] ${message}`));
        this.eyes = options.eyes ?? withLastFrame(new DvtEyes({ udid: options.udid, service: 'dvt' }), options.udid);
        this.passcode = options.passcode;
        this.passcodeKeypadLayout = options.passcodeKeypadLayout;
        const { eyes: _eyes, passcode: _passcode, passcodeKeypadLayout: _layout, ...handsOptions } = options;
        this.hands = new BleHands({ ...handsOptions, readScreen: () => this.readScreen() });
    }

    // What the BLE tools and tests read off the hands.
    get calibration(): ResolvedBleCalibration { return this.hands.calibration; }
    get policy(): BleVerifyPolicy { return this.hands.policy; }
    get stats(): BleRemoteStats { return this.hands.stats; }
    get lastVerify(): BleVerifyRecord | undefined { return this.hands.lastVerify; }
    get lastDrag(): BleHands['lastDrag'] { return this.hands.lastDrag; }
    get uncertaintyPt(): number { return this.hands.uncertaintyPt; }
    get movesSinceSync(): number { return this.hands.movesSinceSync; }
    get tracker(): PointerTracker { return this.hands.tracker; }

    assertTarget(udid: string): void {
        if (udid !== this.deviceUdid) throw new RemoteDeviceError('Remote control is not configured for this device');
    }

    // ---- screen

    async getScreenInfo(udid: string): Promise<ScreenInfo> {
        this.assertTarget(udid);
        return this.hands.screenInfo();
    }

    /** The screen size read off a DVT frame (the hands ask once, when none was given). */
    private async readScreen(): Promise<ScreenInfo> {
        const frame = await this.eyes.frame();
        const { width, height } = await sharp(frame).metadata();
        if (!width || !height) throw new RemoteDeviceError('Could not read the screen size from a DVT frame');
        return screenInfoFromPixels(width, height);
    }

    /** Lossless PNG without the pointer (DVT). */
    async getScreenshot(udid: string): Promise<Buffer> {
        this.assertTarget(udid);
        return this.eyes.lossless();
    }

    /** Same as getScreenshot: DVT frames are lossless already. */
    getLosslessScreenshot(udid: string): Promise<Buffer> {
        return this.getScreenshot(udid);
    }

    /** The screen now, without the pointer (DVT): what flows read UI state from. */
    async captureScreen(udid: string): Promise<Buffer> {
        this.assertTarget(udid);
        return this.eyes.frame();
    }

    /** A CoreDevice frame (pointer drawn). Re-syncs the pointer estimate on the way when no gesture runs. */
    async captureWithPointer(udid: string): Promise<{ frame: Buffer; observation?: CursorObservation }> {
        this.assertTarget(udid);
        return this.hands.captureWithPointer();
    }

    async getMjpegStream(udid: string): Promise<Response> {
        this.assertTarget(udid);
        throw new BleRemoteError('unsupported', 'A BLE phone has no WDA video stream; use frames (captureScreen) instead');
    }

    async isLocked(udid: string): Promise<boolean> {
        this.assertTarget(udid);
        return this.hands.isLocked();
    }

    /**
     * The unlock skill (skills/unlock.ts). A mouse can't press the side button or read the lock state, so
     * the hands lend a lock screen helper (CoreDevice HID over the cable) that is open only for the unlock.
     * Hands built without a helper: nothing is done, the phone must already be unlocked (by hand).
     */
    async unlock(udid: string): Promise<void> {
        this.assertTarget(udid);
        if (!this.hands.can.unlock) {
            this.log('BLE phone: no unlock over a mouse; it must already be unlocked (by hand)');
            return;
        }
        await unlock(this.eyes, this.hands, {
            passcode: this.passcode, keypad: this.passcodeKeypadLayout, screen: await this.hands.screenInfo(),
            log: (message) => this.log(`unlock: ${message}`),
        });
    }

    /** The lock skill, through the lock screen helper. */
    async lock(udid: string): Promise<void> {
        this.assertTarget(udid);
        if (!this.hands.can.unlock) throw new BleRemoteError('unsupported', 'A BLE phone cannot be locked over the mouse; lock it by hand');
        await lock(this.hands);
    }

    // ---- input

    async performAction(udid: string, action: RemoteAction): Promise<void> {
        this.assertTarget(udid);
        if (action.type === 'type') {
            const field = action.x !== undefined && action.y !== undefined ? { x: action.x, y: action.y } : undefined;
            await this.typeText(udid, action.text, { field, wpm: action.wpm, typoRate: action.typoRate });
            return;
        }
        if (action.type === 'tap' || action.type === 'swipe') {
            const screen = await this.hands.screenInfo();
            const valid = action.type === 'tap'
                ? validPoint(action.x, action.y, screen.screenSize)
                : validPoint(action.startX, action.startY, screen.screenSize) && validPoint(action.endX, action.endY, screen.screenSize);
            if (!valid) throw new RemoteDeviceError('Touch coordinates are outside the device screen');
            const gesture = planTouchGesture(action, screen.screenSize, this.hands.random);
            const tolerancePt = action.type === 'tap' ? this.policy.pressTolerancePt : this.policy.swipeTolerancePt;
            await this.hands.performWith(gesture.actions, tolerancePt);
            return;
        }
        throw new BleRemoteError('unsupported', `${UNSUPPORTED[action.type] ?? action.type} needs a hardware button press; a BLE mouse can't press it (no WDA on this phone)`);
    }

    /** This device's touch screen for flows that plan their own gestures (src/tiktok/actions.ts). */
    touch(udid: string): PhoneTouch {
        this.assertTarget(udid);
        return { udid, perform: (actions) => this.hands.perform(actions) };
    }

    /** One tap at (x, y), points. `humanize` varies the press length (same as WDA). */
    async tap(udid: string, point: Point, options: { humanize?: boolean; tolerancePt?: number } = {}): Promise<void> {
        this.assertTarget(udid);
        await this.hands.tap(point, options);
    }

    /** Two taps at the same spot within iOS's double-tap window. */
    async doubleTap(udid: string, point: Point, options: { tolerancePt?: number } = {}): Promise<void> {
        this.assertTarget(udid);
        await this.hands.doubleTap(point, options);
    }

    /** Press and hold at (x, y): default hold 600-900 ms. */
    async longPress(udid: string, point: Point, options: { holdMs?: number; tolerancePt?: number } = {}): Promise<void> {
        this.assertTarget(udid);
        await this.hands.longPress(point, options);
    }

    /** Press-drag from `from` to `to` over ~durationMs (humanize like WDA: undefined = straight, 'path', 'full'). */
    async swipe(udid: string, from: Point, to: Point, durationMs: number, options: { humanize?: 'path' | 'full' } = {}): Promise<void> {
        this.assertTarget(udid);
        await this.hands.swipe(from, to, durationMs, options);
    }

    /**
     * The typing skill (skills/typing.ts): opens the keyboard (tapping `field`), reads keys off DVT frames and
     * taps each key with the mouse. The hands are held for the whole text, each press uses the key tolerance,
     * and keys under the drawn pointer are not compared (iOS 27 draws it into DVT frames for ~15 s after a move).
     */
    async typeText(udid: string, text: string, options: { field?: Point; wpm?: number; typoRate?: number } = {}): Promise<TypingReport> {
        this.assertTarget(udid);
        return typeText(this.eyes, this.hands, text, { ...options, screen: await this.hands.screenInfo() });
    }

    /** Find the pointer again (see BleHands.relocate). */
    async relocate(udid: string, options: { onSpringBoard?: boolean } = {}): Promise<Point> {
        this.assertTarget(udid);
        return this.hands.relocate(options);
    }

    /** Everything a tap does except the press (see BleHands.aimAt). */
    async aimAt(udid: string, target: Point, options: { tolerancePt?: number } = {}): Promise<{ predicted: Point; verify?: BleVerifyRecord }> {
        this.assertTarget(udid);
        return this.hands.aimAt(target, options);
    }

    /** The reports of a drag (see BleHands.planDragReports). */
    planDragReports(frames: ReadonlyArray<Point & { t: number }>, intervalMs: number): ReturnType<BleHands['planDragReports']> {
        return this.hands.planDragReports(frames, intervalMs);
    }

    /** Where the pointer may be drawn in a frame now (hands.occlusion()). */
    pointerOcclusion(): Array<{ x: number; y: number; radiusPt: number }> {
        return this.hands.occlusion();
    }

    // ---- apps (devicectl, through the hands)

    /** Opens the app: `launch` = cold relaunch, else attach (launch if not running, bring to the front). */
    async openApp(udid: string, bundleId: string, options: AppSessionOptions): Promise<AppSession> {
        this.assertTarget(udid);
        return this.hands.openApp(bundleId, options);
    }

    async appState(udid: string, bundleId: string): Promise<AppState> {
        this.assertTarget(udid);
        return this.hands.appState(bundleId);
    }

    /** Cold start (terminates a running copy first). */
    async launchApp(udid: string, bundleId: string): Promise<void> {
        this.assertTarget(udid);
        await this.hands.launchApp(bundleId);
    }

    /** Brings the app to the front, launching it if needed. */
    async activateApp(udid: string, bundleId: string): Promise<void> {
        this.assertTarget(udid);
        await this.hands.activateApp(bundleId);
    }

    /** Closes the app; false when it wasn't running. */
    async terminateApp(udid: string, bundleId: string): Promise<boolean> {
        this.assertTarget(udid);
        return this.hands.terminateApp(bundleId);
    }

    /** Opens a URL in `bundleId` (an http(s) URL without one opens in Safari). */
    async openUrl(udid: string, url: string, options: { bundleId?: string } = {}): Promise<void> {
        this.assertTarget(udid);
        await this.hands.openUrl(url, options);
    }

    /** Release the button, close the serial port and the capture helpers. */
    async close(): Promise<void> {
        await this.hands.close();
        await this.eyes.close();
    }

    forget(): void {
        void this.close();
    }
}
