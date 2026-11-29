// TikTok's one-time ads consent screen ("Choisir comment afficher les
// publicités"): full screen, two cards, "Pubs personnalisées" and "Pubs
// génériques", each with its own red "Sélectionner" link. Swipes don't
// dismiss it, and its caption-area text ("publicités") reads as an ad. The
// session (src/agent/session.ts, passAppScreens) recognises it before the
// frame is treated as a video and chooses "Pubs génériques".
//
// Recognised from OCR words only: the title AND both card headings must be
// there, each word matched with at most one OCR slip (accents and
// punctuation are dropped first, as in verification.ts). French UI only:
// the English wording hasn't been seen on our phones.

import type { AppScreen } from '../agent/session.js';
import { normalize } from '../agent/verification.js';
import type { OcrWord } from './ocr.js';

const TITLE = 'choisir comment afficher les publicites';
const PERSONALISED = 'pubs personnalisees';
const GENERIC = 'pubs generiques';
const SELECT = 'selectionner';

interface Token { text: string; word: OcrWord }

/** OCR words split into normalized tokens ("n'utiliserons" → "n", "utiliserons"), in reading order. */
function tokens(words: readonly OcrWord[]): Token[] {
    return words.flatMap((word) => normalize(word.text).split(' ').filter(Boolean).map((text) => ({ text, word })));
}

/** True when `a` and `b` differ by at most one edit (insert, delete, substitute); words under 5 letters must match exactly. */
export function closeEnough(a: string, b: string): boolean {
    if (a === b) return true;
    if (Math.min(a.length, b.length) < 5 || Math.abs(a.length - b.length) > 1) return false;
    let i = 0;
    let j = 0;
    let edits = 0;
    while (i < a.length && j < b.length) {
        if (a[i] === b[j]) { i += 1; j += 1; continue; }
        edits += 1;
        if (edits > 1) return false;
        if (a.length > b.length) i += 1;
        else if (b.length > a.length) j += 1;
        else { i += 1; j += 1; }
    }
    return edits + (a.length - i) + (b.length - j) <= 1;
}

/** The OCR words of the first place `phrase` appears as consecutive tokens. */
function findPhrase(list: readonly Token[], phrase: string): OcrWord[] | undefined {
    const wanted = phrase.split(' ');
    for (let start = 0; start + wanted.length <= list.length; start += 1) {
        if (wanted.every((word, k) => closeEnough(list[start + k]!.text, word))) {
            return list.slice(start, start + wanted.length).map((token) => token.word);
        }
    }
    return undefined;
}

const bottom = (word: OcrWord) => word.y + word.height;
const middleY = (word: OcrWord) => word.y + word.height / 2;

export interface AdsChoiceScreen {
    /** Where to tap (points): the middle of the "Sélectionner" under "Pubs génériques". */
    x: number;
    y: number;
    /** That word, in frame pixels. */
    select: OcrWord;
}

/** The ads-choice screen in these (whole-screen) OCR words, with the "Pubs génériques" tap; undefined when it isn't that screen. */
export function detectAdsChoiceScreen(words: readonly OcrWord[], scale: number): AdsChoiceScreen | undefined {
    const list = tokens(words);
    if (!findPhrase(list, TITLE) || !findPhrase(list, PERSONALISED)) return undefined;
    const generic = findPhrase(list, GENERIC);
    if (!generic) return undefined;
    const headingBottom = Math.max(...generic.map(bottom));
    // The nearest "Sélectionner" below the heading: the first one on screen belongs to the other card.
    const select = list
        .filter((token) => closeEnough(token.text, SELECT) && middleY(token.word) > headingBottom)
        .map((token) => token.word)
        .sort((a, b) => a.y - b.y)[0];
    if (!select) return undefined;
    return {
        x: Math.round((select.x + select.width / 2) / scale),
        y: Math.round((select.y + select.height / 2) / scale),
        select,
    };
}

/**
 * Cheap first look on the caption-area OCR the observation already ran: the
 * cards' text is in that area. Only then is the whole-screen OCR consulted.
 */
export function mightBeAdsChoice(captionText: string): boolean {
    return /generiq|personnalis|selectionner/.test(normalize(captionText));
}

export const TIKTOK_ADS_CHOICE_SCREEN: AppScreen = {
    name: 'tiktok-ads-choice',
    label: 'TikTok ads-choice screen',
    choice: 'Pubs génériques',
    failure: "TikTok is showing the ads-choice screen and choosing 'Pubs génériques' didn't work",
    hint: mightBeAdsChoice,
    detect(words, scale) {
        const screen = detectAdsChoiceScreen(words, scale);
        if (!screen) return undefined;
        const { select } = screen;
        // The link is ~12 pt tall.
        return { x: screen.x, y: screen.y, radius: 4, box: [select.x, select.y, select.width, select.height] };
    },
};
