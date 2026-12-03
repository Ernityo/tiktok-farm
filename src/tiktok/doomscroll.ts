import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { ensurePreflight, recordSessionEnd } from '../agent/preflight.js';
import { resolveDeviceCoordinates } from '../devices/coordinates.js';
import { openPhone } from '../devices/open-phone.js';
import { imageExtension, type AppSession, type Phone } from '../devices/phone.js';
import { loadRegisteredDevices } from '../devices/registry.js';
import { coordinateProfile, registeredAccounts } from './runtime-settings.js';
import { appLaunchSettleMs, performSwipe, swipeCoordinates, switchTikTokAccount, tapCoordinate, touchOf, unlockPhone } from './actions.js';
import { resolveSwipeStyle, SwipeGenerator } from '../devices/swipe-profiles.js';
import { detectAd, type AdDetection } from './ad-detection.js';
import { detectEngagementControls, type EngagementControls } from './engagement-controls.js';
import {
    PROFILES,
    clampToDeadline,
    decideLike,
    decideLinger,
    decideSave,
    hasTimeRemaining,
    isPersonality,
    pickWatchDurationMs,
} from './doomscroll-profile.js';

function positiveInteger(name: string, fallback: number): number {
    const rawValue = process.env[name] ?? String(fallback);
    const value = Number.parseInt(rawValue, 10);
    if (!Number.isSafeInteger(value) || value <= 0) {
        throw new Error(`${name} must be a positive integer; received ${rawValue}`);
    }
    return value;
}

function boundedInteger(name: string, fallback: number, min: number, max: number): number {
    const value = positiveInteger(name, fallback);
    if (value < min || value > max) {
        throw new Error(`${name} must be between ${min} and ${max}; received ${value}`);
    }
    return value;
}

function booleanEnv(name: string, fallback: boolean): boolean {
    const raw = process.env[name];
    if (raw === undefined) return fallback;
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    throw new Error(`${name} must be 'true' or 'false'; received ${raw}`);
}

const udid = process.env.IOS_UDID;
if (!udid) {
    throw new Error('IOS_UDID is required. Copy .env.example to .env and set the connected device UDID.');
}

const personalityRaw = process.env.DOOMSCROLL_PERSONALITY ?? 'casual';
if (!isPersonality(personalityRaw)) {
    throw new Error(`DOOMSCROLL_PERSONALITY must be one of skimmer, casual, engaged; received ${personalityRaw}`);
}
const personality = personalityRaw;
const profile = PROFILES[personality];

const durationMinutes = boundedInteger('DOOMSCROLL_DURATION_MINUTES', 5, 1, 180);
const likeEnabled = booleanEnv('DOOMSCROLL_LIKE_ENABLED', true);
const saveEnabled = booleanEnv('DOOMSCROLL_SAVE_ENABLED', true);
const switchAccountName = process.env.TIKTOK_SWITCH_ACCOUNT?.trim() || undefined;
const registeredDevice = (await loadRegisteredDevices()).find((device) => device.udid === udid);
const coordinates = resolveDeviceCoordinates(coordinateProfile(registeredDevice), registeredDevice?.coordinates);
const tiktokCoordinates = coordinates.tiktok;
// Thumb-side swipe style (default right-thumb); undefined means the fixed swipe.
const swipeStyle = resolveSwipeStyle(undefined, coordinateProfile(registeredDevice));
const swipeGenerator = swipeStyle ? new SwipeGenerator(swipeStyle) : undefined;
const accountSwitchCoords = {
    profileTabX: tiktokCoordinates.profileTab.x,
    profileTabY: tiktokCoordinates.profileTab.y,
    switcherTriggerX: tiktokCoordinates.accountSwitcher.x,
    switcherTriggerY: tiktokCoordinates.accountSwitcher.y,
};
// switchTikTokAccount ends on the Profile tab (it re-checks there to verify
// the switch). The scroll loop below expects the Home feed, so only
// doomscroll needs to navigate back — tiktok-post.ts's Create button works
// from any bottom-nav tab.
const { x: homeTabX, y: homeTabY } = tiktokCoordinates.homeTab;

// Fail fast, before unlocking or launching TikTok, if the requested account
// isn't one this device is registered for.
const allowedAccounts = switchAccountName
    ? registeredAccounts(registeredDevice)
    : [];
if (switchAccountName && !allowedAccounts.includes(switchAccountName)) {
    throw new Error(`TikTok account "${switchAccountName}" is not listed in devices.json for device ${udid}`);
}
// The like/save buttons move up and down between videos (music credits, long
// captions), so they are located on screen per video. The profile values only
// tell the detector how far apart the heart and bookmark are.
const expectedRailGapPt = tiktokCoordinates.save.y - tiktokCoordinates.like.y;
const {
    x: swipeX, startY: swipeStartY, adStartY: adSwipeStartY, endY: swipeEndY, durationMs: swipeDurationMs,
} = tiktokCoordinates.swipe;
// The shorter ad swipe keeps the same finger speed as the normal one.
const adSwipeDurationMs = Math.round(swipeDurationMs * (adSwipeStartY - swipeEndY) / (swipeStartY - swipeEndY));
const tiktokBundleId = process.env.TIKTOK_BUNDLE_ID ?? 'com.zhiliaoapp.musically';


// Cooperative cancellation: a Stop request sends SIGTERM (see
// src/automations/runner.ts). Every wait below races against stopPromise so
// a stop interrupts immediately instead of waiting out the current sleep.
let stopRequested = false;
let resolveStop: () => void = () => {};
const stopPromise = new Promise<void>((resolve) => { resolveStop = resolve; });
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
        stopRequested = true;
        resolveStop();
    });
}

function cancellableDelay(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        void stopPromise.then(() => {
            clearTimeout(timer);
            resolve();
        });
    });
}

function interactionPauseMs(): number {
    return Math.round(200 + Math.random() * 400);
}

let app: AppSession | undefined;
// Closed at the end: a phone's device helper would otherwise keep this process alive.
let phone: Phone | undefined;
let videosViewed = 0;
let swipes = 0;
let likes = 0;
let saves = 0;
const runStartedAt = Date.now();

console.log(`Starting doomscroll: profile=${personality} swipeStyle=${swipeStyle ?? 'fixed'} requestedDurationMinutes=${durationMinutes} likeEnabled=${likeEnabled} saveEnabled=${saveEnabled}`);

// How the run ended, for the preflight cache: an error drops the cached pass.
let ended: 'ok' | 'error' = 'error';
try {
    if (!registeredDevice) throw new Error(`Device ${udid} is not registered in devices.json`);
    // Calibration and performance check before TikTok opens (src/agent/preflight.ts); throws with the reasons.
    await ensurePreflight(registeredDevice);
    // openPhone picks the hands and eyes from devices.json. On a WDA phone it also checks that the WDA
    // answering is this phone's. The stream settings stay as they are (as before this script used openPhone).
    const opened = phone = await openPhone(registeredDevice, { wda: { stream: 'off' } });
    console.log('Checking device lock state');
    await unlockPhone(opened);

    console.log(`Opening TikTok on ${udid}`);
    app = await opened.hands.openApp(tiktokBundleId, { launch: true });
    const touch = touchOf(opened);
    await delay(appLaunchSettleMs()); // let a launch ad settle

    if (switchAccountName) {
        console.log(`Switching to TikTok account "${switchAccountName}"`);
        await switchTikTokAccount({ udid, touch, scale: opened.screen.scale, screenshot: () => opened.eyes.frame() }, switchAccountName, accountSwitchCoords);
        // switchTikTokAccount leaves the app on the Profile tab; the loop
        // below expects the Home feed.
        await tapCoordinate(touch, homeTabX, homeTabY, 'Home tab');
        await delay(1500);
    }

    const { scale } = opened.screen;

    // Locates the like/save buttons on the video currently on screen.
    // Undefined means "not confident" — the caller skips the tap rather than
    // risk hitting Follow, a link, or the video itself.
    // Debug mode (DOOMSCROLL_DEBUG_DIR=<folder>): saves a screenshot before and
    // after every like/save/swipe so each tap can be reviewed afterwards.
    // Adds ~1 s of settle time per screenshot; off by default.
    const debugDir = process.env.DOOMSCROLL_DEBUG_DIR ? path.resolve(process.env.DOOMSCROLL_DEBUG_DIR) : undefined;
    let debugSequence = 0;
    const debugShot = async (label: string, screenshot?: Buffer, settleMs = 0): Promise<void> => {
        if (!debugDir) return;
        try {
            if (settleMs) await delay(settleMs);
            await mkdir(debugDir, { recursive: true });
            debugSequence += 1;
            const image = screenshot ?? await opened.eyes.frame();
            const file = path.join(debugDir, `${String(debugSequence).padStart(3, '0')}-video${videosViewed}-${label}.${imageExtension(image)}`);
            await writeFile(file, image);
            console.log(`[debug] screenshot ${file}`);
        } catch (error) {
            console.log(`[debug] screenshot failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    };

    const locateControls = async (): Promise<EngagementControls | undefined> => {
        try {
            const screenshot = await opened.eyes.frame();
            await debugShot('detect', screenshot);
            const detected = await detectEngagementControls(
                screenshot, scale, { expectedGapPt: expectedRailGapPt },
            );
            if (detected) {
                console.log(`Detected controls: like=(${detected.like.x}, ${detected.like.y}) save=(${detected.save.x}, ${detected.save.y}) confidence=${detected.confidence.toFixed(3)} alreadyLiked=${detected.liked} alreadySaved=${detected.saved}`);
            } else {
                console.log('Could not confidently detect like/save on this video; skipping engagement');
            }
            return detected;
        } catch (error) {
            console.log(`Control detection failed; skipping engagement: ${error instanceof Error ? error.message : String(error)}`);
            return undefined;
        }
    };

    const deadline = Date.now() + durationMinutes * 60_000;

    // Checks the post for an ad label ("Publicité", "Sponsored"...) shortly
    // after it appears, while it is being watched. Ads can later expand into a
    // full-screen form that hides the label, so this runs at the start.
    const checkForAd = async (): Promise<AdDetection> => {
        await cancellableDelay(1000);
        if (stopRequested) return { isAd: false };
        try {
            const result = await detectAd(await opened.eyes.frame());
            if (result.isAd) console.log(`Ad detected (label "${result.label}")`);
            return result;
        } catch (error) {
            console.log(`Ad check failed; treating as a normal post: ${error instanceof Error ? error.message : String(error)}`);
            return { isAd: false };
        }
    };

    while (!stopRequested && hasTimeRemaining(Date.now(), deadline)) {
        const adCheck = checkForAd();
        await cancellableDelay(clampToDeadline(Date.now(), deadline, pickWatchDurationMs(profile)));
        videosViewed += 1;
        if (stopRequested || !hasTimeRemaining(Date.now(), deadline)) break;

        const wantLike = likeEnabled && decideLike(profile);
        const wantSave = saveEnabled && decideSave(profile);
        const controls = wantLike || wantSave ? await locateControls() : undefined;
        if (stopRequested || !hasTimeRemaining(Date.now(), deadline)) break;

        // The heart and bookmark are toggles: tapping an already-liked/saved
        // video would undo it, so those taps are skipped.
        if (wantLike && controls && !controls.liked) {
            await cancellableDelay(clampToDeadline(Date.now(), deadline, interactionPauseMs()));
            if (stopRequested || !hasTimeRemaining(Date.now(), deadline)) break;
            await tapCoordinate(touch, controls.like.x, controls.like.y, 'Like');
            likes += 1;
            await debugShot('after-like', undefined, 800);
        }
        if (stopRequested || !hasTimeRemaining(Date.now(), deadline)) break;

        if (wantSave && controls && !controls.saved) {
            await cancellableDelay(clampToDeadline(Date.now(), deadline, interactionPauseMs()));
            if (stopRequested || !hasTimeRemaining(Date.now(), deadline)) break;
            await tapCoordinate(touch, controls.save.x, controls.save.y, 'Save');
            saves += 1;
            await debugShot('after-save', undefined, 800);
        }
        if (stopRequested || !hasTimeRemaining(Date.now(), deadline)) break;

        const { linger, extraMs } = decideLinger(profile);
        if (linger) {
            await cancellableDelay(clampToDeadline(Date.now(), deadline, extraMs));
        }
        if (stopRequested || !hasTimeRemaining(Date.now(), deadline)) break;

        await cancellableDelay(clampToDeadline(Date.now(), deadline, interactionPauseMs()));
        if (stopRequested || !hasTimeRemaining(Date.now(), deadline)) break;

        // Ads put forms and CTA buttons where the normal swipe starts, so the
        // swipe starts higher on ads to stay on the video.
        const { isAd } = await adCheck;
        const startY = isAd ? adSwipeStartY : swipeStartY;
        const durationMs = isAd ? adSwipeDurationMs : swipeDurationMs;
        await debugShot(isAd ? 'before-swipe-ad' : 'before-swipe');
        const swipe = !isAd && swipeGenerator
            ? await performSwipe(touch, swipeGenerator.next())
            : await swipeCoordinates(
                touch,
                { x: swipeX, y: startY },
                { x: swipeX, y: swipeEndY },
                durationMs,
                // On ads, never let the start drift further down toward the CTA.
                isAd ? { startRadius: { x: 18, y: 6 } } : {},
            );
        swipes += 1;
        console.log(`Swiped (${swipe.start.x}, ${swipe.start.y}) -> (${swipe.end.x}, ${swipe.end.y}) in ${swipe.durationMs} ms${isAd ? ' [ad]' : ''}`);
        await debugShot('after-swipe', undefined, 1000);
    }

    const elapsedMs = Date.now() - runStartedAt;
    const reason = stopRequested ? 'stopped' : 'completed';
    console.log(`Finished doomscroll: videosViewed=${videosViewed} swipes=${swipes} likes=${likes} saves=${saves} elapsedMs=${elapsedMs} reason=${reason}`);
    ended = 'ok';
} finally {
    if (app) await app.close();
    await phone?.close();
    await recordSessionEnd(udid, ended).catch(() => undefined);
}
