// Do the replay screen's tap drawings show up in the farm's captures?
//
// Replay mode can draw on top of the screens while the farm works
// (docs/bench-replay.md, "Tap drawings and screenshots"): in `hidden` mode the
// drawings sit inside a secure text field's layer, which iOS leaves out of
// screenshots and recordings. Whether the farm's DVT/MJPEG captures leave it
// out too is what this checks: each capture taken during the run is compared
// with the screen's own image where a drawing would be:
//
// - the hits/misses counter in the bottom-left corner, drawn all the time;
// - the dot of each tap that didn't change the screen, until the screen changes.
//
// A drawing that leaks in changes those pixels a lot; JPEG noise doesn't.

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';

import { findKeyBands } from '../devices/skills/screen-keyboard.js';

import { fingerprint, matchFingerprint, type ScreenPrint } from './fingerprint.js';
import type { ReplayResults } from './replay-results.js';
import type { Scenario } from './scenario.js';
import type { LeakSummary } from './scorecard.js';

/** A capture taken through the farm's capture path, with Date.now() when it came back. */
export interface CaptureSample { at: number; image: Buffer }

/** Where the counter sits (points): inside the label ReplayOverlay.swift lays out at x 8, 60 pt above the bottom. */
export function counterBox(screen: { width: number; height: number }): [number, number, number, number] {
    return [12, screen.height - 58, 40, 16];
}
/** A tap's dot: 12 pt across (ReplayOverlay.drawDot); the box stays inside it. */
export const DOT_BOX_PT = 9;
/** A pixel counts as changed when a channel moves by more than this (JPEG noise stays under it). */
export const PIXEL_THRESHOLD = 48;
/** A region shows a drawing when this share of its pixels changed. */
export const LEAK_SHARE = 0.3;
/** Margin (ms) around a tap and the next screen change, for what is left of the clock difference between the Mac and the phone. */
const TIME_MARGIN_MS = 300;

/** Regions this close above the keyboard's first key row (pixels) count as covered too (its top edge). */
const KEYBOARD_MARGIN_PX = 40;
/** The bottom strip (points, full width) holding the counter, and the share of it that changes when something covers it. */
const BOTTOM_STRIP_PT = 66;
const COVERED_STRIP_SHARE = 0.5;

export interface RawImage { data: Buffer; width: number; height: number; channels: number }

export async function rawImage(image: Buffer, size?: { width: number; height: number }): Promise<RawImage> {
    let pipeline = sharp(image).removeAlpha();
    if (size) pipeline = pipeline.resize(size.width, size.height, { fit: 'fill' });
    const { data, info } = await pipeline.raw().toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height, channels: info.channels };
}

/** Share of pixels in `box` (pixels: x, y, w, h) that differ by more than PIXEL_THRESHOLD in some channel. */
export function changedShare(a: RawImage, b: RawImage, box: [number, number, number, number]): number {
    const [bx, by, bw, bh] = box;
    const x0 = Math.max(0, Math.round(bx));
    const y0 = Math.max(0, Math.round(by));
    const x1 = Math.min(a.width, b.width, Math.round(bx + bw));
    const y1 = Math.min(a.height, b.height, Math.round(by + bh));
    let changed = 0;
    let total = 0;
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            total += 1;
            const ia = (y * a.width + x) * a.channels;
            const ib = (y * b.width + x) * b.channels;
            let max = 0;
            for (let c = 0; c < Math.min(3, a.channels, b.channels); c++) max = Math.max(max, Math.abs(a.data[ia + c]! - b.data[ib + c]!));
            if (max > PIXEL_THRESHOLD) changed += 1;
        }
    }
    return total ? changed / total : 0;
}

export interface LeakRegion {
    kind: 'counter' | 'dot';
    screenId: string;
    /** Index of the capture in the run. */
    capture: number;
    /** Points. */
    box: [number, number, number, number];
    changedShare: number;
    leaked: boolean;
    /** The tap whose dot this is. */
    gesture?: number;
}

export interface LeakReport extends LeakSummary {
    regions: LeakRegion[];
    /** Captures that matched a scenario screen (others: a keyboard or sheet was over it, or mid-change). */
    matchedCaptures: number;
    captures: number;
}

export function leakVerdict(regions: readonly LeakRegion[]): LeakSummary['verdict'] {
    if (!regions.length) return 'unchecked';
    return regions.some((region) => region.leaked) ? 'leaked' : 'hidden';
}

/** The taps whose dot stays on screen (the tap didn't change the screen), with when it is on screen (ms into the run). */
export function persistentDots(results: ReplayResults): Array<{ gesture: number; screenId: string; at: { x: number; y: number }; fromMs: number; untilMs: number }> {
    const dots = [];
    for (const gesture of results.gestures) {
        if (gesture.kind !== 'tap' || gesture.fingers !== 1 || gesture.action?.target) continue;
        const endMs = gesture.startedAtMs + gesture.durationMs;
        const nextVisit = results.visits.find((visit) => visit.atMs > endMs);
        dots.push({ gesture: gesture.index, screenId: gesture.screenId, at: gesture.end, fromMs: endMs, untilMs: nextVisit?.atMs ?? Infinity });
    }
    return dots;
}

/** Compares every capture with the screen it shows. */
export async function checkCaptureLeaks(input: {
    results: ReplayResults;
    captures: readonly CaptureSample[];
    scenario: Pick<Scenario, 'screens' | 'device'>;
    scenarioFolder: string;
    prints: readonly ScreenPrint[];
    /** The phone's clock minus the Mac's (TouchMatch.offsetMs); 0 when not known. */
    clockOffsetMs?: number;
}): Promise<LeakReport> {
    const { results, captures, scenario } = input;
    const base = { drawings: results.drawings, captures: captures.length } as const;
    if (results.drawings === 'off') return { ...base, verdict: 'unchecked', regionsChecked: 0, regionsLeaked: 0, regions: [], matchedCaptures: 0 };
    const scale = scenario.device.scale;
    const size = { width: scenario.device.width * scale, height: scenario.device.height * scale };
    const sources = new Map<string, RawImage[]>();
    const sourcesOf = async (screenId: string): Promise<RawImage[]> => {
        const cached = sources.get(screenId);
        if (cached) return cached;
        const screen = scenario.screens.find((entry) => entry.id === screenId);
        const images: RawImage[] = [];
        for (const image of new Set([screen?.image, ...(screen?.frames?.images ?? [])])) {
            if (!image) continue;
            const data = await readFile(path.join(input.scenarioFolder, image)).catch(() => undefined);
            if (data) images.push(await rawImage(data, size));
        }
        sources.set(screenId, images);
        return images;
    };
    const startedAt = Date.parse(results.startedAt);
    const dots = persistentDots(results);
    const regions: LeakRegion[] = [];
    let matchedCaptures = 0;
    for (const [index, capture] of captures.entries()) {
        const match = matchFingerprint(await fingerprint(capture.image), input.prints);
        if (!match) continue;
        const candidates = await sourcesOf(match.id);
        if (!candidates.length) continue;
        matchedCaptures += 1;
        const shot = await rawImage(capture.image, size);
        // The iOS keyboard (a comment being typed) covers the bottom of the screen, where the counter
        // and the comment box's tap dot are: those spots show the keyboard, not a drawing.
        // Only the key rows are looked for, not the caps: after typing over BLE the pointer rests on a key.
        let coveredFromPx = findKeyBands(shot, scale)?.[0]!.start;
        // A keyboard still sliding in or out has no full key rows yet: it changes the whole bottom
        // strip, where a leaked counter or dot changes only its own small box.
        if (coveredFromPx === undefined) {
            const strip: [number, number, number, number] = [0, size.height - BOTTOM_STRIP_PT * scale, size.width, BOTTOM_STRIP_PT * scale];
            if (Math.min(...candidates.map((source) => changedShare(shot, source, strip))) > COVERED_STRIP_SHARE) coveredFromPx = strip[1];
        }
        const measure = (kind: LeakRegion['kind'], box: [number, number, number, number], gesture?: number) => {
            const pixels: [number, number, number, number] = [box[0] * scale, box[1] * scale, box[2] * scale, box[3] * scale];
            if (coveredFromPx !== undefined && pixels[1] + pixels[3] > coveredFromPx - KEYBOARD_MARGIN_PX) return;
            const share = Math.min(...candidates.map((source) => changedShare(shot, source, pixels)));
            regions.push({
                kind, screenId: match.id, capture: index, box, changedShare: Math.round(share * 1000) / 1000, leaked: share > LEAK_SHARE,
                ...(gesture !== undefined ? { gesture } : {}),
            });
        };
        measure('counter', counterBox(scenario.device));
        if (Number.isFinite(startedAt)) {
            const runMs = capture.at - startedAt + (input.clockOffsetMs ?? 0);
            for (const dot of dots) {
                if (dot.screenId !== match.id || runMs < dot.fromMs + TIME_MARGIN_MS || runMs > dot.untilMs - TIME_MARGIN_MS) continue;
                const half = DOT_BOX_PT / 2;
                measure('dot', [dot.at.x - half, dot.at.y - half, DOT_BOX_PT, DOT_BOX_PT], dot.gesture);
            }
        }
    }
    const regionsLeaked = regions.filter((region) => region.leaked).length;
    return { ...base, verdict: leakVerdict(regions), regionsChecked: regions.length, regionsLeaked, regions, matchedCaptures };
}
