// What the code read off one frame, for the dataset row of each video in
// decisions.jsonl (docs/dataset.md): every OCR pass with all its words,
// every template match and the pixel checks, with the values that decided
// them. The detectors record into the frame's FrameEvidence when one is
// active (AsyncLocalStorage, so nothing is threaded through the adapters);
// outside a session's capture they record nothing and cost nothing. No
// extra OCR or capture is ever run for it: only what the checks computed
// anyway is kept.

import { AsyncLocalStorage } from 'node:async_hooks';

/** A rectangle in frame pixels. */
export interface PixelRect { x: number; y: number; width: number; height: number }

export interface OcrWordRecord {
    text: string;
    /** [x, y, width, height] in frame pixels. */
    box: [number, number, number, number];
    confidence: number;
}

export interface OcrPassRecord {
    /** Which check ran it: 'caption', 'ad-strict', 'verification', 'instagram-caption-band', ... */
    pass: string;
    /** Area of the frame that was read, in frame pixels. */
    region: PixelRect;
    /** How the area was turned into the image the OCR read (polarity, threshold). */
    preprocess: string;
    /** Which OCR read it: Apple Vision, or Tesseract (Vision unavailable or failed). Absent on rows before 2026-12-05 (Tesseract). */
    engine?: 'vision' | 'tesseract';
    /** Words below it were dropped by the check (they are kept here, down to confidence 0). */
    minConfidence: number;
    ms: number;
    words: OcrWordRecord[];
}

export interface TemplateMatchRecord {
    /** Which check matched it, e.g. 'facebook.rail.comment'. */
    check: string;
    /** Template name (file under the app's templates/, or the inline SVG's name). */
    template: string;
    /** Best centre, in frame pixels. */
    x: number;
    y: number;
    /** Normalized correlation, -1..1. */
    score: number;
    threshold: number;
    passed: boolean;
    /** Where the centre was searched: [x0, y0, x1, y1] in frame pixels. */
    search?: [number, number, number, number];
}

export interface PixelCheckRecord {
    /** e.g. 'instagram.reelsTab', 'facebook.likedDisc', 'instagram.progressBar'. */
    check: string;
    /** The measured value(s). */
    value: unknown;
    threshold?: unknown;
    /** What the check concluded. */
    result?: unknown;
    /** Where it looked, in frame pixels. */
    at?: { x: number; y: number };
}

export class FrameEvidence {
    readonly ocr: OcrPassRecord[] = [];
    readonly templates: TemplateMatchRecord[] = [];
    readonly pixels: PixelCheckRecord[] = [];
}

const active = new AsyncLocalStorage<FrameEvidence>();

/** Runs `fn` with `evidence` collecting what the detectors read (also from promises it starts). */
export function withEvidence<T>(evidence: FrameEvidence, fn: () => T): T {
    return active.run(evidence, fn);
}

/** True when a detector's reading would be kept: skip building records otherwise. */
export function recording(): boolean {
    return active.getStore() !== undefined;
}

export function recordOcr(pass: OcrPassRecord): void {
    active.getStore()?.ocr.push(pass);
}

export function recordTemplate(match: TemplateMatchRecord): void {
    active.getStore()?.templates.push({ ...match, score: round(match.score) });
}

export function recordPixel(check: PixelCheckRecord): void {
    active.getStore()?.pixels.push(check);
}

/** 4 decimals: scores and shares, without float noise in the JSON. */
export function round(value: number): number {
    return Math.round(value * 10_000) / 10_000;
}
