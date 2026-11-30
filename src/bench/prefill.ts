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
import { autoSkipReason, SHOP_POST } from '../agent/plan.js';
import { readWholeScreen } from '../agent/verification.js';
import { keyboardReferences, readKeyboardScreenshot } from '../devices/screen-keyboard.js';
import { FACEBOOK_COMMENT_SHEET } from '../facebook/comment.js';
import { detectReelsControls, detectTranslatedCaption } from '../facebook/reels-controls.js';
import { readReelProgress } from '../facebook/reels-progress.js';
import { INSTAGRAM_COMMENT_SHEET } from '../instagram/comment.js';
import { readReelScreenshot } from '../instagram/reels-screen.js';
import { readOwnProfile } from '../tiktok/account.js';
import { adFromWords, detectAd, readCaptionWords } from '../tiktok/ad-detection.js';
import { detectAdsChoiceScreen } from '../tiktok/consent-screen.js';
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
        const spec = input.app === 'facebook' ? FACEBOOK_COMMENT_SHEET : INSTAGRAM_COMMENT_SHEET;
        const [words, keyboard, pixels] = await Promise.all([
            readSheetWords(input.image),
            readKeyboardScreenshot(input.image, await keyboardReferences(), scale),
            sharp(input.image).removeAlpha().raw().toBuffer({ resolveWithObject: true }),
        ]);
        const placeholder = findPlaceholder(words, spec.placeholder, scale);
        if (placeholder) controls.textBox = { box: boxAround({ x: placeholder.x + placeholder.width / 2, y: placeholder.y + placeholder.height / 2 }, placeholder.width, placeholder.height, device) };
        const send = findSendButton(pixels.data, pixels.info.width, pixels.info.height, pixels.info.channels, scale);
        // findSendButton answers in pixels.
        if (send) controls.send = { box: box({ x: send.x / scale, y: send.y / scale }, 'sendButton') };
        expect.keyboard = keyboard.state === 'matched' ? `${keyboard.match.reference.name}/${keyboard.match.layer.name}` : keyboard.state;
        return { screen: screen ?? input.kind, controls, expect };
    }

    if (input.kind === 'consent') {
        const choice = detectAdsChoiceScreen((await readWholeScreen(input.image)).words, scale);
        if (choice) {
            const word = choice.select;
            controls.genericAds = { box: boxFromPixels([word.x, word.y, word.width, word.height], scale, device) };
            expect.decision = 'tap-past';
            screen ??= 'ads-choice';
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
    const caption = captionWords.map((word) => word.text).join(' ');
    let isAd = adFromWords(captionWords).isAd;
    let skip: BenchExpect['decision'];

    if (input.app === 'tiktok') {
        // detectAd also runs the stricter second pass the session runs on TikTok.
        isAd ||= (await detectAd(input.image)).isAd;
        const rail = await detectEngagementControls(input.image, scale, { expectedGapPt: 603 - 471 });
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
        // Instagram's inspect: off the Reels tab, or no rail, is a card to skip.
        if (!reel.onReels || reel.kind === 'other') skip = 'skip-card';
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
        if (translated.translated) skip = 'skip-foreign';
        if (progress !== undefined) expect.progress = round(progress);
        screen ??= isAd ? 'ad' : rail ? 'feed' : undefined;
    }

    expect.isAd = isAd;
    const rule = autoSkipReason({ isAd, caption });
    expect.shop = SHOP_POST.test(caption);
    // The session's rules, in its order: ad, shop, then the app's own skip.
    const decision = rule === 'ad' ? 'skip-ad' : rule === 'shop' ? 'skip-shop' : skip;
    if (decision) expect.decision = decision;
    return { screen: screen ?? 'other', controls, expect };
}

const round = (value: number) => Math.round(value * 1000) / 1000;
