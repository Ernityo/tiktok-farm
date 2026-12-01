// What automation flows need from a phone, whatever drives it: WDA
// (WdaRemoteControl), CoreDevice HID (CoreDeviceRemoteControl) or the BLE
// mouse (BleRemoteControl). Flows take
// a PhoneControl; only WDA-specific code (registration, wda-service, WDA
// checks) uses WdaRemoteControl itself. Which backend a phone uses is
// the `hands` field of its devices.json entry (old name `controlBackend`;
// controlBackendOf in registry.ts). New code takes a Phone from openPhone
// (open-phone.ts) instead.

import type { AppSession, AppSessionOptions, AppState, Eyes, Hands, PhoneTouch, RemoteAction, ScreenInfo } from './phone.js';
import type { TypingReport } from './typing.js';

// Moved to phone.ts; re-exported so older imports keep working.
export type { AppSession, AppSessionOptions } from './phone.js';

export type ControlBackend = 'wda' | 'coredevice' | 'ble';

/**
 * One phone's controls. Methods take the phone's udid (like the dashboard's
 * multi-device RemoteControl) and refuse any other phone.
 */
export interface PhoneControl {
    /** Screen size in points and the points → pixels scale. */
    getScreenInfo(udid: string): Promise<ScreenInfo>;
    /** The phone's eyes (eyes/): what captureScreen and getLosslessScreenshot call. */
    readonly eyes: Eyes;
    /** The phone's hands (hands/, ble/ble-hands.ts): gestures, buttons, lock state and apps. The other methods here delegate to them. */
    readonly hands: Hands;
    /** The screen now, full resolution, as fast as the backend allows (may be JPEG): eyes.frame(). */
    captureScreen(udid: string): Promise<Buffer>;
    /** A PNG of the screen straight from the backend. */
    getScreenshot(udid: string): Promise<Buffer>;
    /** A full-resolution lossless PNG (for pixel matching such as the on-screen keyboard): eyes.lossless(). */
    getLosslessScreenshot(udid: string): Promise<Buffer>;
    /** A multipart MJPEG live view; `signal` closes it when the viewer leaves. */
    getMjpegStream(udid: string, signal?: AbortSignal): Promise<Response>;

    /** A tap, swipe, button press, lock/unlock or typing (see RemoteAction). */
    performAction(udid: string, action: RemoteAction): Promise<void>;
    /** The touch screen, for flows that plan their own gestures (src/tiktok/actions.ts). */
    touch(udid: string): PhoneTouch;
    /** Types like a person on the on-screen keyboard (typing.ts), tapping `field` first when given. */
    typeText(udid: string, text: string, options?: { field?: { x: number; y: number }; wpm?: number; typoRate?: number }): Promise<TypingReport>;

    isLocked(udid: string): Promise<boolean>;
    /** Wakes and unlocks the phone (with its passcode); does nothing when it is unlocked. */
    unlock(udid: string): Promise<void>;
    /** Locks the phone; does nothing when it is locked. */
    lock(udid: string): Promise<void>;

    /** Opens `bundleId` for automation and hands back its session. */
    openApp(udid: string, bundleId: string, options: AppSessionOptions): Promise<AppSession>;
    /** Launches an app (relaunching it from cold when it already runs). */
    launchApp(udid: string, bundleId: string): Promise<void>;
    /** Brings an app to the front, launching it if it isn't running. */
    activateApp(udid: string, bundleId: string): Promise<void>;
    /** Closes an app. False when it wasn't running. */
    terminateApp(udid: string, bundleId: string): Promise<boolean>;
    appState(udid: string, bundleId: string): Promise<AppState>;
    /** Opens a URL (a deep link, say), in `bundleId` when given. */
    openUrl(udid: string, url: string, options?: { bundleId?: string }): Promise<void>;

    /** Releases background helpers (screenshot processes, connections). */
    close(): void;
}
