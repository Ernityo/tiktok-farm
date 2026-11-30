// Follow from the feed on Instagram and Facebook Reels: the white-outlined
// "Suivre" pill right of the creator's name, on the avatar's row above the
// caption (French apps, iPhone XR, 2026-11-27 run frames). It is found by OCR
// of the white text in the bottom band, tapped, and the follow counts as
// confirmed once "Suivre" is no longer there (it turns into "Suivi(e)" or goes).
//
// A caption line that happens to contain "Suivre" ("Suivre pour la partie 2")
// starts at the screen's left edge, under the avatar; the name row starts
// right of the avatar, so a line with a word that far left is never used.

import sharp from 'sharp';

import { recognizeWords, type OcrWord } from '../tiktok/ocr.js';
import { tapCoordinate } from '../tiktok/actions.js';
import { AppStuckError } from './comment.js';
import type { AppContext } from './session.js';

/** Band of the screen holding the name row and the caption, as shares of the height. */
const BAND = { top: 0.6, bottom: 0.93 } as const;
/** Words starting left of this share of the width belong to the caption, not the name row. */
const AVATAR_RIGHT_SHARE = 0.13;
/** The pill sits in the right part of the screen. */
const BUTTON_MIN_CENTRE_SHARE = 0.4;

/**
 * The pill's outline can split off or eat the S ("Sui" + "uivre", frame 4 of
 * a Facebook run), so any word ending in "uivre" counts, with the i read as
 * l or 1 too ("ulvre", frame 7). "Suivi(e)", the already-following state, doesn't.
 */
const FOLLOW_WORD = /u[il1t]vre$|^follow$/i;
/** OCR confidence a word needs to count as caption text (the button word itself may be read with less). */
const TEXT_CONFIDENCE = 30;

export interface Point { x: number; y: number }

/** Groups OCR words into lines by their vertical middle. */
function lines(words: readonly OcrWord[]): OcrWord[][] {
    const result: OcrWord[][] = [];
    for (const word of [...words].sort((a, b) => a.y - b.y)) {
        const middle = word.y + word.height / 2;
        const line = result.find((candidate) => Math.abs(candidate[0]!.y + candidate[0]!.height / 2 - middle) < Math.max(candidate[0]!.height, word.height) * 0.6);
        if (line) line.push(word);
        else result.push([word]);
    }
    return result;
}

/**
 * The "Suivre" word of the name row among OCR words (screenshot pixels), or
 * undefined. `width` is the screenshot width in pixels.
 */
export function followWordFromWords(words: readonly OcrWord[], width: number): OcrWord | undefined {
    const real = (word: OcrWord) => word.confidence >= TEXT_CONFIDENCE && /[\p{L}\p{N}]{2,}/u.test(word.text);
    for (const line of lines(words)) {
        const follow = line.find((word) => FOLLOW_WORD.test(word.text.trim().replace(/[^\p{L}\p{N}]/gu, '')));
        if (!follow) continue;
        if ((follow.x + follow.width / 2) < width * BUTTON_MIN_CENTRE_SHARE) continue;
        if (line.some((word) => real(word) && word.x < width * AVATAR_RIGHT_SHARE)) continue;
        return follow;
    }
    return undefined;
}

/**
 * White-text cut-offs tried in turn: on a pale video the pill's glass
 * background is nearly white too, and only the stricter cut-off keeps the
 * word apart (Farm Bench, facebook-reels-progress-no-bar: "Sui" at 200,
 * "uivre" at 240).
 */
const WHITE_THRESHOLDS = [200, 240] as const;

/** Centre of the name row's "Suivre" pill, in points, or undefined when there is none. */
export async function findFollowButton(screenshot: Buffer, scale: number): Promise<Point | undefined> {
    const { data, info } = await sharp(screenshot).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const top = Math.round(info.height * BAND.top);
    const height = Math.round(info.height * BAND.bottom) - top;
    for (const threshold of WHITE_THRESHOLDS) {
        // White text only, as black on white.
        const mask = Buffer.alloc(info.width * height);
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < info.width; x++) {
                const o = ((y + top) * info.width + x) * info.channels;
                mask[y * info.width + x] = Math.min(data[o]!, data[o + 1]!, data[o + 2]!) > threshold ? 0 : 255;
            }
        }
        const image = await sharp(mask, { raw: { width: info.width, height, channels: 1 } }).withMetadata({ density: 300 }).png().toBuffer();
        const words = (await recognizeWords(image, 0)).map((word) => ({ ...word, y: word.y + top }));
        const word = followWordFromWords(words, info.width);
        if (word) return { x: Math.round((word.x + word.width / 2) / scale), y: Math.round((word.y + word.height / 2) / scale) };
    }
    return undefined;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Taps the name row's "Suivre" and checks it went. `onFeed` tells whether a
 * screenshot is still the Reels feed: a tap that opens the creator's profile
 * instead leaves it, and that is an AppStuckError (the session stops rather
 * than scroll somewhere else).
 */
export async function followWithButton(
    context: AppContext, onFeed: (screenshot: Buffer) => Promise<boolean>,
): Promise<{ verified: boolean; durationMs: number }> {
    const started = Date.now();
    const button = await findFollowButton(await context.screenshot(), context.scale);
    if (!button) throw new Error('no Suivre button next to the name (already following?)');
    await tapCoordinate(context.touch, button.x, button.y, 'Suivre', { radius: 3 });
    await sleep(1200 + Math.random() * 800);
    // The feed can flicker while the button animates, and the rail is missed
    // over light video now and then: a few looks before calling it stuck.
    let after = await context.screenshot();
    for (let look = 1; !await onFeed(after).catch(() => false); look++) {
        if (look === 3) throw new AppStuckError('Left the Reels feed after tapping Suivre (profile opened?)');
        await sleep(1000);
        after = await context.screenshot();
    }
    const still = await findFollowButton(after, context.scale).catch(() => undefined);
    return { verified: !still, durationMs: Date.now() - started };
}
