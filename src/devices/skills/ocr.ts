// OCR of an image into words with their boxes: Apple Vision on macOS
// (vision-ocr.ts), Tesseract (through node-native-ocr) when Vision is
// unavailable, hangs or fails, or with OCR_ENGINE=tesseract. Backend-neutral
// and app-neutral: the unlock skill and the keyboard calibration use it, and
// src/tiktok/ocr.ts builds on it (it adds the dataset evidence and the handle
// matching).

import { recognize } from 'node-native-ocr';

import { recognizeWithVision } from './vision-ocr.js';

// node-native-ocr@0.4.18 ships a stale .d.ts declaring an `output` option,
// but the installed runtime (src/index.js) actually reads `format` — confirmed
// by reading the package source directly and testing both against a real
// image. Recast the call to the option name that's actually honored.
type RealRecognizeOptions = { lang?: string; format?: 'txt' | 'tsv' };
const recognizeRaw = recognize as unknown as (image: Buffer, options?: RealRecognizeOptions) => Promise<string>;

export interface OcrWord {
    text: string;
    x: number;
    y: number;
    width: number;
    height: number;
    confidence: number;
}

/**
 * On Tesseract's 0-100 scale. Vision's confidence is mapped onto it (1 → 100,
 * 0.5 → 50, 0.3 → 30), so this drops only Vision's least sure lines.
 */
export const MIN_CONFIDENCE = 40;

export type OcrEngine = 'vision' | 'tesseract';

// Tesseract TSV: level, page_num, block_num, par_num, line_num, word_num,
// left, top, width, height, conf, text. Only level 5 rows are individual
// words; levels 1-4 are page/block/paragraph/line aggregates with conf -1.
export function parseTsv(tsv: string, minConfidence = MIN_CONFIDENCE): OcrWord[] {
    const words: OcrWord[] = [];
    for (const line of tsv.split('\n')) {
        if (!line.trim()) continue;
        const columns = line.split('\t');
        if (columns.length < 12 || columns[0] !== '5') continue;
        const confidence = Number(columns[10]);
        const text = columns[11].trim();
        if (!text || !Number.isFinite(confidence) || confidence < minConfidence) continue;
        words.push({
            text,
            x: Number(columns[6]),
            y: Number(columns[7]),
            width: Number(columns[8]),
            height: Number(columns[9]),
            confidence,
        });
    }
    return words;
}

/** The raw Tesseract TSV of an image. */
export function recognizeTsv(image: Buffer): Promise<string> {
    return recognizeRaw(image, { format: 'tsv' });
}

/**
 * Every word of an encoded image (PNG/JPEG), down to confidence 0, and the engine that read it.
 * `engine: 'tesseract'` skips Vision: for single characters (keypad digits, keyboard keys), which
 * Vision often doesn't return at all.
 */
export async function recognizeAll(image: Buffer, engine?: OcrEngine): Promise<{ engine: OcrEngine; words: OcrWord[] }> {
    const words = engine === 'tesseract' ? undefined : await recognizeWithVision(image);
    if (words) return { engine: 'vision', words };
    return { engine: 'tesseract', words: parseTsv(await recognizeTsv(image), 0) };
}

/** The words of an image. `minConfidence` lower than the default only when the words are then matched against a known list. */
export async function recognizeWords(image: Buffer, minConfidence = MIN_CONFIDENCE, engine?: OcrEngine): Promise<OcrWord[]> {
    const { words } = await recognizeAll(image, engine);
    return words.filter((word) => word.confidence >= minConfidence);
}
