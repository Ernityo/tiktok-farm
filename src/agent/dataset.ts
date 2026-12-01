// One line of decisions.jsonl per video, as a self-contained dataset row:
// the full-resolution frame the decision was made on, everything the code
// read off it (OCR, template matches, pixel checks), how the decision was
// made (the model's exact request and reply, or the code rule), what was
// done and what could be seen of the result. Schema: docs/dataset.md.
//
// The fields of the original log line (caption, plan, timed, watched,
// liked, swipe, spans, model, modelMs, auto, ...) stay at the top level as
// they were; the row adds the sections below.

import type { ModelRequestRecord } from './model.js';
import type { ModelImageParams } from './model-images.js';
import type { FrameEvidence, OcrPassRecord, PixelCheckRecord, TemplateMatchRecord } from './evidence.js';
import type { AgentPlan } from './plan.js';
import type { PhoneEyesKind } from '../devices/phone.js';
import { imageExtension } from '../devices/screen-capture.js';

export const DATASET_SCHEMA_VERSION = 2;

export interface FrameRecord {
    /** In the run folder: NNNN.jpg (an MJPEG frame) or NNNN.png (a lossless screenshot), the bytes as captured. */
    file: string;
    format: 'jpeg' | 'png';
    width: number;
    height: number;
    bytes: number;
    /** Points → frame pixels (taps are in points, everything read off the frame in pixels). */
    scale: number;
    /**
     * Where the frame came from: 'mjpeg' (a WDA stream frame), 'screenshot' (a WDA phone's lossless
     * fallback), 'dvt' (a DVT PNG: BLE phones, WDA phones with eyes "dvt") or 'coredevice' (a PNG from the
     * CoreDevice helper). Rows written before 2026-12-01 only have 'mjpeg' or 'screenshot'.
     */
    source: FrameSource;
    grabMs: number;
    capturedAt: string;
}

export const FRAME_SOURCES = ['mjpeg', 'screenshot', 'dvt', 'coredevice'] as const;
export type FrameSource = typeof FRAME_SOURCES[number];

/** The source of a frame, from its format and the phone's eyes (`eyes` unset: a WDA phone, as before). */
export function frameSource(extension: 'jpg' | 'png', eyes: PhoneEyesKind = 'wda'): FrameSource {
    // Only WDA's stream hands out a JPEG.
    if (extension === 'jpg') return 'mjpeg';
    return eyes === 'dvt' ? 'dvt' : eyes === 'helper' ? 'coredevice' : 'screenshot';
}

/** The frame's file name and description; `stem` is the video's number (0001). `eyes`: the phone's eyes kind. */
export function frameRecord(
    frame: Buffer, stem: string, info: { width: number; height: number; scale: number; grabMs: number; capturedAt: number; eyes?: PhoneEyesKind },
): FrameRecord {
    const extension = imageExtension(frame);
    return {
        file: `${stem}.${extension}`,
        format: extension === 'jpg' ? 'jpeg' : 'png',
        width: info.width,
        height: info.height,
        bytes: frame.length,
        scale: info.scale,
        source: frameSource(extension, info.eyes),
        grabMs: info.grabMs,
        capturedAt: new Date(info.capturedAt).toISOString(),
    };
}

/** What the session concluded from the frame, with what it was concluded from. */
export interface ChecksRecord {
    ad: {
        isAd: boolean;
        /** The caption OCR's ad label ("Publicité", "Sponsorisé"), when it saw one. */
        captionLabel?: string;
        /** The app's own check (Instagram: "Sponsorisée" in the caption band). */
        adapter: boolean;
        /** The stricter second pass, run while the model thought (TikTok). */
        strict: boolean;
    };
    /** Caption matched SHOP_POST (TikTok Shop / paid commission). */
    shop: boolean;
    /** Why the code skipped it without the model ('ad', 'shop', 'card', 'foreign'). */
    autoSkip?: string;
    /** The feed's like/comment column wasn't found on the frame. */
    noControls?: boolean;
    reelId?: string;
    /** The verification phrase the whole-screen OCR found, or null. */
    verification: string | null;
    /** One-off app screens got past before this video (e.g. TikTok's ads choice); never counted as videos or ads. */
    handledScreens?: HandledScreenRecord[];
}

/** A one-off app screen (consent prompt) the session tapped past, see passAppScreens in session.ts. */
export interface HandledScreenRecord {
    /** e.g. 'tiktok-ads-choice'. */
    screen: string;
    /** The option chosen, e.g. 'Pubs génériques'. */
    choice: string;
    /** The frame that showed it, kept in the run folder (NNNN-screen-<screen>.jpg). */
    file: string;
    /** What was tapped (points), and the OCR word it came from ([x, y, w, h] in frame pixels). */
    target: { x: number; y: number; box?: [number, number, number, number] };
    /** Where each tap landed (points): a second one only when the first didn't take. */
    taps: Array<{ x: number; y: number }>;
    /** From the frame showing it to the frame confirming it was gone. */
    ms: number;
}

export type DecisionRecord =
    | {
        by: 'model';
        /** The call started on the frame, before the OCR and checks were done (src/agent/loop.ts). */
        early: boolean;
        /** Errors of failed attempts before the one that answered. */
        failedAttempts?: string[];
        request?: ModelRequestRecord;
        /** The reply text, as received. */
        response?: string;
        /** The plan read from it, before the session's caps (the top-level `plan` is what was carried out). */
        modelPlan: AgentPlan;
        foreign?: true;
        /** A model skip watched briefly to break a skip streak (warm-up). */
        unskipped?: true;
    }
    | { by: 'rule'; rule: string }
    | { by: 'model-error'; error: string; failedAttempts?: string[]; request?: ModelRequestRecord; response?: string }
    /** Claude decided through the MCP tools: what it was shown (images by reference) and its answer. */
    | { by: 'mcp'; shown: Array<{ type: 'image'; image: 'screen' } | { type: 'text'; text: string }>; reply: Record<string, unknown> };

export interface TapRecord {
    kind: 'like' | 'save';
    /** ms since the video arrived. */
    atMs: number;
    /** The button found right before the tap (points) and whether it was already on; null when not found. */
    target: { x: number; y: number; on: boolean } | null;
    /** Where the finger landed (points), when it tapped. */
    point?: { x: number; y: number };
    result: 'tapped' | 'already-on' | 'not-found';
}

export interface ActionsRecord {
    watch: { plannedMs: number; actualMs: number; by: string };
    /** Progress bar readings while watching: [ms since arrival, share played]. */
    progress?: Array<[number, number]>;
    taps?: TapRecord[];
}

export interface OutcomeRecord {
    /** Like state on the first frame read after the like tap (a later control lookup or progress reading); absent when none was read. */
    likedAfterTap?: boolean;
    savedAfterTap?: boolean;
}

export interface ArrivalRecord {
    /** A swipe brought this video in (not the first video, a search detour or the app moving on by itself). */
    afterSwipe: boolean;
    /** The frame differs from the video swiped away (caption / reel id): the previous swipe worked. */
    feedMoved?: boolean;
}

export interface DatasetParts {
    frame: FrameRecord;
    modelInput: ModelImageParams;
    evidence: FrameEvidence;
    checks: ChecksRecord;
    decision?: DecisionRecord;
    actions: ActionsRecord;
    outcome: OutcomeRecord;
    arrival: ArrivalRecord;
}

export interface DatasetSections {
    schemaVersion: number;
    frame: FrameRecord;
    modelInput: ModelImageParams;
    ocr: OcrPassRecord[];
    templates: TemplateMatchRecord[];
    pixels: PixelCheckRecord[];
    checks: ChecksRecord;
    decision?: DecisionRecord;
    actions: ActionsRecord;
    outcome: OutcomeRecord;
    arrival: ArrivalRecord;
}

/** The row: `schemaVersion` first, the original log fields, then the dataset sections. */
export function datasetRow(line: Record<string, unknown>, parts: DatasetParts): Record<string, unknown> {
    const { evidence, ...rest } = parts;
    const sections: DatasetSections = {
        schemaVersion: DATASET_SCHEMA_VERSION,
        frame: rest.frame,
        modelInput: rest.modelInput,
        ocr: evidence.ocr,
        templates: evidence.templates,
        pixels: evidence.pixels,
        checks: rest.checks,
        ...(rest.decision ? { decision: rest.decision } : {}),
        actions: rest.actions,
        outcome: rest.outcome,
        arrival: rest.arrival,
    };
    const { schemaVersion, ...after } = sections;
    return { schemaVersion, ...line, ...after };
}
