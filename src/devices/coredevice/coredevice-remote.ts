// PhoneControl for iOS 27+ phones driven over the USB cable through CoreDevice,
// without WebDriverAgent. A thin wrapper: it holds the phone's eyes (helper
// screenshots) and hands (hands/coredevice-hands.ts: HID touches, buttons, lock
// state, apps over devicectl) on one HID helper link. Gestures are planned by
// the same code as WdaRemoteControl (planTouchGesture, humanize.ts, typing.ts /
// screen-keyboard.ts, unlockWithKeypad). Typing, unlock and lock still live
// here until they become skills.
//
// See docs/ios27-coredevice-control-plan.md and docs/hands-eyes-brain-plan.md.

import sharp from 'sharp';

import type { DevicectlRunner } from '../apps/devicectl.js';
import { coordinatesForProfile } from '../coordinates.js';
import { planTouchGesture, unlockWithKeypad, validateAction, validatePoint } from '../gestures.js';
import { HelperEyes } from '../eyes/helper-eyes.js';
import { withLastFrame } from '../eyes/with-last-frame.js';
import { CoreDeviceHands, type TouchSampling } from '../hands/coredevice-hands.js';
import type { LastFrameStore } from '../last-frame.js';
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
} from '../phone.js';
import type { PhoneControl } from '../phone-control.js';
import { ScreenKeyboard } from '../screen-keyboard.js';
import { MAX_TYPING_LENGTH, typeOnKeyboard, type TypingReport } from '../typing.js';
import { RestartingHidLink, type HidLinkHandle } from './hid-link.js';

// The touch timeline code moved to hands/coredevice-hands.ts; re-exported so older imports keep working.
export {
    pointerActionsToFrames,
    TOUCH_SAMPLE_JITTER_MAX_MS,
    TOUCH_SAMPLE_JITTER_SD_MS,
    TOUCH_SAMPLE_PERIOD_MS,
    type TouchSampling,
} from '../hands/coredevice-hands.js';
export type { DevicectlRunner } from '../apps/devicectl.js';

// ---- the control ----

export interface CoreDeviceRemoteOptions {
    deviceUdid: string;
    /** The HID helper link (default: a RestartingHidLink that refuses phones below iOS 27). */
    link?: HidLinkHandle;
    /** Tests: a fake devicectl runner (apps/devicectl.ts). */
    devicectl?: DevicectlRunner;
    passcode?: string;
    passcodeKeypadLayout?: PasscodeKeypadLayout;
    /** Touch sample cadence and jitter (see TOUCH_SAMPLE_PERIOD_MS). */
    sampling?: TouchSampling;
    /** Live view frames per second (getMjpegStream). Default 3. */
    mjpegFps?: number;
    /** The phone's eyes (default: HelperEyes on the link, recording the last frame). */
    eyes?: Eyes;
    /** Where the default eyes keep the last frame; null: nowhere. */
    lastFrames?: LastFrameStore | null;
    sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_MJPEG_FPS = 3;
const MJPEG_BOUNDARY = 'BoundaryString';
const MJPEG_MAX_FAILURES = 3;

export class CoreDeviceRemoteControl implements PhoneControl {
    readonly deviceUdid: string;
    readonly link: HidLinkHandle;
    /** Lossless PNGs from the helper's DVT channel (there is no faster JPEG path). */
    readonly eyes: Eyes;
    /** HID touches, buttons, lock state and apps. */
    readonly hands: CoreDeviceHands;
    readonly passcode: string | undefined;
    readonly passcodeKeypadLayout: PasscodeKeypadLayout;
    private readonly mjpegFps: number;
    private readonly sleep: (ms: number) => Promise<void>;

    constructor({
        deviceUdid,
        link,
        devicectl,
        passcode,
        passcodeKeypadLayout = coordinatesForProfile().passcodeKeypad,
        sampling = {},
        mjpegFps = DEFAULT_MJPEG_FPS,
        eyes,
        lastFrames,
        sleep,
    }: CoreDeviceRemoteOptions) {
        if (!deviceUdid) throw new RemoteDeviceError('CoreDevice control needs the phone\'s udid');
        this.deviceUdid = deviceUdid;
        this.link = link ?? new RestartingHidLink({ udid: deviceUdid });
        this.passcode = passcode;
        this.passcodeKeypadLayout = passcodeKeypadLayout;
        this.mjpegFps = mjpegFps > 0 ? mjpegFps : DEFAULT_MJPEG_FPS;
        this.eyes = eyes ?? withLastFrame(new HelperEyes({ screenshot: () => this.screenshot() }), deviceUdid, lastFrames);
        this.sleep = sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
        this.hands = new CoreDeviceHands({ udid: deviceUdid, link: this.link, devicectl, sampling, sleep: this.sleep });
    }

    assertTarget(udid: string): void {
        if (udid !== this.deviceUdid) throw new RemoteDeviceError('Remote control is not configured for this device');
    }

    // ---- screen ----

    /** Points and scale from the phone's display info (portrait). No status bar size: CoreDevice doesn't report one. */
    async getScreenInfo(udid: string, options: { force?: boolean } = {}): Promise<ScreenInfo> {
        this.assertTarget(udid);
        return this.hands.screenInfo(options);
    }

    async getScreenshot(udid: string): Promise<Buffer> {
        this.assertTarget(udid);
        return this.screenshot();
    }

    async captureScreen(udid: string): Promise<Buffer> {
        this.assertTarget(udid);
        return this.eyes.frame();
    }

    async getLosslessScreenshot(udid: string): Promise<Buffer> {
        this.assertTarget(udid);
        return this.eyes.lossless();
    }

    /**
     * A live view in WDA's MJPEG format (`multipart/x-mixed-replace;
     * boundary=BoundaryString`, JPEG parts with Content-Length) built from helper
     * screenshots at `mjpegFps`, until `signal` aborts or the reader cancels. The
     * first frame is taken before this returns, so a broken link throws here.
     */
    async getMjpegStream(udid: string, signal?: AbortSignal): Promise<Response> {
        this.assertTarget(udid);
        if (signal?.aborted) throw new RemoteDeviceError('The live view was closed before it started');
        const first = await this.jpegFrame();
        const intervalMs = 1000 / this.mjpegFps;
        const encoder = new TextEncoder();
        const part = (jpeg: Buffer): Uint8Array => Buffer.concat([
            encoder.encode(`--${MJPEG_BOUNDARY}\r\nContent-type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`),
            jpeg,
            encoder.encode('\r\n'),
        ]);
        let stopped = false;
        let wake: (() => void) | undefined;
        const stop = () => { stopped = true; wake?.(); };
        signal?.addEventListener('abort', stop, { once: true });
        const pause = (ms: number) => new Promise<void>((resolve) => {
            if (stopped) return resolve();
            const timer = setTimeout(() => { wake = undefined; resolve(); }, ms);
            wake = () => { clearTimeout(timer); wake = undefined; resolve(); };
        });
        let pending: Buffer | undefined = first;
        let nextAt = Date.now();
        let failures = 0;
        const body = new ReadableStream<Uint8Array>({
            pull: async (controller) => {
                for (;;) {
                    if (stopped) {
                        signal?.removeEventListener('abort', stop);
                        controller.close();
                        return;
                    }
                    if (pending) {
                        const jpeg = pending;
                        pending = undefined;
                        nextAt += intervalMs;
                        controller.enqueue(part(jpeg));
                        return;
                    }
                    await pause(Math.max(0, nextAt - Date.now()));
                    if (stopped) continue;
                    try {
                        pending = await this.jpegFrame();
                        failures = 0;
                    } catch (error) {
                        failures += 1;
                        if (failures >= MJPEG_MAX_FAILURES) {
                            signal?.removeEventListener('abort', stop);
                            controller.error(error);
                            return;
                        }
                        nextAt = Date.now() + intervalMs;
                    }
                }
            },
            cancel: () => stop(),
        });
        return new Response(body, { headers: { 'content-type': `multipart/x-mixed-replace; boundary=${MJPEG_BOUNDARY}` } });
    }

    private async screenshot(): Promise<Buffer> {
        try {
            return await this.link.screenshot();
        } catch (error) {
            throw asRemoteError(error);
        }
    }

    private async jpegFrame(): Promise<Buffer> {
        const png = await this.screenshot();
        return sharp(png).jpeg({ quality: 70 }).toBuffer();
    }

    // ---- touch ----

    /** This phone's touch screen: each perform() is one helper timeline. */
    touch(udid: string): PhoneTouch {
        this.assertTarget(udid);
        return { udid, perform: (actions) => this.hands.perform(actions) };
    }

    async performAction(udid: string, action: RemoteAction): Promise<void> {
        this.assertTarget(udid);
        switch (action.type) {
            case 'type': {
                const field = action.x !== undefined && action.y !== undefined ? { x: action.x, y: action.y } : undefined;
                await this.typeText(udid, action.text, { field, wpm: action.wpm, typoRate: action.typoRate });
                return;
            }
            case 'home':
                await this.hands.button('home');
                return;
            case 'unlock':
                await this.unlock(udid);
                return;
            case 'lock':
                await this.lock(udid);
                return;
            case 'wake':
                await this.wake();
                return;
            case 'volumeUp':
            case 'volumeDown':
                await this.hands.button(action.type);
                return;
            default: {
                const screen = await this.getScreenInfo(udid);
                validateAction(action, screen.screenSize);
                const gesture = planTouchGesture(action, screen.screenSize);
                await this.hands.perform(gesture.actions);
            }
        }
    }

    /**
     * Types like a person on the on-screen keyboard (typing.ts), exactly as WDA
     * does: keys read off lossless helper screenshots, every key a real HID tap,
     * and a word's taps played as one timeline. Never a HID keyboard (iOS would
     * hide the on-screen one).
     */
    async typeText(
        udid: string,
        text: string,
        options: { field?: { x: number; y: number }; wpm?: number; typoRate?: number } = {},
    ): Promise<TypingReport> {
        this.assertTarget(udid);
        if (typeof text !== 'string' || !text.length) throw new RemoteDeviceError('Enter some text to type');
        if (Array.from(text).length > MAX_TYPING_LENGTH) {
            throw new RemoteDeviceError(`Text is too long to type (max ${MAX_TYPING_LENGTH} characters)`);
        }
        const screen = await this.getScreenInfo(udid);
        if (options.field && !validatePoint(options.field.x, options.field.y, screen.screenSize)) {
            throw new RemoteDeviceError('Text field coordinates are outside the device screen');
        }
        try {
            const keyboard = new ScreenKeyboard({
                screenshot: () => this.getLosslessScreenshot(udid),
                scale: screen.scale,
                perform: (actions) => this.hands.perform(actions),
                performSequence: (actions) => this.hands.performTapSequence(actions),
            });
            await keyboard.open(options.field);
            return await typeOnKeyboard(keyboard, text, { wpm: options.wpm, typoRate: options.typoRate });
        } catch (error) {
            throw asRemoteError(error);
        }
    }

    // ---- buttons and lock ----

    async isLocked(udid: string): Promise<boolean> {
        this.assertTarget(udid);
        return this.hands.isLocked();
    }

    async unlock(udid: string): Promise<void> {
        this.assertTarget(udid);
        await unlockWithKeypad({
            isLocked: () => this.hands.isLocked(),
            // A raw press: Home on the lock screen does not move the front app away.
            pressHome: () => this.hands.pressButton('home'),
            screenSize: async () => (await this.hands.screenInfo()).screenSize,
            perform: (actions) => this.hands.perform(actions),
            sleep: this.sleep,
        }, this.passcode, this.passcodeKeypadLayout);
    }

    /** A short side-button press (a ~0.4 s hold would open Siri), checked through the lock state and pressed once more if it didn't take. */
    async lock(udid: string): Promise<void> {
        this.assertTarget(udid);
        if (await this.hands.isLocked()) return;
        for (let press = 0; press < 2; press += 1) {
            await this.hands.button('lock');
            for (let check = 0; check < 6; check += 1) {
                await this.sleep(200);
                if (await this.hands.isLocked()) return;
            }
        }
        throw new RemoteDeviceError('Device did not lock after pressing the side button');
    }

    /**
     * Lights the screen without unlocking it, and never leaves an unlocked
     * phone's app: when the phone is unlocked (its screen is on, iOS locks it as
     * it goes dark) nothing is pressed; when it is locked, one Home press wakes
     * it onto the lock screen. (WDA presses Home either way, which sends an
     * unlocked phone to the Home Screen.)
     */
    private async wake(): Promise<void> {
        if (!(await this.hands.isLocked())) return;
        await this.hands.pressButton('home');
    }

    // ---- apps (devicectl, through the hands) ----

    async openApp(udid: string, bundleId: string, options: AppSessionOptions): Promise<AppSession> {
        this.assertTarget(udid);
        return this.hands.openApp(bundleId, options);
    }

    /** Starts the app from cold. */
    async launchApp(udid: string, bundleId: string): Promise<void> {
        this.assertTarget(udid);
        await this.hands.launchApp(bundleId);
    }

    /** Brings the app to the front without restarting it, launching it if it isn't running. */
    async activateApp(udid: string, bundleId: string): Promise<void> {
        this.assertTarget(udid);
        await this.hands.activateApp(bundleId);
    }

    /** Closes the app and waits until it is gone. False when it wasn't running. */
    async terminateApp(udid: string, bundleId: string): Promise<boolean> {
        this.assertTarget(udid);
        return this.hands.terminateApp(bundleId);
    }

    /** unknown (not installed), notRunning, or running (see DevicectlApps.appState). */
    async appState(udid: string, bundleId: string): Promise<AppState> {
        this.assertTarget(udid);
        return this.hands.appState(bundleId);
    }

    /** Opens a URL in `bundleId`; an http(s) URL without one opens in Safari. */
    async openUrl(udid: string, url: string, options: { bundleId?: string } = {}): Promise<void> {
        this.assertTarget(udid);
        await this.hands.openUrl(url, options);
    }

    /** Stops the HID helper. */
    close(): void {
        this.link.close();
    }
}

function asRemoteError(error: unknown): RemoteDeviceError {
    if (error instanceof RemoteDeviceError) return error;
    return new RemoteDeviceError(error instanceof Error ? error.message : String(error), { cause: error });
}
