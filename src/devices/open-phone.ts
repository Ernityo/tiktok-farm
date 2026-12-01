// The one factory: a devices.json entry in, a Phone out (phone.ts).
//
// openPhone picks the hands from the entry's `hands` field (old name:
// `controlBackend`) and the eyes from its `eyes` field, builds both, reads
// the screen size once, and returns the Phone brain code works with.
//
// - 'wda' (the default): one WDA client for hands and eyes. The WDA URL and
//   MJPEG URL come from wdaUrlsFor. Before anything reaches the phone, the WDA
//   answering there must be the one wda-service launched on this phone
//   (verify-wda.ts). The MJPEG stream settings of a run belong to the app
//   session the hands open (wda/stream-settings.ts).
// - 'coredevice': one HID helper per phone and process, shared. Every Phone
//   holds a lease on it; the helper stops when the last lease is closed.
// - 'ble': the ESP32 mouse, built from the entry's BLE fields. DVT frames for
//   the brain, private pointer frames for the hands, and a lock screen helper
//   that is open only for an unlock or a lock.
//
// phone.close() releases all of it and may be called twice.
//
// Every flow gets its phone here (or from phone-pool.ts, which calls this).
// The old factory (phone-control-factory.ts, registry-remote.ts) has no
// callers left in brain code; step 8 of docs/hands-eyes-brain-plan.md deletes it.

import sharp from 'sharp';

import type { DevicectlRunner } from './apps/devicectl.js';
import { BleHands, screenInfoFromPixels, type BleHandsOptions } from './ble/ble-hands.js';
import { coordinatesForProfile } from './coordinates.js';
import { RestartingHidLink, type HidLinkHandle } from './coredevice/hid-link.js';
import { DvtEyes } from './eyes/dvt-eyes.js';
import { HelperEyes } from './eyes/helper-eyes.js';
import { WdaEyes, type WdaEyesOptions } from './eyes/wda-eyes.js';
import { withLastFrame } from './eyes/with-last-frame.js';
import { CoreDeviceHands, type TouchSampling } from './hands/coredevice-hands.js';
import { WdaHands } from './hands/wda-hands.js';
import type { LastFrameStore } from './last-frame.js';
import { RemoteDeviceError, type Eyes, type Hands, type Phone, type PhoneBackend, type PhoneEyesKind, type ScreenInfo } from './phone.js';
import { controlBackendOf, eyesOf, loadRegisteredDevices, type RegisteredDevice } from './registry.js';
import { typeText } from './skills/typing.js';
import { lock, unlock } from './skills/unlock.js';
import { checkWdaTarget, verifyWdaTarget } from './verify-wda.js';
import { frameQualityFromEnv, WdaStreamTuning } from './wda/stream-settings.js';
import { WdaClient } from './wda/wda-client.js';

export interface OpenPhoneOptions {
    /** Read for WDA_URL, MJPEG_URL, WDA_LOCAL_PORT, MJPEG_LOCAL_PORT, IOS_PASSCODE and AGENT_FRAME_QUALITY. Default: process.env. */
    env?: NodeJS.ProcessEnv;
    /** The passcode for `phone.unlock()`. Default: the entry's `passcode`, then env IOS_PASSCODE. */
    passcode?: string;
    /** Where the eyes keep the last frame (last-frame.ts). null: nowhere. Default: the shared store. */
    lastFrames?: LastFrameStore | null;
    /** WDA phones only. */
    wda?: {
        /** Used as given, before wdaUrlsFor. */
        wdaUrl?: string;
        mjpegUrl?: string;
        /** The identity check, run before anything reaches the phone. Default: verifyWdaTarget. */
        verify?: (udid: string, wdaUrl: string) => Promise<void>;
        /** Tests: a fake WDA. With one, lossless images never start a DVT helper (unless `dvt` says so). */
        fetchImpl?: typeof fetch;
        timeoutMs?: number;
        /** The lossless source of WdaEyes (see eyes/wda-eyes.ts). */
        dvt?: WdaEyesOptions['dvt'];
        /**
         * When WDA's MJPEG stream is set to full resolution (not with eyes 'dvt', which have no stream):
         * - 'app' (default): on every app session the hands open; put back when that session closes.
         * - 'now': while the phone is open, for tools that read frames without opening an app (eyes:check).
         * - 'off': never.
         */
        stream?: 'app' | 'now' | 'off';
        /** JPEG quality of stream frames. Default: env AGENT_FRAME_QUALITY, else 80. */
        frameQuality?: number;
    };
    /** CoreDevice phones only. Read when the phone's shared helper is built; a later open of the same phone reuses that one. */
    coreDevice?: {
        /** Tests: the helper link. Default: a RestartingHidLink. */
        link?: () => HidLinkHandle;
        /** Tests: a fake devicectl runner. */
        devicectl?: DevicectlRunner;
        sampling?: TouchSampling;
        sleep?: (ms: number) => Promise<void>;
    };
    /** BLE phones only: goes to BleHands over the entry's BLE fields (tools and tests). `eyes` replaces the DVT eyes. */
    ble?: Partial<Omit<BleHandsOptions, 'udid' | 'readScreen'>> & { eyes?: Eyes };
}

/** A Phone whose hands are known: for the few tools that are about one backend (ble:tap-check). */
export type PhoneWith<H extends Hands> = Phone & { readonly hands: H };

/**
 * Where a WDA phone's WDA and MJPEG server answer on this Mac. The one place that decides it:
 * env WDA_URL (MJPEG_URL), else the entry's wdaLocalPort (mjpegLocalPort) on 127.0.0.1, else env
 * WDA_LOCAL_PORT (MJPEG_LOCAL_PORT), else 8100 (9100).
 */
export function wdaUrlsFor(
    device: Pick<RegisteredDevice, 'wdaLocalPort' | 'mjpegLocalPort'>,
    env: NodeJS.ProcessEnv = process.env,
): { wdaUrl: string; mjpegUrl: string } {
    return {
        wdaUrl: env.WDA_URL ?? `http://127.0.0.1:${device.wdaLocalPort ?? Number(env.WDA_LOCAL_PORT ?? 8100)}`,
        mjpegUrl: env.MJPEG_URL ?? `http://127.0.0.1:${device.mjpegLocalPort ?? Number(env.MJPEG_LOCAL_PORT ?? 9100)}`,
    };
}

/**
 * Why the phone cannot be opened right now, or undefined when it can. A WDA phone: its WDA is not up, or
 * is not confirmed as this phone's (verify-wda.ts). The other phones have nothing to wait for. Nothing is
 * sent to the phone.
 */
export async function phoneNotReady(
    device: RegisteredDevice,
    options: { env?: NodeJS.ProcessEnv; wdaUrl?: string; check?: (udid: string, wdaUrl: string) => Promise<string | undefined> } = {},
): Promise<string | undefined> {
    if (controlBackendOf(device) !== 'wda') return undefined;
    const wdaUrl = options.wdaUrl ?? wdaUrlsFor(device, options.env).wdaUrl;
    return (options.check ?? ((udid, url) => checkWdaTarget(udid, url)))(device.udid, wdaUrl);
}

/** Opens the phone of a devices.json entry. Close it when done. */
export function openPhone(device: RegisteredDevice, options: OpenPhoneOptions = {}): Promise<Phone> {
    const backend = controlBackendOf(device);
    if (backend === 'coredevice') return openCoreDevicePhone(device, options);
    if (backend === 'ble') return openBlePhone(device, options);
    return openWdaPhone(device, options);
}

/** openPhone after looking the phone up in devices.json. Throws when it is not registered. */
export async function openPhoneByUdid(
    udid: string,
    options: OpenPhoneOptions & { loadDevices?: () => Promise<RegisteredDevice[]> } = {},
): Promise<Phone> {
    const { loadDevices = () => loadRegisteredDevices(), ...rest } = options;
    const device = (await loadDevices()).find((entry) => entry.udid === udid);
    if (!device) throw new Error(`Device ${udid} is not registered in devices.json`);
    return openPhone(device, rest);
}

// ---- WDA ----

export async function openWdaPhone(device: RegisteredDevice, options: OpenPhoneOptions = {}): Promise<PhoneWith<WdaHands>> {
    const { udid } = device;
    const env = options.env ?? process.env;
    const wda = options.wda ?? {};
    const urls = wdaUrlsFor(device, env);
    const wdaUrl = wda.wdaUrl ?? urls.wdaUrl;
    const mjpegUrl = wda.mjpegUrl ?? urls.mjpegUrl;
    const eyesKind = eyesOf(device);
    const streamMode = eyesKind === 'dvt' ? 'off' : wda.stream ?? 'app';
    const quality = streamMode === 'off' ? undefined : wda.frameQuality ?? frameQualityFromEnv(env);

    // Before anything reaches the phone: the WDA on this port must be this phone's.
    await (wda.verify ?? ((target, url) => verifyWdaTarget(target, url)))(udid, wdaUrl);

    const fetchImpl = wda.fetchImpl ?? fetch;
    const client = new WdaClient({ wdaUrl, mjpegUrl, fetchImpl, ...(wda.timeoutMs !== undefined ? { timeoutMs: wda.timeoutMs } : {}) });
    const stream = streamMode === 'off' ? undefined : new WdaStreamTuning(client, { quality });
    // Only 'app' hands the stream settings to the app sessions; with 'now' they are set below and stay until close().
    const hands = new WdaHands(client, udid, streamMode === 'app' ? stream : undefined);
    const dvtSettings = typeof wda.dvt === 'object' && !('lossless' in wda.dvt) ? wda.dvt : {};
    const eyes = withLastFrame(eyesKind === 'dvt'
        ? new DvtEyes({ udid, ...dvtSettings })
        : new WdaEyes({
            udid,
            sources: { getStreamFrame: (_udid, timeoutMs) => client.streamFrame(timeoutMs), getScreenshot: () => client.screenshot() },
            dvt: wda.dvt,
            live: fetchImpl === fetch,
        }), udid, options.lastFrames);
    const release = async (): Promise<void> => {
        // Still set when an app session was never closed, or with stream 'now'.
        if (stream?.pending) await stream.restore();
        await eyes.close();
    };
    try {
        const screen = await client.screenInfo();
        if (stream && streamMode === 'now') await client.withSession((sessionId) => stream.apply(sessionId));
        return buildPhone({ device, backend: 'wda', eyesKind, screen, eyes, hands, options, release });
    } catch (error) {
        await release().catch(() => undefined);
        throw error;
    }
}

// ---- CoreDevice ----

interface SharedCoreDevice {
    link: HidLinkHandle;
    hands: CoreDeviceHands;
    eyes: Eyes;
    leases: number;
}

/** One HID helper per phone and process: it serves touches and screenshots one command at a time. */
const sharedCoreDevice = new Map<string, SharedCoreDevice>();

/** Tests: how many open Phones hold the shared CoreDevice helper of `udid` (0 when there is none). */
export function coreDevicePhoneLeases(udid: string): number {
    return sharedCoreDevice.get(udid)?.leases ?? 0;
}

export async function openCoreDevicePhone(device: RegisteredDevice, options: OpenPhoneOptions = {}): Promise<PhoneWith<CoreDeviceHands>> {
    const { udid } = device;
    let shared = sharedCoreDevice.get(udid);
    if (!shared) {
        const settings = options.coreDevice ?? {};
        const link = settings.link?.() ?? new RestartingHidLink({ udid });
        const hands = new CoreDeviceHands({
            udid, link,
            ...(settings.devicectl ? { devicectl: settings.devicectl } : {}),
            ...(settings.sampling ? { sampling: settings.sampling } : {}),
            ...(settings.sleep ? { sleep: settings.sleep } : {}),
        });
        const screenshot = (): Promise<Buffer> => link.screenshot().catch((error: unknown) => { throw asRemoteError(error); });
        shared = { link, hands, eyes: withLastFrame(new HelperEyes({ screenshot }), udid, options.lastFrames), leases: 0 };
        sharedCoreDevice.set(udid, shared);
    }
    const entry = shared;
    entry.leases += 1;
    const release = async (): Promise<void> => {
        entry.leases -= 1;
        if (entry.leases > 0) return;
        entry.link.close();
        if (sharedCoreDevice.get(udid) === entry) sharedCoreDevice.delete(udid);
    };
    try {
        // Asked from the helper once per helper: the hands keep the answer.
        const screen = await entry.hands.screenInfo();
        return buildPhone({ device, backend: 'coredevice', eyesKind: 'helper', screen, eyes: entry.eyes, hands: entry.hands, options, release });
    } catch (error) {
        await release();
        throw error;
    }
}

// ---- BLE ----

export async function openBlePhone(device: RegisteredDevice, options: OpenPhoneOptions = {}): Promise<PhoneWith<BleHands>> {
    const { udid } = device;
    const { eyes: givenEyes, screen: givenScreen, ...handsOptions } = options.ble ?? {};
    // The brain's frames (DVT). The hands build their own pointer frames (CoreDevice capture) and their
    // lock screen helper (coredevice/lock-screen-helper.ts).
    const eyes = givenEyes ?? withLastFrame(new DvtEyes({ udid, service: 'dvt' }), udid, options.lastFrames);
    let hands: BleHands | undefined;
    const release = async (): Promise<void> => {
        await hands?.close();
        await eyes.close();
    };
    try {
        const screen = givenScreen ?? await screenFromFrame(eyes);
        hands = new BleHands({
            udid,
            serialPort: device.bleSerialPort,
            calibration: device.bleCalibration,
            pointer: device.blePointer,
            ...handsOptions,
            screen,
        });
        return buildPhone({ device, backend: 'ble', eyesKind: 'dvt', screen, eyes, hands, options, release });
    } catch (error) {
        await release().catch(() => undefined);
        throw error;
    }
}

/** A BLE phone reports no screen size: it is read off the pixel size of one frame. */
async function screenFromFrame(eyes: Eyes): Promise<ScreenInfo> {
    const { width, height } = await sharp(await eyes.frame()).metadata();
    if (!width || !height) throw new RemoteDeviceError('Could not read the screen size from a DVT frame');
    return screenInfoFromPixels(width, height);
}

// ---- the Phone ----

/** The passcode `phone.unlock()` enters: the option, else the entry's `passcode`, else env IOS_PASSCODE. */
export function passcodeFor(device: Pick<RegisteredDevice, 'passcode'>, options: Pick<OpenPhoneOptions, 'passcode' | 'env'> = {}): string | undefined {
    return options.passcode ?? device.passcode ?? (options.env ?? process.env).IOS_PASSCODE;
}

function buildPhone<H extends Hands>(parts: {
    device: RegisteredDevice;
    backend: PhoneBackend;
    eyesKind: PhoneEyesKind;
    screen: ScreenInfo;
    eyes: Eyes;
    hands: H;
    options: OpenPhoneOptions;
    release: () => Promise<void>;
}): PhoneWith<H> {
    const { device, backend, eyesKind, screen, eyes, hands, options } = parts;
    const passcode = passcodeFor(device, options);
    // Only compared with the keys seen on screen (a warning when the profile is off), so only for a phone that names a profile.
    const keypad = device.coordinateProfile ? coordinatesForProfile(device.coordinateProfile).passcodeKeypad : undefined;
    let closing: Promise<void> | undefined;
    return {
        udid: device.udid,
        device,
        backend,
        eyesKind,
        screen,
        eyes,
        hands,
        typeText: (text, typing = {}) => typeText(eyes, hands, text, { ...typing, screen }),
        unlock: () => unlock(eyes, hands, { ...(passcode ? { passcode } : {}), ...(keypad ? { keypad } : {}), screen }),
        lock: () => lock(hands),
        close: () => closing ??= parts.release(),
    };
}

function asRemoteError(error: unknown): RemoteDeviceError {
    if (error instanceof RemoteDeviceError) return error;
    return new RemoteDeviceError(error instanceof Error ? error.message : String(error), { cause: error });
}
