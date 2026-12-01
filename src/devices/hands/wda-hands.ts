// Hands of a WDA phone: gestures on WDA's patched coordinate routes, buttons
// and lock state on its /wda routes, apps through WDA session routes.
// Gesture planning is not here (gestures.ts, humanize.ts): these hands only
// deliver PointerAction lists.

import type { PointerAction } from '../humanize.js';
import {
    RemoteDeviceError,
    type AppSessionOptions,
    type AppState,
    type Hands,
    type PhoneButton,
    type ScreenOcclusion,
} from '../phone.js';
import type { WdaStreamTuning } from '../wda/stream-settings.js';
import type { WdaClient } from '../wda/wda-client.js';
import { openWdaAppSession, type WdaAppSession } from '../wda-app-session.js';

// IOHID consumer page / Power usage: the side (lock) button.
const HID_CONSUMER_PAGE = 0x0c;
const HID_POWER_USAGE = 0x30;
const SIDE_BUTTON_PRESS_S = 0.15;

interface WdaPayload<T> {
    value: T;
}

interface W3cActionItem {
    type: 'pointerMove' | 'pointerDown' | 'pointerUp' | 'pause';
    duration?: number;
    x?: number;
    y?: number;
    origin?: 'viewport';
    button?: number;
    pressure?: number;
}

interface W3cPointerSource {
    type: 'pointer';
    id: string;
    parameters: { pointerType: 'touch' };
    actions: W3cActionItem[];
}

function pointerSource(actions: W3cActionItem[]): W3cPointerSource[] {
    return [{
        type: 'pointer',
        id: 'finger1',
        parameters: { pointerType: 'touch' },
        actions,
    }];
}

function withViewportOrigin(item: PointerAction): W3cActionItem {
    return item.type === 'pointerMove' ? { ...item, origin: 'viewport' } : item;
}

export class WdaHands implements Hands {
    readonly can = { buttons: true, lockState: true, unlock: true };
    readonly limits = {};
    private noTapSequences = false;

    /**
     * `stream`: the MJPEG stream settings of a brain run (wda/stream-settings.ts). When given, every app
     * session these hands open sets them, and puts the old values back when it closes. openPhone gives one;
     * the old controls give none (the agent session still sets them itself).
     */
    constructor(readonly client: WdaClient, readonly udid: string, private readonly stream?: WdaStreamTuning) {}

    /**
     * Plays one finger's pointer actions on WDA's patched coordinate route
     * (Patches/appium-webdriveragent-8.9.1-absolute-touch.patch), exactly as
     * given: no validation, clamping or randomization here. Coordinate
     * actions skip XCTest's application-element lookup, which can hang on
     * TikTok's continuously updating feed.
     */
    async perform(actions: readonly PointerAction[]): Promise<void> {
        await this.client.postJson('/wda/absolute-actions', { actions: pointerSource(actions.map(withViewportOrigin)) });
    }

    /**
     * Several taps in one request on the patched route
     * (Patches/appium-webdriveragent-8.9.1-tap-sequence.patch). False when
     * this WDA build doesn't have it: never send a multi-tap to
     * /wda/absolute-actions, which plays it as one swipe (swipe-typing).
     */
    async performTapSequence(actions: readonly PointerAction[]): Promise<boolean> {
        if (this.noTapSequences) return false;
        const response = await this.client.fetch(`${this.client.wdaUrl}/wda/absolute-tap-sequence`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ actions: pointerSource(actions.map(withViewportOrigin)) }),
        });
        if (response.status === 404) {
            this.noTapSequences = true;
            console.log('[typing] this WebDriverAgent has no tap-sequence route (run npm run wda:prepare); typing one key per request');
            return false;
        }
        if (!response.ok) throw new Error(`Tap sequence failed: ${await response.text()}`);
        return true;
    }

    /** Nothing of these hands is drawn on the screen. */
    occlusion(): ScreenOcclusion[] {
        return [];
    }

    /**
     * One button press. 'home' is a plain Home press (/wda/pressButton): it
     * lights a dark screen and stays on the lock screen. To go to the Home
     * Screen and wait for it, use goHome(). 'lock' is a side-button press
     * (see pressSideButton), checked: the first IOHID event on a freshly
     * opened session is sometimes dropped, so it is pressed a second time in
     * the same session when the phone did not lock. (A late-landing first
     * press just leaves the second one waking the still locked screen.)
     */
    async button(name: PhoneButton): Promise<void> {
        if (name === 'lock') {
            // The side-button press needs a session: the running one (an app
            // session, say) is reused, else a short-lived one is opened.
            await this.client.withSession(async (sessionId) => {
                for (let press = 0; press < 2; press += 1) {
                    await this.pressSideButton(sessionId);
                    for (let check = 0; check < 6; check += 1) {
                        await new Promise((resolve) => setTimeout(resolve, 200));
                        if (await this.isLocked()) return;
                    }
                }
            });
            return;
        }
        await this.client.postJson('/wda/pressButton', { name: name === 'home' ? 'home' : name === 'volumeUp' ? 'volumeup' : 'volumedown' });
    }

    /** Goes to the Home Screen (POST /wda/homescreen). A Home button press (`button('home')`) does nothing inside an app on this backend. */
    async goHome(): Promise<void> {
        await this.client.request('/wda/homescreen', { method: 'POST' });
    }

    /**
     * One side-button press in `sessionId`. WDA's /wda/lock calls XCTest's
     * pressLockButton, which iOS ignores (it times out waiting for the lock).
     * A synthesized side-button press works, as long as it is held long
     * enough: 0.05s is ignored, 0.15s locks.
     */
    async pressSideButton(sessionId: string): Promise<void> {
        await this.client.postJson(`/session/${sessionId}/wda/performIoHidEvent`, {
            page: HID_CONSUMER_PAGE, usage: HID_POWER_USAGE, duration: SIDE_BUTTON_PRESS_S,
        });
    }

    async isLocked(): Promise<boolean> {
        const response = await this.client.request('/wda/locked');
        const payload = await response.json() as WdaPayload<boolean>;
        return payload.value;
    }

    // ---- apps (WDA session routes) ----

    /** Opens a WDA session on `bundleId` (see wda-app-session.ts). */
    async openApp(bundleId: string, options: AppSessionOptions): Promise<WdaAppSession> {
        const session = await openWdaAppSession(this, bundleId, options);
        const stream = this.stream;
        if (!stream) return session;
        session.beforeClose = () => stream.restore(session.sessionId);
        try {
            await stream.apply(session.sessionId);
        } catch (error) {
            await session.close().catch(() => undefined);
            throw error;
        }
        return session;
    }

    /**
     * Launches an app (POST /session/:id/wda/apps/launch). XCTest relaunches
     * it from cold when it is already running. Pass `sessionId` to use a
     * session you hold; otherwise the running or a short-lived one.
     */
    async launchApp(bundleId: string, sessionId?: string): Promise<void> {
        await this.appCommand('launch', bundleId, sessionId);
    }

    /** Brings an app to the front, launching it if it isn't running (POST /session/:id/wda/apps/activate). */
    async activateApp(bundleId: string, sessionId?: string): Promise<void> {
        await this.appCommand('activate', bundleId, sessionId);
    }

    /** Closes an app (POST /session/:id/wda/apps/terminate). False when it wasn't running. */
    async terminateApp(bundleId: string, sessionId?: string): Promise<boolean> {
        return await this.appCommand('terminate', bundleId, sessionId) === true;
    }

    /** XCUIApplicationState of an app (POST /session/:id/wda/apps/state). */
    async appState(bundleId: string, sessionId?: string): Promise<AppState> {
        const value = await this.appCommand('state', bundleId, sessionId);
        if (typeof value !== 'number') throw new RemoteDeviceError(`WebDriverAgent returned an invalid app state: ${JSON.stringify(value)}`);
        return value as AppState;
    }

    /**
     * Opens a URL (a deep link, say) on the phone (POST /session/:id/url).
     * With `bundleId`, iOS opens it in that app.
     */
    async openUrl(url: string, options: { bundleId?: string; sessionId?: string } = {}): Promise<void> {
        const body = { url, ...(options.bundleId ? { bundleId: options.bundleId } : {}) };
        await this.client.inSession(options.sessionId, (sessionId) => this.client.postJson(`/session/${sessionId}/url`, body));
    }

    private async appCommand(command: 'launch' | 'activate' | 'terminate' | 'state', bundleId: string, sessionId?: string): Promise<unknown> {
        if (!bundleId) throw new RemoteDeviceError('A bundle id is required');
        return this.client.inSession(sessionId, async (id) => {
            const payload = await (await this.client.postJson(`/session/${id}/wda/apps/${command}`, { bundleId })).json() as WdaPayload<unknown>;
            return payload.value;
        });
    }
}
