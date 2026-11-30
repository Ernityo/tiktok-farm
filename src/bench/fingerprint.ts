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

/** The closest screen, when it is close enough to count. */
export function matchFingerprint(print: Fingerprint, screens: readonly ScreenPrint[], maxDistance = MATCH_DISTANCE): { id: string; distance: number } | undefined {
    let best: { id: string; distance: number } | undefined;
    for (const screen of screens) {
        const distance = fingerprintDistance(print, screen.print);
        if (!best || distance < best.distance) best = { id: screen.id, distance };
    }
    return best && best.distance <= maxDistance ? best : undefined;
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
