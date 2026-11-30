import sharp from 'sharp';

import type { PixelRect } from '../agent/evidence.js';
import { recognizeWords, type OcrWord } from './ocr.js';

export interface AdDetection {
    isAd: boolean;
    /** The OCR word that matched, e.g. "Publicité". */
    label?: string;
}

// TikTok marks ads with a small grey pill under the caption: "Publicité"
// (fr), "Sponsored"/"Promoted" (en), "Sponsorisé", "Anzeige" (de),
// "Publicidad" (es), "Pubblicità" (it)... Matched by prefix after stripping
// accents, because OCR sometimes drops them ("Publicite").
const AD_LABEL_PREFIXES = ['publicit', 'sponsor', 'promoted', 'anzeige', 'publicidad', 'pubblicit'];

function normalize(text: string): string {
    return text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z]/g, '');
}

export function isAdLabel(text: string): boolean {
    const word = normalize(text);
    // The English app's pill says just "Ad" (seen on the SE3, 2026-11-30): matched whole and
    // with its capital only, so the word "ad" in a caption doesn't count.
    return AD_LABEL_PREFIXES.some((prefix) => word.startsWith(prefix)) || text.replace(/[^A-Za-z]/g, '') === 'Ad';
}

// Caption area: left 80% of the width (clear of the button rail), from mid
// screen down to just above the bottom tab bar.
const REGION = { left: 0, top: 0.5, width: 0.8, height: 0.42 };

// The label text is pure white. Keeping only near-white pixels (as black text
// on white) removes the video behind it, which otherwise defeats Tesseract.
// 215 separates the label from most bright video content; 235 is a stricter
// retry for labels drawn over light-grey content (e.g. a silver chain).
const WHITE_THRESHOLDS = [215, 235];

async function whiteTextImage(screenshot: Buffer, threshold: number): Promise<{ image: Buffer; region: PixelRect }> {
    const { width = 0, height = 0 } = await sharp(screenshot).metadata();
    const region = {
        x: Math.round(width * REGION.left),
        y: Math.round(height * REGION.top),
        width: Math.round(width * REGION.width),
        height: Math.round(height * REGION.height),
    };
    const { data, info } = await sharp(screenshot)
        .extract({ left: region.x, top: region.y, width: region.width, height: region.height })
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
    const mask = Buffer.alloc(info.width * info.height);
    for (let index = 0; index < mask.length; index++) {
        const offset = index * info.channels;
        const whiteness = Math.min(data[offset]!, data[offset + 1]!, data[offset + 2]!);
        mask[index] = whiteness > threshold ? 0 : 255;
    }
    const image = await sharp(mask, { raw: { width: info.width, height: info.height, channels: 1 } })
        .withMetadata({ density: 300 })
        .png()
        .toBuffer();
    return { image, region };
}

/**
 * OCRs the white text of the caption area (handle, caption, hashtags, sound, ad label).
 * Word boxes are relative to the caption area (see REGION). `pass` names the read in the frame's evidence.
 */
export async function readCaptionWords(screenshot: Buffer, threshold = WHITE_THRESHOLDS[0]!, pass = threshold === WHITE_THRESHOLDS[0] ? 'caption' : 'caption-strict'): Promise<OcrWord[]> {
    const { image, region } = await whiteTextImage(screenshot, threshold);
    return recognizeWords(image, undefined, { pass, region, preprocess: `white text: min(R,G,B) > ${threshold} as black on white` });
}

/**
 * The English app's "Are you interested in this ad?" bar (No / Yes) above the tab bar, on ads only.
 * Its words read at high confidence where the small "Ad" pill over a busy card can fall under
 * the OCR's cut (tiktok-se3-ad-amazon: the pill at 38 for a cut of 40, the bar at ~90).
 */
const AD_FEEDBACK_BAR = /\binterested in this ad\b/;

export function adFromWords(words: readonly OcrWord[]): AdDetection {
    const match = words.find((word) => isAdLabel(word.text));
    if (match) return { isAd: true, label: match.text };
    const text = words.map((word) => word.text.toLowerCase().replace(/[^a-z]/g, '')).filter(Boolean).join(' ');
    return AD_FEEDBACK_BAR.test(text) ? { isAd: true, label: 'interested in this ad?' } : { isAd: false };
}

/** Reads the caption area of a TikTok feed screenshot for an ad label. */
export async function detectAd(screenshot: Buffer): Promise<AdDetection> {
    for (const threshold of WHITE_THRESHOLDS) {
        const result = adFromWords(await readCaptionWords(screenshot, threshold));
        if (result.isAd) return result;
    }
    return { isAd: false };
}

/**
 * The stricter second pass of detectAd, for callers that already ran the
 * first one through readCaptionWords.
 */
export async function detectAdStrict(screenshot: Buffer): Promise<AdDetection> {
    return adFromWords(await readCaptionWords(screenshot, WHITE_THRESHOLDS[1]!, 'ad-strict'));
}
