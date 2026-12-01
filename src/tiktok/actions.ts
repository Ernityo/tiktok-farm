import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { humanSwipe, humanTap, type HumanSwipe, type Point, type PointerAction, type SwipeOptions, type TapOptions } from '../devices/humanize.js';
import type { Phone, PhoneTouch } from '../devices/phone.js';
import { imageExtension } from '../devices/screen-capture.js';
import { findHandleMatch, pointFromWord, recognizeWords, type OcrWord } from './ocr.js';

// TikTok can open on a full-screen launch ad ("Passer la pub") that turns
// into a normal in-feed ad after 2–3 s. Doing nothing for a few seconds after
// launch lets it settle before the first screenshot, tap or swipe.
export function appLaunchSettleMs(random: () => number = Math.random): number {
    return Math.round(5000 + random() * 2000);
}

// Taps and swipes go to the phone through a PhoneTouch: the phone's
// hands.perform (see touchOf).

/** The touch screen of a phone's hands, for tapCoordinate and the swipes here. */
export function touchOf(phone: { udid: string; hands: { perform(actions: readonly PointerAction[]): Promise<void> } }): PhoneTouch {
    return { udid: phone.udid, perform: (actions) => phone.hands.perform(actions) };
}

/** Unlocks the phone when its hands can. When they cannot, it only says the phone must already be unlocked. */
export async function unlockPhone(phone: Pick<Phone, 'udid' | 'hands' | 'unlock'>, log: (line: string) => void = console.log): Promise<void> {
    if (!phone.hands.can.unlock) {
        log(`${phone.udid} cannot be unlocked from here; it must already be unlocked (by hand)`);
        return;
    }
    await phone.unlock();
}

// Every automated tap lands a few points off-target with a variable press
// length (see humanize.ts). `radius` caps the offset — keep it under half the
// size of the button being tapped.
export async function tapCoordinate(
    touch: PhoneTouch, x: number, y: number, label: string, options: TapOptions = {},
): Promise<{ x: number; y: number }> {
    const { point, actions } = humanTap({ x, y }, options);
    await touch.perform(actions);
    console.log(`Tapped ${label} at (${point.x}, ${point.y}) [target (${x}, ${y})]`);
    return { x: point.x, y: point.y };
}

// Swipe with randomized start/end, duration, curved path and speed profile.
// Returns what was actually performed, for logging.
export async function swipeCoordinates(
    touch: PhoneTouch, from: Point, to: Point, durationMs: number, options: SwipeOptions = {},
): Promise<HumanSwipe> {
    return performSwipe(touch, humanSwipe(from, to, durationMs, options));
}

/** Performs an already-planned swipe (see profileSwipe for the recorded styles). */
export async function performSwipe(touch: PhoneTouch, swipe: HumanSwipe): Promise<HumanSwipe> {
    await touch.perform(swipe.actions);
    return swipe;
}

export interface AccountSwitchCoords {
    profileTabX: number;
    profileTabY: number;
    switcherTriggerX: number;
    switcherTriggerY: number;
}

/** What switchTikTokAccount needs from a phone: taps, frames and the points → pixels scale. */
export interface AccountSwitchScreen {
    udid: string;
    touch: PhoneTouch;
    scale: number;
    screenshot(): Promise<Buffer>;
}

function switcherIsOpen(words: OcrWord[]): boolean {
    return words.some((word) => word.text.trim().toLowerCase() === 'switch');
}

// Switches the open TikTok session to `targetHandle`. The switcher trigger
// tap is retried: a fresh app launch can show a transient tooltip over the
// profile header that swallows taps in that area (seen live, with
// different tooltip text each time — a dynamic OCR-located trigger tap was
// tried first and was NOT reliable enough to keep; this fixed,
// live-tap-calibrated coordinate plus retries is what held up under
// repeated real-device runs).
export async function switchTikTokAccount(
    screen: AccountSwitchScreen,
    targetHandle: string,
    coords: AccountSwitchCoords,
): Promise<void> {
    const { touch, udid, scale } = screen;
    await tapCoordinate(touch, coords.profileTabX, coords.profileTabY, 'Profile tab');
    // Longer than the other settle pauses here: a fresh app launch can pop
    // up a transient tooltip/announcement bubble over the profile header
    // (seen live — different text each time, e.g. "What's good?", a
    // "Whisper" feature prompt), and it needs time to appear and, in some
    // cases, auto-dismiss before it stops intercepting taps in that area.
    await delay(2000);

    const profileWords = await recognizeWords(await screen.screenshot());

    if (findHandleMatch(profileWords, targetHandle)) {
        console.log(`Already on TikTok account ${targetHandle}`);
        return;
    }

    const MAX_SWITCHER_OPEN_ATTEMPTS = 4;
    let switcherWords: OcrWord[] = [];
    let opened = false;
    for (let attempt = 1; attempt <= MAX_SWITCHER_OPEN_ATTEMPTS && !opened; attempt += 1) {
        await tapCoordinate(touch, coords.switcherTriggerX, coords.switcherTriggerY, `Account switcher (attempt ${attempt})`);
        await delay(1500);
        switcherWords = await recognizeWords(await screen.screenshot());
        opened = switcherIsOpen(switcherWords);
    }
    if (!opened) {
        const seen = switcherWords.map((word) => word.text).join(', ') || '(nothing recognized)';
        throw new Error(`Could not open the TikTok account switcher after ${MAX_SWITCHER_OPEN_ATTEMPTS} attempts. OCR saw: ${seen}`);
    }

    const targetMatch = findHandleMatch(switcherWords, targetHandle);
    if (!targetMatch) {
        const seen = switcherWords.map((word) => word.text).join(', ') || '(nothing recognized)';
        throw new Error(`Could not find TikTok account "${targetHandle}" in the account switcher. OCR saw: ${seen}`);
    }
    const targetPoint = pointFromWord(targetMatch, scale);
    await tapCoordinate(touch, targetPoint.x, targetPoint.y, `Account row for ${targetHandle}`);
    // TikTok fully reloads app state after switching accounts.
    await delay(4000);

    await tapCoordinate(touch, coords.profileTabX, coords.profileTabY, 'Profile tab (verify)');
    await delay(1000);

    const verifyWords = await recognizeWords(await screen.screenshot());
    if (!findHandleMatch(verifyWords, targetHandle)) {
        const screenshot = await screen.screenshot();
        const screenshotPath = path.resolve('.wda', `account-switch-failed-${udid}.${imageExtension(screenshot)}`);
        await mkdir(path.dirname(screenshotPath), { recursive: true });
        await writeFile(screenshotPath, screenshot);
        throw new Error(`Switched but could not confirm TikTok account "${targetHandle}" is active afterward. Screenshot saved to ${screenshotPath}`);
    }
    console.log(`Confirmed active TikTok account: ${targetHandle}`);
}
