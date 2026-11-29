import type { Browser } from 'webdriverio';

import type { PhoneTouch } from './wda-remote.js';

/**
 * `touch`, with every tap and swipe also counting as Appium activity.
 *
 * Taps and swipes go straight to WDA now, and driver.pause() is a local
 * sleep, so a scroll loop could send Appium nothing for minutes: it would hit
 * newCommandTimeout and delete the session, which (shouldTerminateApp) closes
 * the app mid-run. After each touch this sends GET /timeouts, which Appium
 * answers itself without calling WDA, so the session lives exactly as long as
 * it did when touches went through Appium, and still expires once they stop.
 * Fire-and-forget: it never delays or fails a touch.
 */
export function touchKeepingAppiumAlive(touch: PhoneTouch, driver: Pick<Browser, 'getTimeouts'>): PhoneTouch {
    return {
        udid: touch.udid,
        async perform(actions) {
            await touch.perform(actions);
            driver.getTimeouts().catch(() => undefined);
        },
    };
}
