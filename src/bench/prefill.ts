// Prefilled labels for a new bench screen: what the farm's own detectors say
// about the image today. A person then checks them in the dashboard
// (Screens page) and confirms or fixes them. Whatever a detector can't say
// is left out rather than guessed.
//
// The detectors only give centres. The box around each centre has a fixed
// starting size (SEED_BOX_SIZES), to be adjusted on the review page; the
// offline tests compare box centres, so the size matters less.

import sharp from 'sharp';

import { findPlaceholder, findSendButton, readSheetWords } from '../agent/comment-flow.js';
import { findFollowButton as findFollowPill } from '../agent/follow-text.js';
import { AGENT_ADAPTERS } from '../agent/adapters.js';
import { captionText, frameAutoSkip, SHOP_POST } from '../agent/plan.js';
import type { AppContext } from '../agent/session.js';
import { readWholeScreen } from '../agent/verification.js';
import { coordinatesForProfile } from '../devices/coordinates.js';
import { keyboardReferences, readKeyboardScreenshot } from '../devices/skills/screen-keyboard.js';
import { FACEBOOK_COMMENT_SHEET } from '../facebook/comment.js';
import { detectReelsControls, detectTranslatedCaption } from '../facebook/reels-controls.js';
import { readReelProgress } from '../facebook/reels-progress.js';
import { INSTAGRAM_COMMENT_SHEET } from '../instagram/comment.js';
import { readReelScreenshot } from '../instagram/reels-screen.js';
import { readOwnProfile } from '../tiktok/account.js';
import { TIKTOK_COMMENT_SHEET } from '../tiktok/comment.js';
import { adFromWords, detectAd, readCaptionWords } from '../tiktok/ad-detection.js';
import { findCreatorName, readProfileScreenshot } from '../tiktok/creator-profile.js';
import { detectEngagementControls } from '../tiktok/engagement-controls.js';
import { detectFollowPlus } from '../tiktok/follow-button.js';
import { readTikTokProgress } from '../tiktok/video-progress.js';
import { boxAround, boxFromPixels, BENCH_DEVICES, type BenchApp, type BenchControl, type BenchDevice, type BenchExpect } from './screens.js';

/** Starting box sizes (points) around a detected centre. */
export const SEED_BOX_SIZES = {
    tiktokRail: [40, 40],
    tiktokFollowPlus: [24, 24],
    tiktokCreatorName: [60, 22],
    tiktokSwitcher: [20, 20],
    tiktokProfileFollow: [100, 36],
    tiktokProfileVideo: [130, 170],
    instagramRail: [36, 36],
    facebookRail: [40, 40],
    followPill: [70, 28],
    sendButton: [40, 32],
} as const satisfies Record<string, readonly [number, number]>;

/**
 * What kind of image it is, which picks the detectors to run:
 * a feed video (or what took its place in the feed), TikTok's ads-choice
 * prompt, our own TikTok profile, a creator's TikTok profile, or a comment
 * sheet (with or without the keyboard).
 */
export type ScreenKind = 'video' | 'consent' | 'own-profile' | 'creator-profile' | 'comment-sheet' | 'keyboard';

/** Which detectors to run on a screen, from its name (bench:seed and the offline bench both go by it). */
export function screenKind(screen: string): ScreenKind {
    switch (screen) {
        case 'ads-choice': return 'consent';
        case 'own-profile': return 'own-profile';
        case 'creator-profile': return 'creator-profile';
        case 'comment-sheet': return 'comment-sheet';
        case 'keyboard': return 'keyboard';
        default: return 'video';
    }
}

export interface PrefillInput {
    app: BenchApp;
    kind: ScreenKind;
    image: Buffer;
    device?: BenchDevice;
    /** A screen name already known (from a fixture's file name); detectors fill it in otherwise. */
    screen?: string;
}

export interface Prefill {
    screen: string;
    controls: Record<string, BenchControl>;
    expect: BenchExpect;
}

const size = (key: keyof typeof SEED_BOX_SIZES) => SEED_BOX_SIZES[key];

/** The session's skip reasons (`autoSkip`) as bench decisions. */
const DECISION_FOR_SKIP: Record<string, BenchExpect['decision']> = {
    ad: 'skip-ad', shop: 'skip-shop', card: 'skip-card', foreign: 'skip-foreign',
};

/** The control a one-off screen's chosen option is labelled with (same names as bench:promote). */
const CHOICE_CONTROLS: Record<string, string> = { 'tiktok-ads-choice': 'genericAds' };

/**
 * The adapters' `inspect` only reads the screenshot and `context.scale`
 * (src/{instagram,facebook}/agent-adapter.ts), so it runs offline on a
 * context with nothing else in it.
 */
const offlineContext = (scale: number) => ({ scale }) as unknown as AppContext;

/** Runs the detectors that apply to this kind of screen and turns their answers into labels. */
export async function prefillLabels(input: PrefillInput): Promise<Prefill> {
    const device = input.device ?? 'iphone-xr';
    const { width = 0 } = await sharp(input.image).metadata();
    const scale = width / BENCH_DEVICES[device].width;
    const controls: Record<string, BenchControl> = {};
    const expect: BenchExpect = {};
    const box = (center: { x: number; y: number }, key: keyof typeof SEED_BOX_SIZES) => {
        const [w, h] = size(key);
        return boxAround(center, w, h, device);
    };
    let screen = input.screen;

    if (input.kind === 'comment-sheet' || input.kind === 'keyboard') {
        const spec = input.app === 'facebook' ? FACEBOOK_COMMENT_SHEET : input.app === 'tiktok' ? TIKTOK_COMMENT_SHEET : INSTAGRAM_COMMENT_SHEET;
        const [words, keyboard, pixels] = await Promise.all([
            readSheetWords(input.image),
            readKeyboardScreenshot(input.image, await keyboardReferences(), scale),
            sharp(input.image).removeAlpha().raw().toBuffer({ resolveWithObject: true }),
        ]);
        const placeholder = findPlaceholder(words, spec.placeholder, scale);
        if (placeholder) controls.textBox = { box: boxAround({ x: placeholder.x + placeholder.width / 2, y: placeholder.y + placeholder.height / 2 }, placeholder.width, placeholder.height, device) };
        const send = findSendButton(pixels.data, pixels.info.width, pixels.info.height, pixels.info.channels, scale, spec.sendColour);
        // findSendButton answers in pixels.
        if (send) controls.send = { box: box({ x: send.x / scale, y: send.y / scale }, 'sendButton') };
        expect.keyboard = keyboard.state === 'matched' ? `${keyboard.match.reference.name}/${keyboard.match.layer.name}` : keyboard.state;
        return { screen: screen ?? input.kind, controls, expect };
    }

    if (input.kind === 'consent') {
        // The app's one-off prompts, matched like the session does (passAppScreens in src/agent/session.ts).
        const words = (await readWholeScreen(input.image)).words;
        for (const prompt of AGENT_ADAPTERS[input.app].screens ?? []) {
            const target = prompt.detect(words, scale);
            if (!target) continue;
            controls[CHOICE_CONTROLS[prompt.name] ?? 'choice'] = {
                box: target.box ? boxFromPixels(target.box, scale, device) : boxAround(target, 40, 24, device),
            };
            expect.decision = 'tap-past';
            screen ??= prompt.name === 'tiktok-ads-choice' ? 'ads-choice' : prompt.name.replace(/^(tiktok|instagram|facebook)-/, '');
            break;
        }
        return { screen: screen ?? 'other', controls, expect };
    }

    if (input.kind === 'own-profile') {
        const profile = await readOwnProfile(input.image, scale);
        if (profile) {
            expect.handle = profile.handle;
            if (profile.switcher) controls.switcher = { box: box(profile.switcher, 'tiktokSwitcher') };
            screen ??= 'own-profile';
        }
        return { screen: screen ?? 'other', controls, expect };
    }

    if (input.kind === 'creator-profile') {
        const profile = await readProfileScreenshot(input.image, scale);
        if (profile) {
            expect.following = profile.following;
            if (profile.handle) expect.handle = profile.handle;
            if (profile.follow) controls.follow = { box: box(profile.follow, 'tiktokProfileFollow') };
            profile.videos.forEach((video, index) => { controls[`video${index + 1}`] = { box: box(video, 'tiktokProfileVideo') }; });
            screen ??= 'creator-profile';
        }
        return { screen: screen ?? 'other', controls, expect };
    }

    // A feed video, or whatever took its place in the feed. The session reads the
    // caption for an ad label and a shop post on every app (src/agent/session.ts).
    const captionWords = await readCaptionWords(input.image).catch(() => []);
    const caption = captionText(captionWords);
    // What the session decides on this frame, with the app adapter's own look at it.
    const inspection = await AGENT_ADAPTERS[input.app].inspect?.(offlineContext(scale), input.image) ?? { isAd: false };
    const verdict = frameAutoSkip(inspection, adFromWords(captionWords).isAd, caption);
    let isAd = verdict.isAd;

    if (input.app === 'tiktok') {
        // detectAd also runs the stricter second pass the session runs on TikTok
        // (after the watch: it counts the ad but doesn't skip it, so it isn't in the decision).
        isAd ||= (await detectAd(input.image)).isAd;
        // The heart→bookmark spacing of the phone's coordinate profile, as the farm passes it (agent-adapter.ts).
        const { like, save } = coordinatesForProfile(BENCH_DEVICES[device].coordinateProfile).tiktok;
        const rail = await detectEngagementControls(input.image, scale, { expectedGapPt: save.y - like.y });
        if (rail) {
            controls.like = { box: box(rail.like, 'tiktokRail'), on: rail.liked };
            controls.comment = { box: box(rail.comment, 'tiktokRail') };
            controls.save = { box: box(rail.save, 'tiktokRail'), on: rail.saved };
            const plus = await detectFollowPlus(input.image, scale, rail.like);
            if (plus) controls.follow = { box: box(plus, 'tiktokFollowPlus') };
        }
        expect.noControls = !rail;
        const name = await findCreatorName(input.image, scale);
        if (name) controls.profile = { box: box(name, 'tiktokCreatorName') };
        const progress = await readTikTokProgress(input.image, scale);
        if (progress !== undefined) expect.progress = round(progress);
        screen ??= isAd ? 'ad' : rail ? 'feed' : undefined;
    } else if (input.app === 'instagram') {
        const reel = await readReelScreenshot(input.image, scale);
        isAd ||= reel.kind === 'ad';
        if (reel.like) controls.like = { box: box(reel.like, 'instagramRail'), on: reel.like.liked };
        if (reel.comment) controls.comment = { box: box(reel.comment, 'instagramRail') };
        if (reel.progress !== undefined) expect.progress = round(reel.progress);
        if (reel.reelId) expect.reelId = reel.reelId;
        if (reel.kind !== 'other') {
            const follow = await findFollowPill(input.image, scale);
            if (follow) controls.follow = { box: box(follow, 'followPill') };
        }
        screen ??= reel.kind === 'ad' ? 'ad' : reel.kind === 'reel' ? 'feed' : undefined;
    } else {
        const [rail, translated, progress] = await Promise.all([
            detectReelsControls(input.image, scale),
            detectTranslatedCaption(input.image, scale),
            readReelProgress(input.image, scale),
        ]);
        if (rail) {
            controls.like = { box: box(rail.like, 'facebookRail'), on: rail.liked };
            controls.comment = { box: box(rail.comment, 'facebookRail') };
            const follow = await findFollowPill(input.image, scale);
            if (follow) controls.follow = { box: box(follow, 'followPill') };
        }
        expect.noControls = !rail;
        expect.translated = translated.translated;
        if (progress !== undefined) expect.progress = round(progress);
        screen ??= isAd ? 'ad' : rail ? 'feed' : undefined;
    }

    expect.isAd = isAd;
    expect.shop = SHOP_POST.test(caption);
    const decision = verdict.autoSkip ? DECISION_FOR_SKIP[verdict.autoSkip] : undefined;
    if (decision) expect.decision = decision;
    return { screen: screen ?? 'other', controls, expect };
}

const round = (value: number) => Math.round(value * 1000) / 1000;
