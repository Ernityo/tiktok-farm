import { recordOcr, recording, type PixelRect } from '../agent/evidence.js';
import { MIN_CONFIDENCE, recognizeAll, type OcrEngine, type OcrWord } from '../devices/skills/ocr.js';

// The OCR itself is src/devices/skills/ocr.ts (it is not about TikTok). Here:
// the dataset evidence around a pass, and the handle matching. OcrWord is
// what recognizeWords returns, so it is exported from here too.
export type { OcrWord } from '../devices/skills/ocr.js';

/** What a check's OCR pass read, for the frame's dataset row (src/agent/evidence.ts). */
export interface OcrPassInfo {
    pass: string;
    /** Where `image` sits in the frame, in frame pixels: word boxes are recorded in frame pixels. */
    region: PixelRect;
    preprocess: string;
}

/**
 * `minConfidence` lower than the default only when the words are then matched against a known list.
 * With `pass`, every word (down to confidence 0) is also recorded in the frame's evidence, if one is being collected.
 */
export async function recognizeWords(image: Buffer, minConfidence = MIN_CONFIDENCE, pass?: OcrPassInfo, only?: OcrEngine): Promise<OcrWord[]> {
    const started = Date.now();
    const { engine, words: all } = await recognizeAll(image, only);
    if (!pass || !recording()) return all.filter((word) => word.confidence >= minConfidence);
    const { x, y } = pass.region;
    recordOcr({
        ...pass, engine, minConfidence, ms: Date.now() - started,
        words: all.map((word) => ({ text: word.text, box: [word.x + x, word.y + y, word.width, word.height], confidence: word.confidence })),
    });
    return all.filter((word) => word.confidence >= minConfidence);
}

/**
 * For a check that looks for one thing (a button's word, a handle): Vision's
 * words, and when `find` finds nothing in them, Tesseract's (they still catch
 * some short words Vision drops, like "Suivre" over a busy video). The words
 * are those of the engine that found it, else Vision's.
 */
export async function recognizeWordsFor<T>(
    image: Buffer,
    find: (words: OcrWord[]) => T | undefined,
    minConfidence = MIN_CONFIDENCE,
    pass?: OcrPassInfo,
): Promise<{ words: OcrWord[]; found: T | undefined }> {
    const words = await recognizeWords(image, minConfidence, pass);
    const found = find(words);
    if (found !== undefined) return { words, found };
    const fallback = await recognizeWords(image, minConfidence, pass, 'tesseract');
    const again = find(fallback);
    return again !== undefined ? { words: fallback, found: again } : { words, found: undefined };
}

function normalizeHandle(handle: string): string {
    return handle.trim().toLowerCase().replace(/^@/, '');
}

// Exact match first; substring containment as a fuzzy fallback for OCR
// noise. The fallback is logged because it can false-positive between
// similar handles (e.g. "@jenny.doe" is a substring of "@jenny.doe2"). A
// length-ratio guard keeps it from also matching short garbage tokens
// (misread icons/glyphs, e.g. a lone "o") against any longer target — every
// short string is trivially a substring of a long one.
export function findHandleMatch(words: OcrWord[], targetHandle: string): OcrWord | undefined {
    const target = normalizeHandle(targetHandle);
    if (!target) return undefined;
    const exact = words.find((word) => normalizeHandle(word.text) === target);
    if (exact) return exact;
    const fuzzy = words.find((word) => {
        const normalized = normalizeHandle(word.text);
        if (normalized.length < 4 || target.length < 4) return false;
        const [shorter, longer] = normalized.length <= target.length ? [normalized, target] : [target, normalized];
        return shorter.length / longer.length >= 0.5 && longer.includes(shorter);
    });
    if (fuzzy) {
        console.log(`Account handle matched fuzzily: OCR saw "${fuzzy.text}" for target "${targetHandle}"`);
    }
    return fuzzy;
}

// Screenshots are device-pixel resolution; WDA taps are point-space.
export function pointFromWord(word: OcrWord, scale: number): { x: number; y: number } {
    return {
        x: Math.round((word.x + word.width / 2) / scale),
        y: Math.round((word.y + word.height / 2) / scale),
    };
}
