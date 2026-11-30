// Visual cursor locator for the BLE HID backend (docs/control-hardening-and-ble-plan.md, step 2.4).
//
// Dead reckoning drifts (~15 pt after a homing + ~10 planned moves on the iPhone 11 Pro Max), so whenever the
// caller grabs a CoreDevice screenshot for UI state anyway, this module finds the AssistiveTouch pointer in it
// and re-syncs the estimate: no extra pointer movement, no in-app edge homing.
//
// What the pointer looks like (measured on the iPhone 11 Pro Max, iOS 27, 3x, stock pointer):
// - Only the CoreDevice screen-capture service draws it. DVT screenshots never contain it.
// - A flat translucent disc, 58 px (19.3 pt) across at 3x, with a sharp (1-2 px) edge and no rim. Fitting
//   obs = (1 - a) * bg + a * G per channel on the real frame gives G ~ 0 and a ~ 0.028: it darkens whatever is
//   under it by ~2.8 % (5-6 levels on a light background), the same relative amount all the way round.
//   On near-black content (< ~50 levels) the shift is under one level and the pointer is invisible: locate
//   returns null there and the tracker keeps dead reckoning.
// - iOS can auto-hide it after a few idle seconds (Accessibility > Pointer Control > Automatically Hide
//   Pointer): turn that off on BLE phones. A coloured border (Pointer Control > Color + Border Width) makes it
//   far easier to see; set `border` and a ring detector runs first.
//
// Detection: circular edge-step test on a ring (a matched filter for "flat translucent disc of radius r")
// ---------------------------------------------------------------------------------------------------
// For a candidate center and radius, take 32 angles round the circle; at each, sample the radial profile at
// r -/+ 1.4 px (the step) and r -/+ 3.4 px (the flanks), at ~1.5 working px per point. Per angle:
// - edge = P(r+1.4) - P(r-1.4) minus the local linear ramp seen on the flanks (video and gradients);
// - an angle crossed by opaque structure (text, UI edges: |step| > 20 levels or > 16 %) is set aside;
// - relative step = edge / brightness: the overlay's alpha, ~0.028, independent of the background.
// Over the remaining angles (>= 50 % of the ring): the median relative step must be in [1.4 %, 8 %] with the
// expected polarity (dark), >= 50 % of the whole ring and >= 75 % of the unobstructed angles must agree, the
// median must be statistically clear of the per-angle noise (pooling 32 angles is what makes grainy video
// work), and the two flanks must not bend consistently (blobs, text shadows and shadow halos bend; a sharp
// disc edge does not). Opaque round UI fails the relative-step bounds; rings and discs of other sizes miss
// the band (radii tried: 0.9 / 1 / 1.1 x radiusPt).
// The search runs on every pixel of an ROI around the predicted position first (36 pt half-size, covering the
// ~15-20 pt drift seen on hardware), then on a 2-px grid over the whole frame; a full-frame hit far from the
// prediction needs a higher confidence. ~130 ms full frame on a Home screen, a few hundred on grainy video.
//
// With a pointer-free reference of the same moment (a DVT grab back to back on a static screen), the
// reference's profile is subtracted angle by angle, so static structure cancels and only the overlay's edge
// remains. Without one, single-frame detection is the default because video changes between grabs.
// Considered and not used: pixel template correlation (dominated by the background at a 3 % shift), frame
// differencing as the primary (fails on video), saturation drop (a black overlay scales RGB together, so
// saturation does not change).

import sharp from 'sharp';

import type { Point } from '../humanize.js';
import {
    planPointerMove,
    type BleCalibration,
    type PointerMoveOptions,
    type PointerPlan,
} from './pointer-planner.js';

// ---- images

/** Single-channel luminance image (0..255). */
export interface GrayImage {
    width: number;
    height: number;
    data: Float32Array;
}

/** Decode a PNG/JPEG (any channels) into luminance. */
export async function decodeGray(image: Buffer): Promise<GrayImage> {
    const { data, info } = await sharp(image).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    return rgbToGray(data, info.width, info.height, info.channels);
}

export function rgbToGray(data: Uint8Array, width: number, height: number, channels: number): GrayImage {
    const out = new Float32Array(width * height);
    if (channels < 3) {
        for (let i = 0; i < out.length; i += 1) out[i] = data[i * channels]!;
    } else {
        for (let i = 0, j = 0; i < out.length; i += 1, j += channels) {
            out[i] = 0.299 * data[j]! + 0.587 * data[j + 1]! + 0.114 * data[j + 2]!;
        }
    }
    return { width, height, data: out };
}

/** Decoded colour frame (3 channels, sRGB). */
export interface RgbImage {
    width: number;
    height: number;
    data: Uint8Array;
}

export async function decodeRgb(image: Buffer): Promise<RgbImage> {
    const { data, info } = await sharp(image).removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
    if (info.channels !== 3) return { width: info.width, height: info.height, data: expandToRgb(data, info.channels) };
    return { width: info.width, height: info.height, data };
}

function expandToRgb(data: Uint8Array, channels: number): Uint8Array {
    const n = data.length / channels;
    const out = new Uint8Array(n * 3);
    for (let i = 0; i < n; i += 1) {
        const v = data[i * channels]!;
        out[i * 3] = v;
        out[i * 3 + 1] = channels >= 3 ? data[i * channels + 1]! : v;
        out[i * 3 + 2] = channels >= 3 ? data[i * channels + 2]! : v;
    }
    return out;
}

/** Box-downscale by an integer factor (averaging keeps the faint step and lowers noise). */
export function downscaleGray(image: GrayImage, factor: number): GrayImage {
    if (factor <= 1) return image;
    const width = Math.floor(image.width / factor);
    const height = Math.floor(image.height / factor);
    const out = new Float32Array(width * height);
    const area = factor * factor;
    for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
            let sum = 0;
            for (let dy = 0; dy < factor; dy += 1) {
                const row = (y * factor + dy) * image.width + x * factor;
                for (let dx = 0; dx < factor; dx += 1) sum += image.data[row + dx]!;
            }
            out[y * width + x] = sum / area;
        }
    }
    return { width, height, data: out };
}

function sample(image: GrayImage, x: number, y: number): number {
    // Bilinear; caller guarantees 0 <= x < width - 1, 0 <= y < height - 1.
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    const i = y0 * image.width + x0;
    const d = image.data;
    const top = d[i]! + (d[i + 1]! - d[i]!) * fx;
    const bottom = d[i + image.width]! + (d[i + image.width + 1]! - d[i + image.width]!) * fx;
    return top + (bottom - top) * fy;
}

// ---- locator

/** 'dark': the disc darkens what is under it (measured default pointer); 'light': brightens; 'any': either. */
export type PointerPolarity = 'dark' | 'light' | 'any';

export interface PointerLocatorOptions {
    /** Screen width in points; the frame's px-per-pt is width / this (414 on the iPhone 11 Pro Max). */
    screenWidthPt?: number;
    /** Override px per point (crops and test fixtures, where the width is not the screen width). */
    pxPerPt?: number;
    /** Where the image's (0, 0) pixel sits on the screen, in points (crops). Default (0, 0). */
    originPt?: Point;
    /** Pointer disc radius in points (AssistiveTouch default size: ~9.7 pt). */
    radiusPt?: number;
    /** Radii tried, as multiples of radiusPt. */
    radiusScales?: readonly number[];
    /** ROI half-size around the prediction, points. Covers ~20 pt dead-reckoning drift with margin. */
    roiRadiusPt?: number;
    /** Search the whole frame when the ROI has no hit (default true). */
    fullFrameFallback?: boolean;
    /** Minimum confidence for a hit. */
    minConfidence?: number;
    /** Minimum confidence for a full-frame hit farther than maxJumpPt from the prediction. */
    minFarConfidence?: number;
    /** Distance from the prediction beyond which a hit counts as "far". */
    maxJumpPt?: number;
    polarity?: PointerPolarity;
    /** Relative step across the edge (|out - in| / out) of the pointer: ~2.8 % for the default pointer. */
    minRelStep?: number;
    maxRelStep?: number;
    /** Noise floor: smallest absolute step (levels) that counts. */
    minStep?: number;
    /** Absolute step (levels) above which an angle is opaque structure (text, UI edges), not the pointer. */
    structureStep?: number;
    /** Fraction of the ring that must show the pointer's edge (the rest may be hidden by structure). */
    minAgreement?: number;
    /** Pointer-free frame of the same screen (same size): its edge profile is subtracted. */
    reference?: GrayImage;
    /** A coloured pointer border set on the phone (Accessibility > Pointer Control > Color / Border Width).
     * When set and a colour frame is available, a ring detector runs first (fast, high contrast). */
    border?: PointerBorder;
}

export interface PointerBorder {
    /** Border colour, sRGB 0..255 (e.g. iOS red ~ [255, 59, 48]). */
    color: readonly [number, number, number];
    /** Border width in points (outer edge at radiusPt). Default 2. */
    widthPt?: number;
    /** Max RGB distance counted as the border colour. Default 70. */
    tolerance?: number;
}

export interface PointerDetection {
    /** Disc center on the screen, points. */
    x: number;
    y: number;
    /** 0..1. */
    confidence: number;
    /** Detected radius, points. */
    radiusPt: number;
    /** Median relative step (out - in) / out: > 0 = disc darker than the background. */
    relStep: number;
    /** Fraction of the ring showing the pointer's edge. */
    agreement: number;
    source: 'roi' | 'full' | 'border';
}

const DEFAULTS = {
    screenWidthPt: 414,
    radiusPt: 9.7,
    radiusScales: [0.9, 1, 1.1] as readonly number[],
    roiRadiusPt: 36,
    fullFrameFallback: true,
    minConfidence: 0.5,
    minFarConfidence: 0.7,
    maxJumpPt: 60,
    polarity: 'dark' as PointerPolarity,
    minRelStep: 0.014,
    maxRelStep: 0.08,
    minStep: 1,
    structureStep: 20,
    minAgreement: 0.5,
};

/** Working resolution: ~1.5 px per point is enough (the disc is ~29 px across) and keeps the search cheap. */
const WORK_PX_PER_PT = 1.5;
const ANGLES = 32;
const QUICK_ANGLES = 8;
/** Grid step (working px) of the full-frame search; the ROI search uses every pixel. */
const FULL_FRAME_STEP = 2;
/** Radial sample offsets from the edge (working px). The edge itself is ~1 working px wide. */
const NEAR = 1.4;
const FAR = 3.4;

interface Ring {
    ux: Float32Array;
    uy: Float32Array;
    r: number;
}

function ring(r: number, angles: number, phase = 0): Ring {
    const ux = new Float32Array(angles);
    const uy = new Float32Array(angles);
    for (let k = 0; k < angles; k += 1) {
        const a = phase + (2 * Math.PI * k) / angles;
        ux[k] = Math.cos(a);
        uy[k] = Math.sin(a);
    }
    return { ux, uy, r };
}

interface Thresholds {
    polarity: PointerPolarity;
    minRelStep: number;
    maxRelStep: number;
    minStep: number;
    structureStep: number;
    minAgreement: number;
}

interface AngleStep {
    /** P(r + NEAR) - P(r - NEAR) minus the local linear ramp: the step across the edge. */
    edge: number;
    /** Change along each flank (just inside / just outside the edge). ~0 for a flat translucent disc. */
    slopeIn: number;
    slopeOut: number;
    /** Brightness just outside. */
    level: number;
}

/** Radial profile at one angle: samples at r -/+ NEAR and r -/+ FAR. */
function angleStep(img: GrayImage, cx: number, cy: number, r: number, ux: number, uy: number): AngleStep | null {
    const xo = cx + ux * (r + FAR);
    const yo = cy + uy * (r + FAR);
    const xi = cx + ux * (r - FAR);
    const yi = cy + uy * (r - FAR);
    if (xo < 0 || yo < 0 || xo >= img.width - 1 || yo >= img.height - 1) return null;
    if (xi < 1 || yi < 1 || xi >= img.width - 2 || yi >= img.height - 2) return null;
    if (xo < 1 || yo < 1 || xo >= img.width - 2 || yo >= img.height - 2) return null;
    const farOut = sample(img, xo, yo);
    const farIn = sample(img, xi, yi);
    // The near samples carry the step: average 3 points along the tangent (-1, 0, +1 px) to pool grain.
    const xno = cx + ux * (r + NEAR);
    const yno = cy + uy * (r + NEAR);
    const xni = cx + ux * (r - NEAR);
    const yni = cy + uy * (r - NEAR);
    const nearOut = (sample(img, xno, yno) + sample(img, xno - uy, yno + ux) + sample(img, xno + uy, yno - ux)) / 3;
    const nearIn = (sample(img, xni, yni) + sample(img, xni - uy, yni + ux) + sample(img, xni + uy, yni - ux)) / 3;
    const slopeIn = nearIn - farIn;
    const slopeOut = farOut - nearOut;
    // Remove the local linear ramp (video, gradients): the flanks span FAR - NEAR, the edge 2 * NEAR.
    const ramp = ((slopeIn + slopeOut) / 2) * ((2 * NEAR) / (FAR - NEAR));
    return { edge: nearOut - nearIn - ramp, slopeIn, slopeOut, level: nearOut };
}

/** angleStep() on the frame, minus the same profile on a pointer-free reference (static structure cancels). */
function angleStepRef(img: GrayImage, ref: GrayImage | undefined, cx: number, cy: number, r: number, ux: number, uy: number): AngleStep | null {
    const a = angleStep(img, cx, cy, r, ux, uy);
    if (!a || !ref) return a;
    const b = angleStep(ref, cx, cy, r, ux, uy);
    if (!b) return a;
    return { edge: a.edge - b.edge, slopeIn: a.slopeIn - b.slopeIn, slopeOut: a.slopeOut - b.slopeOut, level: a.level };
}

/** Strong opaque structure (text, a UI edge) crossing the ring at this angle: says nothing either way. */
function isStructure(a: AngleStep, t: Thresholds): boolean {
    const ae = Math.abs(a.edge);
    return (
        ae > t.structureStep ||
        Math.abs(a.slopeIn) > t.structureStep ||
        Math.abs(a.slopeOut) > t.structureStep ||
        ae / Math.max(a.level, 16) > t.maxRelStep * 2
    );
}

function median(values: number[]): number {
    const s = [...values].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

function clamp01(v: number): number {
    return v < 0 ? 0 : v > 1 ? 1 : v;
}

interface Prefilter {
    /** Pixel offsets (working image, row-major) of the inner / outer sample per angle. */
    inner: Int32Array;
    outer: Int32Array;
    /** Reach in px (bounds check). */
    reach: number;
}

/** Radius-agnostic pre-test: inner samples inside the smallest radius tried, outer outside the largest, so the
 * pointer's edge lies between them for every radius and for a center off by ~1 px. */
function prefilter(width: number, radii: number[]): Prefilter {
    const rIn = Math.min(...radii) - NEAR - 0.5;
    const rOut = Math.max(...radii) + NEAR + 0.5;
    const inner = new Int32Array(QUICK_ANGLES);
    const outer = new Int32Array(QUICK_ANGLES);
    for (let k = 0; k < QUICK_ANGLES; k += 1) {
        const a = (2 * Math.PI * k) / QUICK_ANGLES;
        inner[k] = Math.round(Math.sin(a) * rIn) * width + Math.round(Math.cos(a) * rIn);
        outer[k] = Math.round(Math.sin(a) * rOut) * width + Math.round(Math.cos(a) * rOut);
    }
    return { inner, outer, reach: Math.ceil(rOut) + 1 };
}

/** Nearest-pixel test, no allocation: at least half of 8 angles step the right way by a plausible relative size. */
function prefilterPass(img: GrayImage, ref: GrayImage | undefined, x: number, y: number, pf: Prefilter, t: Thresholds): boolean {
    if (x < pf.reach || y < pf.reach || x >= img.width - pf.reach || y >= img.height - pf.reach) return true; // let the full test decide
    const c = y * img.width + x;
    const d = img.data;
    const lo = t.minRelStep * 0.5;
    const hi = t.maxRelStep * 2;
    let dark = 0;
    let light = 0;
    for (let k = 0; k < QUICK_ANGLES; k += 1) {
        const out = d[c + pf.outer[k]!]!;
        let edge = out - d[c + pf.inner[k]!]!;
        if (ref) edge -= ref.data[c + pf.outer[k]!]! - ref.data[c + pf.inner[k]!]!;
        const rel = edge / (out > 16 ? out : 16);
        if (rel >= lo && rel <= hi && edge >= t.minStep * 0.5) dark += 1;
        else if (-rel >= lo && -rel <= hi && -edge >= t.minStep * 0.5) light += 1;
        if (k >= 4 && dark + (QUICK_ANGLES - 1 - k) < 4 && light + (QUICK_ANGLES - 1 - k) < 4) return false;
    }
    return (t.polarity !== 'light' && dark >= 4) || (t.polarity !== 'dark' && light >= 4);
}

/** Quick reject on 8 angles: at least half must step the expected way by a plausible amount, few the other way. */
function quickPass(img: GrayImage, ref: GrayImage | undefined, cx: number, cy: number, quick: Ring, t: Thresholds): boolean {
    let dark = 0;
    let light = 0;
    const need = QUICK_ANGLES / 2;
    const lo = t.minRelStep * 0.4;
    const wantDark = t.polarity !== 'light';
    const wantLight = t.polarity !== 'dark';
    for (let k = 0; k < QUICK_ANGLES; k += 1) {
        const a = angleStepRef(img, ref, cx, cy, quick.r, quick.ux[k]!, quick.uy[k]!);
        if (a && !isStructure(a, t)) {
            const rel = a.edge / Math.max(a.level, 16);
            if (rel >= lo) dark += 1;
            else if (rel <= -lo) light += 1;
        }
        const left = QUICK_ANGLES - 1 - k;
        if ((!wantDark || dark + left < need) && (!wantLight || light + left < need)) return false;
    }
    return (wantDark && dark >= need && light <= 2) || (wantLight && light >= need && dark <= 2);
}

interface Score {
    cx: number;
    cy: number;
    r: number;
    agreement: number;
    relStep: number;
    confidence: number;
    /** Ranking value: confidence, slightly penalized by distance from the prediction. */
    rank: number;
}

/**
 * Score a center/radius on 32 angles. Angles crossed by opaque structure are set aside; on the rest the
 * relative step (ramp-corrected edge / brightness) must be the pointer's: median in [minRelStep, maxRelStep]
 * with the expected polarity, most angles agreeing, statistically clear of the per-angle noise (so grainy video
 * still works by pooling the ring), and no consistent bend across the edge (blobs and shadow halos bend).
 */
function fullScore(img: GrayImage, ref: GrayImage | undefined, cx: number, cy: number, full: Ring, t: Thresholds): Score | null {
    let n = 0;
    const rels: number[] = [];
    const curvs: number[] = [];
    const levels: number[] = [];
    for (let k = 0; k < ANGLES; k += 1) {
        const a = angleStepRef(img, ref, cx, cy, full.r, full.ux[k]!, full.uy[k]!);
        if (!a) continue;
        n += 1;
        if (isStructure(a, t)) continue;
        const level = Math.max(a.level, 16);
        rels.push(a.edge / level);
        curvs.push((a.slopeIn - a.slopeOut) / level);
        levels.push(level);
    }
    // A pointer mostly off-screen is not trusted (rounded corners, edges); nor one mostly hidden by structure.
    if (n < ANGLES * 0.7 || rels.length < n * 0.5) return null;
    const m = median(rels);
    if (t.polarity === 'dark' ? m <= 0 : t.polarity === 'light' ? m >= 0 : false) return null;
    const am = Math.abs(m);
    if (am < t.minRelStep || am > t.maxRelStep) return null;
    if (am * median(levels) < t.minStep) return null;
    const sigma = 1.4826 * median(rels.map((v) => Math.abs(v - m)));
    if (sigma > 0.8 * am) return null;
    const z = (am * Math.sqrt(rels.length)) / (1.25 * Math.max(sigma, 0.002));
    if (z < 6) return null;
    if (Math.abs(median(curvs)) > 0.35 * am + 0.002) return null;
    const agreeing = rels.filter((v) => v * Math.sign(m) >= 0.35 * am).length;
    const agreement = agreeing / n;
    const clean = agreeing / rels.length;
    if (agreement < t.minAgreement || clean < 0.75) return null;
    const confidence = clamp01(0.3 * clamp01((agreement - 0.4) / 0.5) + 0.3 * clamp01((clean - 0.75) / 0.25) + 0.4 * clamp01((z - 6) / 14));
    return { cx, cy, r: full.r, agreement, relStep: m, confidence, rank: confidence };
}

interface Prepared {
    work: GrayImage;
    ref?: GrayImage;
    /** Working px per point. */
    wpp: number;
    origin: Point;
}

function prepare(image: GrayImage, options: PointerLocatorOptions): Prepared {
    const pxPerPt = options.pxPerPt ?? image.width / (options.screenWidthPt ?? DEFAULTS.screenWidthPt);
    const factor = Math.max(1, Math.floor(pxPerPt / WORK_PX_PER_PT));
    const work = downscaleGray(image, factor);
    let ref: GrayImage | undefined;
    if (options.reference) {
        if (options.reference.width !== image.width || options.reference.height !== image.height) {
            throw new Error(`reference frame is ${options.reference.width}x${options.reference.height}, frame is ${image.width}x${image.height}`);
        }
        ref = downscaleGray(options.reference, factor);
    }
    return { work, ref, wpp: pxPerPt / factor, origin: options.originPt ?? { x: 0, y: 0 } };
}

/**
 * Best candidate in a working-pixel rectangle: every grid point and radius gets the 8-angle quick test, the
 * survivors the full 32-angle score; the best is refined on a 0.5 px grid (center and radius) and then
 * centered on the plateau of equally good fits.
 */
function searchRect(p: Prepared, rect: { x0: number; y0: number; x1: number; y1: number }, radii: number[], t: Thresholds, prior: { x: number; y: number } | null, step: number): Score | null {
    const { work, ref } = p;
    let best: Score | null = null;
    const consider = (s: Score | null) => {
        if (!s) return;
        // Among comparable fits, prefer the one nearer the prediction (~0.06 per 30 pt).
        if (prior) s.rank = s.confidence - (0.002 * Math.hypot(s.cx - prior.x, s.cy - prior.y)) / p.wpp;
        if (!best || s.rank > best.rank) best = s;
    };
    const xa = Math.max(0, Math.ceil(rect.x0));
    const ya = Math.max(0, Math.ceil(rect.y0));
    const xb = Math.min(Math.floor(rect.x1), work.width - 1);
    const yb = Math.min(Math.floor(rect.y1), work.height - 1);
    const quick = radii.map((r) => ring(r, QUICK_ANGLES, Math.PI / QUICK_ANGLES));
    const full = radii.map((r) => ring(r, ANGLES));
    const pf = prefilter(work.width, radii);
    for (let y = ya; y <= yb; y += step) {
        for (let x = xa; x <= xb; x += step) {
            if (!prefilterPass(work, ref, x, y, pf, t)) continue;
            for (let i = 0; i < radii.length; i += 1) {
                if (quickPass(work, ref, x, y, quick[i]!, t)) consider(fullScore(work, ref, x, y, full[i]!, t));
            }
        }
    }
    if (!best) return null;
    const coarse: Score = best;
    for (let dr = -1; dr <= 1; dr += 0.5) {
        const fr = ring(coarse.r + dr, ANGLES);
        for (let dy = -step; dy <= step; dy += 0.5) {
            for (let dx = -step; dx <= step; dx += 0.5) consider(fullScore(work, ref, coarse.cx + dx, coarse.cy + dy, fr, t));
        }
    }
    return plateauCenter(p, best, t);
}

/** The score is flat over a small plateau of centers (the edge sits anywhere between the two near samples):
 * return the weighted middle of the near-best fits instead of a corner of it. */
function plateauCenter(p: Prepared, best: Score, t: Thresholds): Score {
    const fr = ring(best.r, ANGLES);
    const cand: { x: number; y: number; m: number }[] = [];
    let top = 0;
    for (let dy = -1.5; dy <= 1.5; dy += 0.25) {
        for (let dx = -1.5; dx <= 1.5; dx += 0.25) {
            const s = fullScore(p.work, p.ref, best.cx + dx, best.cy + dy, fr, t);
            if (!s) continue;
            const m = s.agreement * Math.abs(s.relStep);
            cand.push({ x: best.cx + dx, y: best.cy + dy, m });
            top = Math.max(top, m);
        }
    }
    const near = cand.filter((c) => c.m >= top * 0.95);
    if (near.length === 0) return best;
    const w = near.reduce((acc, c) => acc + c.m, 0);
    const cx = near.reduce((acc, c) => acc + c.x * c.m, 0) / w;
    const cy = near.reduce((acc, c) => acc + c.y * c.m, 0) / w;
    const s = fullScore(p.work, p.ref, cx, cy, fr, t);
    return s ? { ...s, rank: best.rank } : best;
}

function toDetection(p: Prepared, s: Score, source: 'roi' | 'full'): PointerDetection {
    return {
        // Working pixel i covers image [i, i + 1) * factor: its center is i + 0.5.
        x: p.origin.x + (s.cx + 0.5) / p.wpp,
        y: p.origin.y + (s.cy + 0.5) / p.wpp,
        confidence: s.confidence,
        radiusPt: s.r / p.wpp,
        relStep: s.relStep,
        agreement: s.agreement,
        source,
    };
}

/**
 * Find the AssistiveTouch pointer in a CoreDevice frame. `predicted` (screen points) focuses the search on an
 * ROI; without it, or when the ROI misses, the whole frame is searched (unless fullFrameFallback is false).
 * Returns null when no translucent disc of the pointer's size is found (also on DVT frames, which never draw it).
 */
export function locatePointer(image: GrayImage, predicted: Point | null, options: PointerLocatorOptions = {}): PointerDetection | null {
    const o = { ...DEFAULTS, ...options };
    const p = prepare(image, options);
    const t: Thresholds = {
        polarity: o.polarity,
        minRelStep: o.minRelStep,
        maxRelStep: o.maxRelStep,
        minStep: o.minStep,
        structureStep: o.structureStep,
        minAgreement: o.minAgreement,
    };
    const radii = o.radiusScales.map((s) => o.radiusPt * p.wpp * s);
    const prior = predicted ? { x: (predicted.x - p.origin.x) * p.wpp - 0.5, y: (predicted.y - p.origin.y) * p.wpp - 0.5 } : null;
    if (prior) {
        const half = o.roiRadiusPt * p.wpp;
        const hit = searchRect(p, { x0: prior.x - half, y0: prior.y - half, x1: prior.x + half, y1: prior.y + half }, radii, t, prior, 1);
        if (hit && hit.confidence >= o.minConfidence) return toDetection(p, hit, 'roi');
        if (!o.fullFrameFallback) return null;
    }
    const hit = searchRect(p, { x0: 0, y0: 0, x1: p.work.width - 1, y1: p.work.height - 1 }, radii, t, null, FULL_FRAME_STEP);
    if (!hit) return null;
    const det = toDetection(p, hit, 'full');
    // Without a prediction there is nothing to jump from; the caller (CursorTracker) applies its own bar.
    const far = predicted !== null && Math.hypot(det.x - predicted.x, det.y - predicted.y) > o.maxJumpPt;
    if (det.confidence < (far ? o.minFarConfidence : o.minConfidence)) return null;
    return det;
}

// ---- coloured border (optional fast path)

/**
 * RGB distance from the border colour that still counts as border. The ring is drawn opaque (CoreDevice frames are
 * lossless: the 11 Pro Max's ring reads exactly (175, 34, 12)), so this only needs to absorb anti-aliasing. It was
 * 70, which let the pointer's own darkened interior over a red icon ((144, 58, 56), distance 59) count as "filled"
 * and the ring was rejected as a badge.
 */
/**
 * Sub-pixel center of an opaque coloured ring near `start` (image pixels, pixel centers at +0.5): along 96 rays,
 * the first and last border-coloured samples (0.5 px steps) give the ring's inner and outer edge; their midpoints
 * are fitted with a least-squares circle (Kasa). Rays that leave the image or don't cross the ring are skipped, so a
 * ring cut by the screen edge is still centred correctly. Two passes. Null when fewer than 24 rays cross the ring.
 */
export function refineRingCenter(rgb: RgbImage, start: Point, midRadiusPx: number, halfWidthPx: number, color: readonly [number, number, number] | readonly number[], tolerance: number): Point | null {
    const [cr, cg, cb] = color as [number, number, number];
    const inside = (x: number, y: number): boolean | null => {
        const ix = Math.floor(x);
        const iy = Math.floor(y);
        if (ix < 0 || iy < 0 || ix >= rgb.width || iy >= rgb.height) return null;
        const i = (iy * rgb.width + ix) * 3;
        return Math.hypot(rgb.data[i]! - cr, rgb.data[i + 1]! - cg, rgb.data[i + 2]! - cb) <= tolerance;
    };
    let center = { ...start };
    const rays = 96;
    const step = 0.5;
    for (let pass = 0; pass < 2; pass += 1) {
        const pts: Point[] = [];
        const r0 = Math.max(1, midRadiusPx - halfWidthPx - 8);
        const r1 = midRadiusPx + halfWidthPx + 8;
        for (let k = 0; k < rays; k += 1) {
            const a = (2 * Math.PI * k) / rays;
            const ux = Math.cos(a);
            const uy = Math.sin(a);
            let first = -1;
            let last = -1;
            let off = false;
            for (let r = r0; r <= r1; r += step) {
                const hit = inside(center.x + ux * r, center.y + uy * r);
                if (hit === null) { off = true; break; }
                if (hit) { if (first < 0) first = r; last = r; }
            }
            if (off || first < 0 || first <= r0 || last >= r1 - step) continue;
            const width = last - first;
            if (width < halfWidthPx || width > 3 * halfWidthPx + 4) continue;
            const r = (first + last) / 2;
            pts.push({ x: center.x + ux * r, y: center.y + uy * r });
        }
        if (pts.length < 24) return pass === 0 ? null : center;
        // Kasa fit: x^2 + y^2 + D x + E y + F = 0 (coordinates relative to the current center for conditioning).
        let sxx = 0, sxy = 0, syy = 0, sx = 0, sy = 0, sz = 0, sxz = 0, syz = 0;
        const n = pts.length;
        for (const p of pts) {
            const x = p.x - center.x;
            const y = p.y - center.y;
            const z = x * x + y * y;
            sxx += x * x; sxy += x * y; syy += y * y; sx += x; sy += y; sz += z; sxz += x * z; syz += y * z;
        }
        // Normal equations for [D, E, F]: [[sxx, sxy, sx], [sxy, syy, sy], [sx, sy, n]] * [D E F] = -[sxz, syz, sz].
        const m = [[sxx, sxy, sx], [sxy, syy, sy], [sx, sy, n]];
        const b = [-sxz, -syz, -sz];
        const det3 = (a: number[][]) => a[0]![0]! * (a[1]![1]! * a[2]![2]! - a[1]![2]! * a[2]![1]!)
            - a[0]![1]! * (a[1]![0]! * a[2]![2]! - a[1]![2]! * a[2]![0]!)
            + a[0]![2]! * (a[1]![0]! * a[2]![1]! - a[1]![1]! * a[2]![0]!);
        const d = det3(m);
        if (!Number.isFinite(d) || Math.abs(d) < 1e-9) return pass === 0 ? null : center;
        const col = (c: number) => m.map((row, i) => row.map((v, j) => (j === c ? b[i]! : v)));
        const D = det3(col(0)) / d;
        const E = det3(col(1)) / d;
        const next = { x: center.x - D / 2, y: center.y - E / 2 };
        if (Math.hypot(next.x - start.x, next.y - start.y) > halfWidthPx + 6) return null;
        center = next;
    }
    return center;
}

export const DEFAULT_BORDER_TOLERANCE = 35;

/**
 * Find a pointer drawn with a coloured border (a ring of radiusPt outer radius, widthPt wide). Pixels near the
 * border colour vote for centers one ring-radius away (circular Hough); peaks are verified: the colour must
 * go round >= 75 % of the ring and the inside must not be filled with it (rejects red notification badges and
 * other filled round UI). Returns null when no such ring is found; the caller then uses locatePointer().
 */
export function locateBorderPointer(rgb: RgbImage, predicted: Point | null, options: PointerLocatorOptions & { border: PointerBorder }): PointerDetection | null {
    const o = { ...DEFAULTS, ...options };
    const pxPerPt = options.pxPerPt ?? rgb.width / o.screenWidthPt;
    const origin = options.originPt ?? { x: 0, y: 0 };
    const factor = Math.max(1, Math.floor(pxPerPt / WORK_PX_PER_PT));
    const wpp = pxPerPt / factor;
    const width = Math.floor(rgb.width / factor);
    const height = Math.floor(rgb.height / factor);
    const [cr, cg, cb] = options.border.color;
    const tol = options.border.tolerance ?? DEFAULT_BORDER_TOLERANCE;
    const mask = new Uint8Array(width * height);
    for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
            const i = ((y * factor + (factor >> 1)) * rgb.width + x * factor + (factor >> 1)) * 3;
            const d = Math.hypot(rgb.data[i]! - cr, rgb.data[i + 1]! - cg, rgb.data[i + 2]! - cb);
            if (d <= tol) mask[y * width + x] = 1;
        }
    }
    const wPt = options.border.widthPt ?? 2;
    const rc = (o.radiusPt - wPt / 2) * wpp;
    const half = Math.max(1, (wPt * wpp) / 2);
    const acc = new Float32Array(width * height);
    const votes = 48;
    const dirs = ring(rc, votes);
    for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
            if (!mask[y * width + x]) continue;
            for (let k = 0; k < votes; k += 1) {
                const vx = Math.round(x - dirs.ux[k]! * rc);
                const vy = Math.round(y - dirs.uy[k]! * rc);
                if (vx >= 0 && vy >= 0 && vx < width && vy < height) acc[vy * width + vx] += 1;
            }
        }
    }
    const at = (x: number, y: number) => (x >= 0 && y >= 0 && x < width && y < height ? mask[Math.round(y) * width + Math.round(x)]! : 0);
    const verify = (cx: number, cy: number): { ring: number; inside: number } => {
        let hit = 0;
        let filled = 0;
        let n = 0;
        for (let k = 0; k < ANGLES; k += 1) {
            const a = (2 * Math.PI * k) / ANGLES;
            const ux = Math.cos(a);
            const uy = Math.sin(a);
            const px = cx + ux * rc;
            const py = cy + uy * rc;
            if (px < 0 || py < 0 || px >= width || py >= height) continue;
            n += 1;
            let found = 0;
            for (let dr = -half - 1; dr <= half + 1; dr += 0.5) found |= at(cx + ux * (rc + dr), cy + uy * (rc + dr));
            hit += found;
            filled += at(cx + ux * Math.max(0, rc - half - 2.5), cy + uy * Math.max(0, rc - half - 2.5));
        }
        return n < ANGLES * 0.7 ? { ring: 0, inside: 1 } : { ring: hit / n, inside: filled / n };
    };
    // Candidate peaks: local maxima with enough votes (a full ring gives its center ~`votes` votes).
    const minVotes = votes * 0.35;
    let best: { x: number; y: number; conf: number; rank: number } | null = null;
    for (let y = 1; y < height - 1; y += 1) {
        for (let x = 1; x < width - 1; x += 1) {
            const v = acc[y * width + x]!;
            if (v < minVotes) continue;
            if (v < acc[y * width + x - 1]! || v < acc[y * width + x + 1]! || v < acc[(y - 1) * width + x]! || v < acc[(y + 1) * width + x]!) continue;
            const check = verify(x, y);
            if (check.ring < 0.75 || check.inside > 0.3) continue;
            const conf = clamp01((check.ring - 0.6) / 0.35) * (1 - check.inside);
            let rank = conf;
            if (predicted) rank -= 0.002 * Math.hypot(origin.x + (x + 0.5) / wpp - predicted.x, origin.y + (y + 0.5) / wpp - predicted.y);
            if (!best || rank > best.rank) best = { x, y, conf, rank };
        }
    }
    if (!best) return null;
    // Sub-pixel: vote-weighted centroid over the 3x3 neighbourhood.
    let sx = 0;
    let sy = 0;
    let sw = 0;
    for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
            const v = acc[(best.y + dy) * width + best.x + dx] ?? 0;
            sx += (best.x + dx) * v;
            sy += (best.y + dy) * v;
            sw += v;
        }
    }
    // Mask cell i samples image pixel i * factor + (factor >> 1), whose center is that + 0.5.
    const coarse = { x: (sx / sw) * factor + (factor >> 1) + 0.5, y: (sy / sw) * factor + (factor >> 1) + 0.5 };
    // The vote grid is ~0.67 pt; refine on full-resolution pixels (measured: the coarse center alone was up to
    // 1.5 pt off on a clean synthetic ring, which tap-check could not see because it measures with this detector).
    const fine = refineRingCenter(rgb, coarse, (o.radiusPt - wPt / 2) * pxPerPt, (wPt * pxPerPt) / 2, options.border.color, tol) ?? coarse;
    const det: PointerDetection = {
        x: origin.x + fine.x / pxPerPt,
        y: origin.y + fine.y / pxPerPt,
        confidence: best.conf,
        radiusPt: o.radiusPt,
        relStep: 0,
        agreement: best.conf,
        source: 'border',
    };
    if (det.confidence < o.minConfidence) return null;
    if (predicted && Math.hypot(det.x - predicted.x, det.y - predicted.y) > o.maxJumpPt && det.confidence < o.minFarConfidence) return null;
    return det;
}

/** Per-angle edge steps at one center/radius (points), for diagnostics. */
export function ringStepsAt(image: GrayImage, center: Point, radiusPt: number, options: PointerLocatorOptions = {}): number[] {
    const p = prepare(image, options);
    const r = ring(radiusPt * p.wpp, ANGLES);
    const cx = (center.x - p.origin.x) * p.wpp - 0.5;
    const cy = (center.y - p.origin.y) * p.wpp - 0.5;
    const out: number[] = [];
    for (let k = 0; k < ANGLES; k += 1) {
        const s = angleStep(p.work, cx, cy, r.r, r.ux[k]!, r.uy[k]!);
        out.push(s ? Math.round(s.edge * 10) / 10 : Number.NaN);
    }
    return out;
}

// ---- tracker

/** The part of BleSerialLink the tracker needs. */
export interface PositionLink {
    readonly positionLost: boolean;
    markPositionKnown(): void;
}

export interface CursorTrackerOptions extends PointerLocatorOptions {
    link?: PositionLink;
    /** Confidence needed to clear link.positionLost (stronger than a mere re-sync). */
    recoverConfidence?: number;
    /** Initial estimate (e.g. the home corner after planSpringBoardHoming). */
    position?: Point;
}

export interface CursorObservation {
    /** Estimate before this frame. */
    predicted: Point | null;
    detection: PointerDetection | null;
    /** Detected - predicted, points (null without both). */
    errorPt: number | null;
    /** The estimate was replaced by the detection. */
    resynced: boolean;
    /** link.positionLost was cleared by this detection. */
    recovered: boolean;
    /** Estimate after this frame. */
    position: Point | null;
}

export interface PressCorrection {
    /** Where the pointer is now (detected if seen, else the estimate). */
    from: Point;
    to: Point;
    dx: number;
    dy: number;
    errorPt: number;
    /** errorPt > tolerancePt: make a small corrective move before pressing. */
    needed: boolean;
    /** from is a fresh detection (not dead reckoning). */
    verified: boolean;
    /** Corrective plan (only when needed and a calibration was given). */
    plan?: PointerPlan;
}

export interface VerifyOptions {
    /** Largest acceptable miss before a press, points. */
    tolerancePt?: number;
    calibration?: BleCalibration;
    moveOptions?: PointerMoveOptions;
}

/**
 * Holds the pointer estimate: planner predictions move it, CoreDevice frames re-sync it. Feed it the frames the
 * flow already grabs for UI state (observe()); it never moves the pointer itself.
 */
export class CursorTracker {
    private estimate: Point | null;
    private readonly link?: PositionLink;
    private readonly locator: PointerLocatorOptions;
    private readonly minConfidence: number;
    private readonly recoverConfidence: number;
    /** Last detection (any frame). */
    lastDetection: PointerDetection | null = null;
    /** Frames observed / frames where the pointer was found / re-syncs that moved the estimate by > 1 pt. */
    readonly stats = { frames: 0, found: 0, resyncs: 0, maxErrorPt: 0 };

    constructor(options: CursorTrackerOptions = {}) {
        const { link, recoverConfidence, position, ...locator } = options;
        this.link = link;
        this.locator = locator;
        this.estimate = position ? { ...position } : null;
        this.minConfidence = locator.minConfidence ?? DEFAULTS.minConfidence;
        this.recoverConfidence = recoverConfidence ?? 0.7;
    }

    /** Current estimate (points), or null when unknown. */
    get position(): Point | null {
        return this.estimate ? { ...this.estimate } : null;
    }

    /** True when the estimate cannot be trusted (never set, or the link says the position was lost). */
    get lost(): boolean {
        return this.estimate === null || (this.link?.positionLost ?? false);
    }

    /** A planner prediction (executePointerPlan's return value, or plan.end). */
    predict(p: Point): void {
        this.estimate = { ...p };
    }

    /** Forget the estimate (e.g. after a BLE fault): the next frame is searched full-frame. */
    reset(): void {
        this.estimate = null;
    }

    /**
     * Locate the pointer in a decoded frame and re-sync the estimate when confident. `rgb` (the same frame in
     * colour) enables the coloured-border fast path when a border is configured.
     */
    observeGray(image: GrayImage, options: { reference?: GrayImage; rgb?: RgbImage } = {}): CursorObservation {
        const predicted = this.position;
        const lost = this.lost;
        this.stats.frames += 1;
        // A lost position makes the ROI meaningless: search the whole frame, and do not treat a far hit as a jump.
        const from = lost ? null : predicted;
        const border = this.locator.border;
        let detection = border && options.rgb ? locateBorderPointer(options.rgb, from, { ...this.locator, border }) : null;
        detection ??= locatePointer(image, from, { ...this.locator, reference: options.reference });
        this.lastDetection = detection;
        let resynced = false;
        let recovered = false;
        let errorPt: number | null = null;
        if (detection) {
            this.stats.found += 1;
            if (predicted) {
                errorPt = Math.hypot(detection.x - predicted.x, detection.y - predicted.y);
                this.stats.maxErrorPt = Math.max(this.stats.maxErrorPt, errorPt);
            }
            const need = lost ? this.recoverConfidence : this.minConfidence;
            if (detection.confidence >= need) {
                this.estimate = { x: detection.x, y: detection.y };
                resynced = true;
                if (errorPt === null || errorPt > 1) this.stats.resyncs += 1;
                if (this.link?.positionLost) {
                    this.link.markPositionKnown();
                    recovered = true;
                }
            }
        }
        return { predicted, detection, errorPt, resynced, recovered, position: this.position };
    }

    /**
     * observeGray() on an encoded CoreDevice screenshot (PNG). `reference`: a pointer-free frame of the same
     * moment (e.g. a DVT grab taken back to back on a static screen); it cancels static structure.
     */
    async observe(png: Buffer, options: { reference?: Buffer | GrayImage } = {}): Promise<CursorObservation> {
        const rgb = await decodeRgb(png);
        const image = rgbToGray(rgb.data, rgb.width, rgb.height, 3);
        const reference = options.reference ? (Buffer.isBuffer(options.reference) ? await decodeGray(options.reference) : options.reference) : undefined;
        return this.observeGray(image, { reference, rgb: this.locator.border ? rgb : undefined });
    }

    /**
     * Correction needed to put the pointer on `target` before a press. The corrective plan comes from
     * planPointerMove, so it honours calibration.minStep (8 on hardware): a few-point correction is an
     * out-and-back pair or triple of >= 8-unit reports, never a 1..7-unit nudge. Uses the latest estimate (re-synced by the
     * last observe()); call verifyBeforePress() to look at a fresh frame first.
     */
    correctionTo(target: Point, options: VerifyOptions = {}): PressCorrection {
        const tolerancePt = options.tolerancePt ?? 2;
        if (!this.estimate) throw new Error('pointer position unknown: observe a frame (or home on SpringBoard) first');
        const from = { ...this.estimate };
        const dx = target.x - from.x;
        const dy = target.y - from.y;
        const errorPt = Math.hypot(dx, dy);
        const needed = errorPt > tolerancePt;
        const verified = this.lastDetection !== null && this.lastDetection.x === from.x && this.lastDetection.y === from.y;
        const out: PressCorrection = { from, to: { ...target }, dx, dy, errorPt, needed, verified };
        if (needed && options.calibration) out.plan = planPointerMove(from, target, options.calibration, options.moveOptions);
        return out;
    }

    /** Observe a fresh frame, then return the correction toward `target` (needed when the miss > tolerancePt). */
    async verifyBeforePress(png: Buffer, target: Point, options: VerifyOptions = {}): Promise<PressCorrection & { observation: CursorObservation }> {
        const observation = await this.observe(png);
        return { ...this.correctionTo(target, options), observation };
    }
}
