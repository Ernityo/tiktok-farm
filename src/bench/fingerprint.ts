// Tells which scenario screen a capture shows, from a tiny greyscale thumbnail.
// Used by Farm Bench's scripted decider (which screen is the farm judging?) and
// by the end-to-end report (which screen did each capture and each video row
// come from?). Replay mode shows the images 1:1, so a capture of a screen is
// almost the same picture as the screen's own image; a keyboard or a sheet
// over it moves it far enough away that it doesn't match.

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';

import type { Scenario } from './scenario.js';

/** Thumbnail size: about the screen's 414 × 896 shape. */
export const FINGERPRINT_SIZE = { width: 18, height: 39 } as const;
/** Mean difference (0 to 1) under which a capture counts as showing a screen. */
export const MATCH_DISTANCE = 0.06;

export type Fingerprint = Uint8Array;

export interface ScreenPrint {
    /** The scenario screen. A screen with a frame sequence has one print per frame, all under its id. */
    id: string;
    print: Fingerprint;
}

export async function fingerprint(image: Buffer): Promise<Fingerprint> {
    const raw = await sharp(image)
        .removeAlpha()
        .greyscale()
        .resize(FINGERPRINT_SIZE.width, FINGERPRINT_SIZE.height, { fit: 'fill' })
        .raw()
        .toBuffer();
    return new Uint8Array(raw);
}

/** Mean absolute difference between two prints, 0 (same) to 1. */
export function fingerprintDistance(a: Fingerprint, b: Fingerprint): number {
    if (a.length !== b.length || !a.length) return 1;
    let sum = 0;
    for (let index = 0; index < a.length; index++) sum += Math.abs(a[index]! - b[index]!);
    return sum / a.length / 255;
}

/**
 * Prints this close to the best match are a tie: the same picture as far as a
 * capture can tell (a JPEG capture moves a print up to ~0.009 from its own
 * image). Instagram's empty comment sheet is also its "comment sheet left open
 * in the feed" screen, pixel for pixel.
 */
export const TIE_DISTANCE = 0.01;

/**
 * The closest screen, when it is close enough to count. On a tie (within
 * TIE_DISTANCE of the closest), a screen in `prefer` wins: a video row or a
 * decision is always about a screen the farm swiped to (the swipe order), not
 * a linked screen with the same picture.
 */
export function matchFingerprint(
    print: Fingerprint, screens: readonly ScreenPrint[], maxDistance = MATCH_DISTANCE, prefer?: ReadonlySet<string>,
): { id: string; distance: number } | undefined {
    let best: { id: string; distance: number } | undefined;
    const scored = screens.map((screen) => ({ id: screen.id, distance: fingerprintDistance(print, screen.print) }));
    for (const entry of scored) {
        if (!best || entry.distance < best.distance) best = entry;
    }
    if (!best || best.distance > maxDistance) return undefined;
    if (prefer && !prefer.has(best.id)) {
        const preferred = scored
            .filter((entry) => prefer.has(entry.id) && entry.distance <= maxDistance && entry.distance - best!.distance <= TIE_DISTANCE)
            .sort((a, b) => a.distance - b.distance)[0];
        if (preferred) return preferred;
    }
    return best;
}

/** Prints of every image of a scenario folder (each screen's image and its frames). */
export async function scenarioFingerprints(folder: string, scenario: Pick<Scenario, 'screens'>): Promise<ScreenPrint[]> {
    const prints: ScreenPrint[] = [];
    for (const screen of scenario.screens) {
        const images = screen.frames?.images ?? [screen.image];
        for (const image of new Set([screen.image, ...images])) {
            const data = await readFile(path.join(folder, image)).catch(() => undefined);
            if (data) prints.push({ id: screen.id, print: await fingerprint(data) });
        }
    }
    return prints;
}
