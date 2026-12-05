// Reading a lock screen image, for the unlock skill (unlock.ts). Brain code:
// eyes give the image, this says what is on it. The skill never taps a lock
// screen without it: a tap goes only on a passcode key or on the "Use
// Passcode" line that was read here.
//
// The passcode keypad is found by its keys, not by coordinates from a
// profile: white text is cut out of the image, OCR reads it, and the digits
// ("1".."9", "0") and the letters under them ("ABC".."WXYZ") must sit on one
// 3 x 4 grid, each at its own place. The key centres come from that grid.
// Read with Tesseract, not Vision: Vision often returns no single digits.

import sharp from 'sharp';

import { recognizeWords, type OcrWord } from './ocr.js';
import type { Point } from '../humanize.js';
import type { PasscodeKeypadLayout } from '../phone.js';

/** The passcode keypad as seen on the screen. */
export interface SeenKeypad {
    /** Key centres in points, same shape as a profile's layout. */
    layout: PasscodeKeypadLayout;
    /** The digits whose key was read (by its digit or its letters) at its place on the grid. */
    seen: number[];
}

export type LockScreenRead =
    /** The screen is off (a black image). */
    | { kind: 'dark' }
    /** The passcode keypad is showing. */
    | { kind: 'keypad'; keypad: SeenKeypad }
    /** A Home-button phone's Touch ID screen: the "Use Passcode" line, at `at` (points). */
    | { kind: 'usePasscode'; at: Point }
    /** Anything else: the lock screen with its clock and notifications, or a screen not known here. `keysSeen`: keypad keys read, too few to trust. */
    | { kind: 'other'; keysSeen: number };

/** A black frame has a mean luminance near 0; a lit lock screen is far above this. */
const DARK_MEAN_LUMINANCE = 8;
/** Lock screen text is white. Two cuts: the second keeps only the brightest pixels, for light wallpapers. */
const WHITE_THRESHOLDS = [200, 235];
/** Single digits on glass keys read with less confidence than words; the grid check is what makes them safe. */
const MIN_CONFIDENCE = 50;
/** Keys that must be read at their place before the keypad counts as showing. */
export const MIN_KEYS_SEEN = 8;
/** Nothing of a keypad is in the top of the screen (status bar, clock). */
const KEYPAD_TOP_SHARE = 0.15;

const KEY_LETTERS: Record<string, number> = { ABC: 2, DEF: 3, GHI: 4, JKL: 5, MNO: 6, PQRS: 7, TUV: 8, WXYZ: 9 };
// Rows of key centres are evenly spaced. A digit with letters under it sits a little above its key's centre,
// its letters below it; "1" has no letters but is drawn at the same height as "2" and "3". Shares of the row
// spacing, measured on an iPhone SE3 and an iPhone 11 Pro Max (iOS 27).
const DIGIT_ABOVE_CENTRE = 0.073;
const LETTERS_BELOW_CENTRE = 0.187;
/** How far a read may sit from its place on the grid, as a share of the key spacing. */
const GRID_TOLERANCE = 0.15;

const USE_PASSCODE_LINES = ['usepasscode', 'utiliserlecode', 'saisirlecode'];

function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

interface KeyRead {
    digit: number;
    column: number;
    /** Row of the key, plus where on the key this read sits (see DIGIT_ABOVE_CENTRE). */
    u: number;
    row: number;
    letters: boolean;
    x: number;
    y: number;
}

function keyReads(words: readonly OcrWord[], height: number): KeyRead[] {
    const reads: KeyRead[] = [];
    for (const word of words) {
        const y = word.y + word.height / 2;
        if (y < height * KEYPAD_TOP_SHARE) continue;
        const text = word.text.trim();
        const letters = KEY_LETTERS[text.toUpperCase()];
        const digit = /^[0-9]$/.test(text) ? Number(text) : letters;
        if (digit === undefined) continue;
        const isLetters = letters !== undefined && !/^[0-9]$/.test(text);
        const row = digit === 0 ? 3 : Math.floor((digit - 1) / 3);
        const column = digit === 0 ? 1 : (digit - 1) % 3;
        const u = row + (isLetters ? LETTERS_BELOW_CENTRE : digit === 0 ? 0 : -DIGIT_ABOVE_CENTRE);
        reads.push({ digit, column, row, u, letters: isLetters, x: word.x + word.width / 2, y });
    }
    return reads;
}

/**
 * The passcode keypad in OCR words (pixels of an image `width` x `height`), or how many keys were read when
 * that is not enough. Pure: used by readLockScreen and by tests.
 */
export function findKeypad(words: readonly OcrWord[], width: number, height: number, scale: number): { keypad?: SeenKeypad; keysSeen: number } {
    let reads = keyReads(words, height);
    const none = { keysSeen: new Set(reads.map((read) => read.digit)).size };
    const columns = [0, 1, 2].map((column) => reads.filter((read) => read.column === column).map((read) => read.x));
    if (columns.some((xs) => xs.length === 0)) return none;
    const cx = columns.map(median);
    const pitchX = (cx[2]! - cx[0]!) / 2;
    if (!(pitchX > width * 0.15 && pitchX < width * 0.4)) return none;
    // Three evenly spaced columns, the middle one in the middle of the screen.
    if (Math.abs(cx[1]! - (cx[0]! + cx[2]!) / 2) > pitchX * 0.08 || Math.abs(cx[1]! - width / 2) > width * 0.06) return none;
    reads = reads.filter((read) => Math.abs(read.x - cx[read.column]!) <= pitchX * GRID_TOLERANCE);

    // Row spacing: two reads of the same kind in different rows (the "0" is drawn at another height than the other digits).
    const spacings: number[] = [];
    for (const a of reads) {
        for (const b of reads) {
            if (b.row <= a.row || a.letters !== b.letters || a.digit === 0 || b.digit === 0) continue;
            spacings.push((b.y - a.y) / (b.row - a.row));
        }
    }
    if (!spacings.length) return none;
    const pitchY = median(spacings);
    if (!(pitchY > pitchX * 0.7 && pitchY < pitchX * 1.05)) return none;
    const top = median(reads.map((read) => read.y - pitchY * read.u));
    reads = reads.filter((read) => Math.abs(read.y - (top + pitchY * read.u)) <= pitchY * GRID_TOLERANCE);
    const seen = [...new Set(reads.map((read) => read.digit))].sort((a, b) => a - b);
    if (seen.length < MIN_KEYS_SEEN) return { keysSeen: seen.length };
    const point = (value: number) => Math.round((value / scale) * 2) / 2;
    return {
        keysSeen: seen.length,
        keypad: {
            seen,
            layout: {
                columnX: [point(cx[0]!), point(cx[1]!), point(cx[2]!)],
                rowY: [point(top), point(top + pitchY), point(top + 2 * pitchY), point(top + 3 * pitchY)],
            },
        },
    };
}

/** The "Use Passcode" line (English or French) in OCR words, centred on the screen: its centre in pixels. */
export function findUsePasscode(words: readonly OcrWord[], width: number): { x: number; y: number } | undefined {
    const sorted = [...words].sort((a, b) => a.x - b.x);
    for (const first of sorted) {
        const line = sorted.filter((word) => word.x >= first.x && Math.abs((word.y + word.height / 2) - (first.y + first.height / 2)) < first.height * 0.6);
        for (let count = 2; count <= Math.min(3, line.length); count += 1) {
            const run = line.slice(0, count);
            const text = run.map((word) => word.text).join('').toLowerCase().replace(/[^a-z]/g, '');
            if (!USE_PASSCODE_LINES.includes(text)) continue;
            const left = run[0]!.x;
            const last = run.at(-1)!;
            const x = (left + last.x + last.width) / 2;
            if (Math.abs(x - width / 2) > width * 0.08) continue;
            return { x, y: median(run.map((word) => word.y + word.height / 2)) };
        }
    }
    return undefined;
}

/**
 * What a lock screen image shows. `scale` is points to pixels of this image (image width / screen width in
 * points). `ocr` is for tests.
 */
export async function readLockScreen(
    image: Buffer,
    scale: number,
    // Tesseract: Vision drops single digits on the glass keys ("1", "3", "8", "0" on the 11 Pro Max fixture).
    ocr: (image: Buffer) => Promise<OcrWord[]> = (binary) => recognizeWords(binary, MIN_CONFIDENCE, 'tesseract'),
): Promise<LockScreenRead> {
    const grey = sharp(image).removeAlpha().greyscale();
    const { data, info } = await grey.clone().raw().toBuffer({ resolveWithObject: true });
    let sum = 0;
    for (let index = 0; index < data.length; index += 16) sum += data[index]!;
    if (sum / Math.ceil(data.length / 16) < DARK_MEAN_LUMINANCE) return { kind: 'dark' };
    let keysSeen = 0;
    for (const threshold of WHITE_THRESHOLDS) {
        // White text becomes black on white, which is what the OCR reads best.
        const binary = await grey.clone().threshold(threshold).negate().png().toBuffer();
        const words = await ocr(binary);
        const found = findKeypad(words, info.width, info.height, scale);
        if (found.keypad) return { kind: 'keypad', keypad: found.keypad };
        keysSeen = Math.max(keysSeen, found.keysSeen);
        const line = findUsePasscode(words, info.width);
        if (line) return { kind: 'usePasscode', at: { x: Math.round(line.x / scale), y: Math.round(line.y / scale) } };
    }
    return { kind: 'other', keysSeen };
}
