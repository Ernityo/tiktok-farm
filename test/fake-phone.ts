// A fake Phone (src/devices/phone.ts) for tests of brain code: no backend, no
// phone. It records what was asked of it. Pass only what a test needs; the
// rest has plain defaults (unlocked, WDA-like, 414 x 896 points at 2x).

import type { PointerAction } from '../src/devices/humanize.js';
import { AppState, type AppSession, type Eyes, type Hands, type Phone, type PhoneBackend, type PhoneEyesKind, type ScreenInfo } from '../src/devices/phone.js';
import type { RegisteredDevice } from '../src/devices/registry.js';
import type { TypingReport } from '../src/devices/skills/typing.js';

export interface FakePhoneOptions {
    udid?: string;
    device?: RegisteredDevice;
    backend?: PhoneBackend;
    eyesKind?: PhoneEyesKind;
    screen?: ScreenInfo;
    /** What eyes.frame() returns (default: a 1-byte buffer). */
    frame?: () => Promise<Buffer> | Buffer;
    /** What eyes.lossless() returns (default: the same as frame). */
    lossless?: () => Promise<Buffer> | Buffer;
    /** Starts locked; unlock() and lock() flip it. */
    locked?: boolean;
    can?: Partial<Hands['can']>;
    limits?: Hands['limits'];
    /** Replaces single hands methods. */
    hands?: Partial<Hands>;
    typeText?: Phone['typeText'];
    unlock?: Phone['unlock'];
    lock?: Phone['lock'];
}

export interface FakePhone extends Phone {
    /** Every call, in order: 'frame', 'lossless', 'perform', 'unlock', 'openApp com.x', 'button home', ... */
    readonly calls: string[];
    /** The pointer actions of every hands.perform. */
    readonly performed: PointerAction[][];
    /** The texts typed through phone.typeText. */
    readonly typed: Array<{ text: string; field?: { x: number; y: number } }>;
    readonly state: { locked: boolean; closed: number; openApps: string[] };
}

export function fakePhone(options: FakePhoneOptions = {}): FakePhone {
    const udid = options.udid ?? options.device?.udid ?? 'fake-udid';
    const device: RegisteredDevice = options.device ?? { name: 'Fake', udid, pluginData: {} };
    const screen = options.screen ?? { screenSize: { width: 414, height: 896 }, scale: 2 };
    const calls: string[] = [];
    const performed: PointerAction[][] = [];
    const typed: FakePhone['typed'] = [];
    const state = { locked: options.locked ?? false, closed: 0, openApps: [] as string[] };
    const image = Buffer.from('x');
    const eyes: Eyes = {
        frame: async () => { calls.push('frame'); return options.frame ? options.frame() : image; },
        lossless: async () => { calls.push('lossless'); return (options.lossless ?? options.frame)?.() ?? image; },
        close: async () => { calls.push('eyes.close'); },
    };
    const session = (bundleId: string): AppSession => ({
        udid, bundleId,
        isAlive: async () => state.openApps.includes(bundleId),
        activate: async () => { calls.push(`activate ${bundleId}`); },
        close: async () => {
            calls.push(`app.close ${bundleId}`);
            state.openApps = state.openApps.filter((open) => open !== bundleId);
        },
    });
    const hands: Hands = {
        can: { buttons: true, lockState: true, unlock: true, ...options.can },
        limits: options.limits ?? {},
        perform: async (actions) => { calls.push('perform'); performed.push([...actions]); },
        occlusion: () => [],
        button: async (name) => { calls.push(`button ${name}`); },
        goHome: async () => { calls.push('goHome'); },
        isLocked: async () => { calls.push('isLocked'); return state.locked; },
        openApp: async (bundleId, { launch }) => {
            calls.push(`openApp ${bundleId}${launch ? ' launch' : ''}`);
            state.openApps.push(bundleId);
            return session(bundleId);
        },
        activateApp: async (bundleId) => { calls.push(`activateApp ${bundleId}`); },
        terminateApp: async (bundleId) => { calls.push(`terminateApp ${bundleId}`); return true; },
        appState: async () => AppState.runningForeground,
        openUrl: async (url) => { calls.push(`openUrl ${url}`); },
        ...options.hands,
    };
    const typeText: Phone['typeText'] = options.typeText ?? (async (text, typing = {}) => {
        calls.push('typeText');
        typed.push({ text, ...(typing.field ? { field: typing.field } : {}) });
        const report: TypingReport = { text, keystrokes: text.length, typos: 0, durationMs: 1, wpm: 40 };
        return report;
    });
    return {
        udid, device, screen, eyes, hands, calls, performed, typed, state,
        backend: options.backend ?? 'wda',
        eyesKind: options.eyesKind ?? 'wda',
        typeText,
        unlock: options.unlock ?? (async () => {
            calls.push('unlock');
            if (!hands.can.unlock) throw new Error('These hands cannot unlock the phone');
            const wasLocked = state.locked;
            state.locked = false;
            return { wasLocked, steps: wasLocked ? ['home'] : [], looks: wasLocked ? 1 : 0 };
        }),
        lock: options.lock ?? (async () => { calls.push('lock'); state.locked = true; }),
        close: async () => { calls.push('close'); state.closed += 1; },
    };
}
