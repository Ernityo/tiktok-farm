// OCR of an image into words with their boxes (Tesseract, through
// node-native-ocr). Backend-neutral and app-neutral: the unlock skill and the
// keyboard calibration use it, and src/tiktok/ocr.ts builds on it (it adds the
// dataset evidence and the handle matching).

import { recognize } from 'node-native-ocr';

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

export const MIN_CONFIDENCE = 40;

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

/** The words of an image. `minConfidence` lower than the default only when the words are then matched against a known list. */
export async function recognizeWords(image: Buffer, minConfidence = MIN_CONFIDENCE): Promise<OcrWord[]> {
    return parseTsv(await recognizeTsv(image), minConfidence);
}
