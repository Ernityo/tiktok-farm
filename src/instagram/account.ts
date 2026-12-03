// Instagram account check and switch for the agentic doomscroll. Mapped on the
// French iOS app on the iPhone XR with the user (2026-12-03):
//
//   Profile tab (avatar at the right end of the tab bar) → the header shows the
//   account name in bold with a ⌄ after it (and a red dot when another account
//   has news). Tapping the name opens a sheet listing the accounts (the current
//   one ticked), then "Ajouter Instagram", the linked Facebook profile and
//   "Accéder aux paramètres du Compte Meta". Tapping a row switches at once:
//   the app stays on the Profile tab of the new account and shows a toast
//   "Basculé sur <name>".
//
// Everything is read off screenshots with OCR. Instagram's bold names read
// badly (confidence 19-54, "metafruitlve" for "metafruit1 ⌄", "rancois2k" for
// "francois2k"), so words are kept down to a low confidence and names match
// loosely (readsAsName).

import { setTimeout as delay } from 'node:timers/promises';

import type { AccountCheck, AppContext } from '../agent/session.js';
import { tapCoordinate } from '../tiktok/actions.js';
import { pointFromWord, recognizeWords, type OcrWord } from '../tiktok/ocr.js';
import { reelsTabPoint } from './reels-screen.js';

/** Instagram's bold account names read at confidence 19-54 (default floor: 40). */
const NAME_CONFIDENCE = 10;
const TAB_ICONS_FROM_BOTTOM_PT = 58;

/** The Profile tab: the avatar at the right end of the tab bar. */
export function profileTabPoint(window: { width: number; height: number }): { x: number; y: number } {
    return { x: Math.round(window.width * 0.9), y: Math.round(window.height - TAB_ICONS_FROM_BOTTOM_PT) };
}

/** Lowercase, no @, and the characters OCR mixes up folded together (l/i/1, o/0, z/2, s/5, rn/m). */
function fold(text: string): string {
    return text.toLowerCase().replace(/^@/, '').replace(/rn/g, 'm').replace(/[li|!]/g, '1').replace(/o/g, '0')
        .replace(/z/g, '2').replace(/s/g, '5').replace(/[^a-z0-9._]/g, '');
}

function editDistance(a: string, b: string): number {
    let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const current = [i];
        for (let j = 1; j <= b.length; j++) {
            current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
        }
        previous = current;
    }
    return previous[b.length]!;
}

/** How far an OCR read is from `handle` once folded; the ⌄ read as a trailing "v"/"ve" is dropped. */
export function nameDistance(read: string, handle: string): number {
    const target = fold(handle);
    const raw = fold(read);
    const trimmed = raw.replace(/ve?$/, '');
    return Math.min(editDistance(raw, target), trimmed.length >= 3 ? editDistance(trimmed, target) : Infinity);
}

/**
 * The OCR read is `handle`: the same once folded, or up to 2 edits off on a
 * handle of 6+ ("rancois2k", "metafruitlve"); 1 on shorter ones.
 */
export function readsAsName(read: string, handle: string): boolean {
    const length = fold(handle).length;
    return nameDistance(read, handle) <= (length >= 6 ? 2 : length >= 4 ? 1 : 0);
}

/** The best-matching word for `handle` among `words`, if any reads as it. */
function bestMatch(words: readonly OcrWord[], handle: string): OcrWord | undefined {
    return words.filter((word) => readsAsName(word.text, handle))
        .sort((a, b) => nameDistance(a.text, handle) - nameDistance(b.text, handle))[0];
}

const centreY = (word: OcrWord) => word.y + word.height / 2;
const lower = (word: OcrWord) => word.text.trim().toLowerCase();

/**
 * Our own Profile tab: the stats row ("publications"/"posts" and "followers")
 * is on screen. The header words are the band above the display name, below
 * the status bar (device pixels).
 */
export function readProfileHeader(words: readonly OcrWord[], heightPx: number): { onProfile: boolean; header: OcrWord[] } {
    const onProfile = words.some((word) => /^(publications?|posts?)$/.test(lower(word)))
        && words.some((word) => /^followers?$/.test(lower(word)));
    const header = words.filter((word) => centreY(word) > heightPx * 0.045 && centreY(word) < heightPx * 0.12);
    return { onProfile, header };
}

/** The account the header shows is `handle`. */
export function headerShows(words: readonly OcrWord[], handle: string, heightPx: number): boolean {
    const { onProfile, header } = readProfileHeader(words, heightPx);
    return onProfile && bestMatch(header, handle) !== undefined;
}

/** The header word to tap to open the account sheet: the tallest word in the header band, not at the screen edges. */
export function headerNameWord(words: readonly OcrWord[], widthPx: number, heightPx: number): OcrWord | undefined {
    return readProfileHeader(words, heightPx).header
        .filter((word) => word.x > widthPx * 0.15 && word.x + word.width < widthPx * 0.85 && /[a-z0-9]{3}/i.test(word.text))
        .sort((a, b) => b.height - a.height)[0];
}

/** The bottom edge of the account rows: "Ajouter Instagram" / "Add Instagram account", else the Facebook / Meta rows. */
function rowsEnd(words: readonly OcrWord[], heightPx: number): number | undefined {
    const ends = words.filter((word, i) => word.y > heightPx * 0.4 && (
        (/^(ajouter|add)$/.test(lower(word)) && /^instagram/.test(lower(words[i + 1] ?? word)))
        || (lower(word) === 'votre' && lower(words[i + 1] ?? word) === 'profil')
        || /^(accéder|accounts)$/.test(lower(word))));
    return ends.length ? Math.min(...ends.map((word) => word.y)) : undefined;
}

/** The account sheet is open: its "Ajouter Instagram" / Meta rows show in the lower part of the screen. */
export function accountSheetOpen(words: readonly OcrWord[], heightPx: number): boolean {
    return rowsEnd(words, heightPx) !== undefined;
}

/** The row for `handle` in the open account sheet (device pixels): between the top of the sheet and "Ajouter Instagram". */
export function accountRow(words: readonly OcrWord[], handle: string, heightPx: number): OcrWord | undefined {
    const end = rowsEnd(words, heightPx) ?? heightPx;
    return bestMatch(words.filter((word) => word.y > heightPx * 0.45 && word.y < end), handle);
}

/** The "Basculé sur <name>" / "Switched to <name>" toast names `handle`. */
export function switchToastFor(words: readonly OcrWord[], handle: string): boolean {
    return words.some((word, i) => {
        const pair = `${lower(word)} ${lower(words[i + 1] ?? word)}`;
        return (pair === 'basculé sur' || pair === 'switched to') && readsAsName(words[i + 2]?.text ?? '', handle);
    });
}

async function look(context: AppContext): Promise<OcrWord[]> {
    return recognizeWords(await context.screenshot(), NAME_CONFIDENCE);
}

const SHEET_ATTEMPTS = 3;

/**
 * From the Reels feed: opens the Profile tab, reads the account, switches to
 * `target` if it isn't the one, and goes back to Reels. Throws when the
 * account can't be confirmed (the session must not scroll on the wrong account).
 */
export async function ensureInstagramAccount(context: AppContext, target: string): Promise<AccountCheck> {
    const started = Date.now();
    const widthPx = context.window.width * context.scale;
    const heightPx = context.window.height * context.scale;
    const tab = profileTabPoint(context.window);
    await tapCoordinate(context.touch, tab.x, tab.y, 'Profile tab', { radius: 6 });
    await delay(2000 + Math.random() * 1000);

    let words: OcrWord[] = [];
    for (let attempt = 0; attempt < 4; attempt++) {
        words = await look(context);
        if (readProfileHeader(words, heightPx).onProfile) break;
        await delay(1000);
    }
    if (!readProfileHeader(words, heightPx).onProfile) throw new Error('Could not open the Instagram Profile tab (no publications/followers row on screen)');
    const headerText = readProfileHeader(words, heightPx).header.map((word) => word.text).join(' ') || '(nothing read)';

    const switched = !headerShows(words, target, heightPx);
    if (switched) {
        console.log(`[agent] Instagram header reads "${headerText}"; opening the account sheet for ${target}`);
        let opened = false;
        for (let attempt = 1; attempt <= SHEET_ATTEMPTS && !opened; attempt++) {
            const name = headerNameWord(words, widthPx, heightPx);
            // The name is centred in the header; when OCR misses it, tap where it sits.
            const point = name ? pointFromWord(name, context.scale)
                : { x: Math.round(context.window.width / 2), y: Math.round(heightPx * 0.082 / context.scale) };
            await tapCoordinate(context.touch, point.x, point.y, `Account name (attempt ${attempt})`, { radius: 4 });
            await delay(1500);
            words = await look(context);
            opened = accountSheetOpen(words, heightPx);
        }
        if (!opened) throw new Error(`Could not open Instagram's account sheet after ${SHEET_ATTEMPTS} attempts`);

        const row = accountRow(words, target, heightPx);
        if (!row) {
            const seen = words.filter((word) => word.y > heightPx * 0.45).map((word) => word.text).join(' ') || '(nothing read)';
            throw new Error(`${target} is not in Instagram's account sheet (is it logged in on this phone?). OCR saw: ${seen}`);
        }
        const point = pointFromWord(row, context.scale);
        await tapCoordinate(context.touch, point.x, point.y, `Account row ${target}`, { radius: 4 });
        await delay(3000);
        let confirmed = false;
        for (let attempt = 0; attempt < 5 && !confirmed; attempt++) {
            words = await look(context);
            confirmed = headerShows(words, target, heightPx) || switchToastFor(words, target);
            if (!confirmed) await delay(1500);
        }
        if (!confirmed) {
            const now = readProfileHeader(words, heightPx).header.map((word) => word.text).join(' ') || 'nothing readable';
            throw new Error(`Tapped ${target} in Instagram's account sheet but the Profile tab shows "${now}"`);
        }
        console.log(`[agent] Instagram switched to ${target}`);
    } else {
        console.log(`[agent] Instagram is on ${target} as expected`);
    }

    // A short look at the profile, like a person checking, then back to Reels.
    await delay(800 + Math.random() * 1500);
    const reels = reelsTabPoint(context.window);
    await tapCoordinate(context.touch, reels.x, reels.y, 'Reels tab', { radius: 6 });
    await delay(3000 + Math.random() * 1000);
    return { from: switched ? headerText : target, switched, durationMs: Date.now() - started };
}
