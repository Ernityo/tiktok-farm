// What automation flows need from a phone, whatever drives it: WDA
// (WdaRemoteControl), CoreDevice HID (CoreDeviceRemoteControl) or the BLE
// mouse (BleRemoteControl). Flows take
// a PhoneControl; only WDA-specific code (registration, wda-service, WDA
// checks) uses WdaRemoteControl itself. Which backend a phone uses is
// RegisteredDevice.controlBackend (registry.ts).

import type { TypingReport } from './typing.js';
import type { AppState, PhoneTouch, RemoteAction, ScreenInfo } from './wda-remote.js';

export type ControlBackend = 'wda' | 'coredevice' | 'ble';

/** How to open an app for automation (PhoneControl.openApp). */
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

/**
 * One phone's controls. Methods take the phone's udid (like the dashboard's
 * multi-device RemoteControl) and refuse any other phone.
 */
export interface PhoneControl {
    /** Screen size in points and the points → pixels scale. */
    getScreenInfo(udid: string): Promise<ScreenInfo>;
    /** The screen now, full resolution, as fast as the backend allows (may be JPEG). See screen-capture.ts. */
    captureScreen(udid: string): Promise<Buffer>;
    /** A PNG of the screen straight from the backend. */
    getScreenshot(udid: string): Promise<Buffer>;
    /** A full-resolution lossless PNG (for pixel matching such as the on-screen keyboard). */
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
