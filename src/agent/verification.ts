// Verification screens (captcha, "confirm it's you", action blocks) end the
// session at once and pause the account on that phone until a person has
// looked at it. Pushing on through a check is how accounts get lost, so the
// automation never tries to solve or dismiss one.
//
// Detection reads the whole screen with OCR, alongside the usual capture, and
// matches whole phrases (French and English) so a caption that happens to
// say "verify" doesn't trip it. A pause lives in paused-accounts.json at the
// repo root (git-ignored); `npm run agent:resume` lists and clears pauses.

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';

import { recognizeWords, type OcrWord } from '../tiktok/ocr.js';

/**
 * Phrases of the apps' verification and block screens, normalized (see
 * `normalize`): lowercase, no accents, punctuation turned into spaces.
 */
export const VERIFICATION_PHRASES: readonly string[] = [
    // TikTok captchas
    'faites glisser le curseur', 'faites glisser la piece', 'drag the slider', 'drag the puzzle',
    'verifier pour continuer', 'verify to continue', 'selectionnez 2 objets', 'select 2 objects',
    // Instagram / Facebook checkpoints and blocks
    'confirm it s you', 'confirmez que c est vous', 'help us confirm', 'aidez nous a confirmer',
    'we suspect automated behavior', 'nous soupconnons un comportement automatise',
    'suspicious activity', 'activite suspecte', 'unusual activity', 'activite inhabituelle',
    'we restrict certain activity', 'nous limitons certaines activites',
    'your account has been locked', 'votre compte a ete verrouille',
    'confirm your identity', 'confirmez votre identite',
];

export function normalize(text: string): string {
    return text
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

/** The verification phrase the screen text contains, if any. */
export function verificationPhrase(text: string): string | undefined {
    const normalized = ` ${normalize(text)} `;
    return VERIFICATION_PHRASES.find((phrase) => normalized.includes(` ${phrase} `));
}

/** What the whole-screen OCR read: the verification phrase, if any, and the words (for other one-off screens, see session.ts). */
export interface WholeScreenRead {
    phrase?: string;
    words: OcrWord[];
}

/** Reads the whole screenshot once, for the verification check and app screens like TikTok's ads choice. Never throws. */
export async function readWholeScreen(screenshot: Buffer): Promise<WholeScreenRead> {
    try {
        const { data: gray, info } = await sharp(screenshot).grayscale().png().toBuffer({ resolveWithObject: true });
        const words = await recognizeWords(gray, undefined, {
            pass: 'verification', region: { x: 0, y: 0, width: info.width, height: info.height }, preprocess: 'greyscale, whole screen',
        });
        const phrase = verificationPhrase(words.map((word) => word.text).join(' '));
        return { words, ...(phrase ? { phrase } : {}) };
    } catch {
        return { words: [] };
    }
}

/** Reads the whole screenshot and returns the verification phrase on it, if any. Never throws. */
export async function findVerification(screenshot: Buffer): Promise<string | undefined> {
    return (await readWholeScreen(screenshot)).phrase;
}

export interface AccountPause {
    udid: string;
    /** Handle, or undefined when the session didn't know the account (the whole phone is paused). */
    account?: string;
    app: string;
    phrase: string;
    at: string;
    logDirectory: string;
}

export const PAUSES_PATH = path.resolve(process.env.PAUSED_ACCOUNTS_PATH ?? 'paused-accounts.json');

export async function loadPauses(file = PAUSES_PATH): Promise<AccountPause[]> {
    try {
        const value = JSON.parse(await readFile(file, 'utf8')) as unknown;
        return Array.isArray(value) ? value as AccountPause[] : [];
    } catch {
        return [];
    }
}

/** The pause that blocks `account` on this phone: its own, or a whole-phone pause. */
export function pauseFor(pauses: readonly AccountPause[], udid: string, account: string | undefined): AccountPause | undefined {
    return pauses.find((pause) => pause.udid === udid && (pause.account === undefined || pause.account === account));
}

export async function pauseAccount(pause: AccountPause, file = PAUSES_PATH): Promise<void> {
    const pauses = await loadPauses(file);
    pauses.push(pause);
    await writeFile(file, `${JSON.stringify(pauses, null, 2)}\n`);
}

/** Removes the pauses matching the filter; returns them. */
export async function resumeAccounts(filter: { udid?: string; account?: string }, file = PAUSES_PATH): Promise<AccountPause[]> {
    const pauses = await loadPauses(file);
    const matches = (pause: AccountPause) => (filter.udid === undefined || pause.udid === filter.udid)
        && (filter.account === undefined || pause.account === filter.account);
    const removed = pauses.filter(matches);
    if (removed.length) await writeFile(file, `${JSON.stringify(pauses.filter((pause) => !matches(pause)), null, 2)}\n`);
    return removed;
}

export function describePause(pause: AccountPause): string {
    return `${pause.account ?? 'whole phone'} on ${pause.udid}: "${pause.phrase}" on ${pause.app} at ${pause.at} (screens in ${pause.logDirectory})`;
}

export class AccountPausedError extends Error {
    constructor(readonly pause: AccountPause) {
        super(`Paused after a verification screen: ${describePause(pause)}. Check the phone, then run: npm run agent:resume -- --account ${pause.account ?? '<handle>'}`);
        this.name = 'AccountPausedError';
    }
}
