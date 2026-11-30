// Synthetic CoreDevice-like frames for the cursor tracker tests: backgrounds, round UI distractors and the
// AssistiveTouch pointer (a flat disc that darkens what is under it by ~2.8 %, sharp anti-aliased edge).

import type { GrayImage } from '../src/devices/ble/cursor-tracker.js';

export const PX_PER_PT = 3;
/** Measured on the iPhone 11 Pro Max: 58 px across at 3x. */
export const POINTER_RADIUS_PT = 9.67;
export const POINTER_DARKEN = 0.028;

/** Deterministic PRNG (mulberry32). */
export function rng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

export function blank(widthPt: number, heightPt: number, level: number): GrayImage {
    const width = Math.round(widthPt * PX_PER_PT);
    const height = Math.round(heightPt * PX_PER_PT);
    return { width, height, data: new Float32Array(width * height).fill(level) };
}

function clampByte(v: number): number {
    return v < 0 ? 0 : v > 255 ? 255 : v;
}

/** Smooth "video-like" content: a few low-frequency waves + blobs + per-pixel grain, around `mean`. */
export function videoLike(widthPt: number, heightPt: number, seed: number, mean = 130, amplitude = 60, grain = 2): GrayImage {
    const img = blank(widthPt, heightPt, 0);
    const r = rng(seed);
    const waves = Array.from({ length: 5 }, () => ({
        fx: (r() - 0.5) * 0.03,
        fy: (r() - 0.5) * 0.03,
        ph: r() * Math.PI * 2,
        a: (r() * amplitude) / 3,
    }));
    for (let y = 0; y < img.height; y += 1) {
        for (let x = 0; x < img.width; x += 1) {
            let v = mean;
            for (const w of waves) v += w.a * Math.sin(w.fx * x + w.fy * y + w.ph);
            // Box-Muller-free grain: sum of uniforms.
            v += (r() + r() + r() - 1.5) * grain * 2;
            img.data[y * img.width + x] = clampByte(v);
        }
    }
    return img;
}

/** Vertical gradient (light UI with a soft backdrop). */
export function gradient(widthPt: number, heightPt: number, top: number, bottom: number): GrayImage {
    const img = blank(widthPt, heightPt, 0);
    for (let y = 0; y < img.height; y += 1) {
        const v = top + ((bottom - top) * y) / (img.height - 1);
        img.data.fill(v, y * img.width, (y + 1) * img.width);
    }
    return img;
}

/** Coverage of a pixel by a disc (1-px anti-aliased edge). */
function coverage(dist: number, radiusPx: number): number {
    const c = radiusPx + 0.5 - dist;
    return c <= 0 ? 0 : c >= 1 ? 1 : c;
}

/** Opaque filled disc (avatar, round button). */
export function fillDisc(img: GrayImage, cxPt: number, cyPt: number, radiusPt: number, level: number): void {
    paint(img, cxPt, cyPt, radiusPt, (v, a) => v + (level - v) * a);
}

/** Opaque ring (radio button / ring icon). */
export function ringStroke(img: GrayImage, cxPt: number, cyPt: number, radiusPt: number, widthPt: number, level: number): void {
    const cx = cxPt * PX_PER_PT;
    const cy = cyPt * PX_PER_PT;
    const ro = radiusPt * PX_PER_PT;
    const ri = (radiusPt - widthPt) * PX_PER_PT;
    for (let y = Math.max(0, Math.floor(cy - ro - 2)); y < Math.min(img.height, Math.ceil(cy + ro + 2)); y += 1) {
        for (let x = Math.max(0, Math.floor(cx - ro - 2)); x < Math.min(img.width, Math.ceil(cx + ro + 2)); x += 1) {
            const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
            const a = coverage(d, ro) * (1 - coverage(d, ri));
            const i = y * img.width + x;
            img.data[i] = img.data[i]! + (level - img.data[i]!) * a;
        }
    }
}

/** Soft round shadow / glow (a blob with no edge), `depth` levels darker at the center. */
export function softBlob(img: GrayImage, cxPt: number, cyPt: number, radiusPt: number, depth: number): void {
    const cx = cxPt * PX_PER_PT;
    const cy = cyPt * PX_PER_PT;
    const r = radiusPt * PX_PER_PT;
    for (let y = Math.max(0, Math.floor(cy - 2 * r)); y < Math.min(img.height, Math.ceil(cy + 2 * r)); y += 1) {
        for (let x = Math.max(0, Math.floor(cx - 2 * r)); x < Math.min(img.width, Math.ceil(cx + 2 * r)); x += 1) {
            const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy) / r;
            const i = y * img.width + x;
            img.data[i] = clampByte(img.data[i]! - depth * Math.exp(-d * d));
        }
    }
}

/** The AssistiveTouch pointer: everything under it darkened by POINTER_DARKEN. */
export function drawPointer(img: GrayImage, cxPt: number, cyPt: number, radiusPt = POINTER_RADIUS_PT, darken = POINTER_DARKEN): void {
    paint(img, cxPt, cyPt, radiusPt, (v, a) => v * (1 - darken * a));
}

function paint(img: GrayImage, cxPt: number, cyPt: number, radiusPt: number, f: (v: number, a: number) => number): void {
    const cx = cxPt * PX_PER_PT;
    const cy = cyPt * PX_PER_PT;
    const r = radiusPt * PX_PER_PT;
    for (let y = Math.max(0, Math.floor(cy - r - 2)); y < Math.min(img.height, Math.ceil(cy + r + 2)); y += 1) {
        for (let x = Math.max(0, Math.floor(cx - r - 2)); x < Math.min(img.width, Math.ceil(cx + r + 2)); x += 1) {
            const a = coverage(Math.hypot(x + 0.5 - cx, y + 0.5 - cy), r);
            if (a > 0) {
                const i = y * img.width + x;
                img.data[i] = f(img.data[i]!, a);
            }
        }
    }
}

/** Fake text: dense high-contrast thin strokes in a box (labels, captions). */
export function textBlock(img: GrayImage, xPt: number, yPt: number, wPt: number, hPt: number, level: number, seed: number): void {
    const r = rng(seed);
    const x0 = Math.round(xPt * PX_PER_PT);
    const y0 = Math.round(yPt * PX_PER_PT);
    const w = Math.round(wPt * PX_PER_PT);
    const h = Math.round(hPt * PX_PER_PT);
    for (let k = 0; k < (w * h) / 40; k += 1) {
        const x = x0 + Math.floor(r() * w);
        const y = y0 + Math.floor(r() * h);
        const vertical = r() < 0.5;
        for (let s = 0; s < 6; s += 1) {
            const xx = vertical ? x : x + s;
            const yy = vertical ? y + s : y;
            if (xx >= 0 && yy >= 0 && xx < img.width && yy < img.height) img.data[yy * img.width + xx] = level;
        }
    }
}

/** Round to bytes like a PNG frame would. */
export function quantize(img: GrayImage): GrayImage {
    for (let i = 0; i < img.data.length; i += 1) img.data[i] = Math.round(clampByte(img.data[i]!));
    return img;
}

export function cloneImage(img: GrayImage): GrayImage {
    return { width: img.width, height: img.height, data: new Float32Array(img.data) };
}
