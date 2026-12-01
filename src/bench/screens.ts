// Verified screens for Farm Bench (docs/bench-screens.md): real screenshots
// with labels a person confirmed in the dashboard. One manifest file lists
// them all; the images sit next to it, one folder per app.
//
// Boxes are in points (the iPhone XR is 414 × 896 points, the SE 2nd/3rd gen
// 375 × 667, both 2 pixels a point), like every tap in the farm. Each entry
// names the phone it was taken on (`device`). Images that aren't that phone's
// own size in pixels are kept for the offline tests but marked `offlineOnly`, because the
// Farm Bench app can't show them 1:1 on the phone. A phone-size image may be
// marked `offlineOnly` by hand too ("Computer test only" on the dashboard),
// e.g. an old fixture that was blacked out except a small area.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';
import { z } from 'zod';

export const BENCH_SCREENS_DIR = path.resolve(process.env.BENCH_SCREENS_DIR ?? 'test/bench-screens');
export const MANIFEST_FILE = 'manifest.json';
export const MANIFEST_VERSION = 1;

export const BENCH_APPS = ['tiktok', 'instagram', 'facebook'] as const;
export type BenchApp = (typeof BENCH_APPS)[number];

/**
 * Phones the screens come from: screen size in points, pixels per point, and the
 * farm's coordinate profile (src/devices/coordinates.ts) for that layout. A scenario
 * holds the screens of one phone only, and bench:e2e drives the farm with its profile.
 */
export const BENCH_DEVICES = {
    'iphone-xr': { label: 'iPhone XR', width: 414, height: 896, scale: 2, coordinateProfile: 'iphonexr' },
    'iphone-se3': { label: 'iPhone SE (2nd/3rd gen)', width: 375, height: 667, scale: 2, coordinateProfile: 'iphonese3' },
} as const;
export type BenchDevice = keyof typeof BENCH_DEVICES;
export const DEFAULT_BENCH_DEVICE: BenchDevice = 'iphone-xr';

export function isBenchDevice(value: string): value is BenchDevice {
    return Object.hasOwn(BENCH_DEVICES, value);
}

/** The bench device whose screens match a coordinate profile (e.g. iphonese3 → iphone-se3); undefined when none does. */
export function benchDeviceForProfile(profile: string | undefined): BenchDevice | undefined {
    return (Object.keys(BENCH_DEVICES) as BenchDevice[]).find((device) => BENCH_DEVICES[device].coordinateProfile === profile);
}

/** What the farm should do on a screen (`expect.decision`). Absent: the model decides. */
export const BENCH_DECISIONS = ['watch', 'skip-ad', 'skip-shop', 'skip-card', 'skip-foreign', 'tap-past'] as const;

/** Gestures a `next` link can name besides the controls. */
export const BENCH_GESTURES = ['swipeUp', 'swipeDown', 'doubleTap', 'back'] as const;

/** Screen names in use so far (free text: a new kind of screen just gets a new name). */
export const KNOWN_SCREENS = [
    'feed', 'ad', 'live-preview', 'shop-promo', 'follow-card', 'suggestion-card', 'comment-sheet', 'keyboard',
    'ads-choice', 'own-profile', 'creator-profile', 'home-feed', 'ad-browser', 'other',
] as const;

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CONTROL_NAME = /^[A-Za-z][A-Za-z0-9]*$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const boxSchema = z.tuple([z.number(), z.number(), z.number().positive(), z.number().positive()]);

const controlSchema = z.strictObject({
    /** [x, y, width, height] in points, from the top-left corner of the screen. */
    box: boxSchema,
    /** On/off state (a red heart, a yellow bookmark). Absent when the control has no state. */
    on: z.boolean().optional(),
});

const expectSchema = z.strictObject({
    isAd: z.boolean().optional(),
    shop: z.boolean().optional(),
    noControls: z.boolean().optional(),
    progress: z.number().min(0).max(1).optional(),
    decision: z.enum(BENCH_DECISIONS).optional(),
    reelId: z.string().min(1).optional(),
    translated: z.boolean().optional(),
    handle: z.string().min(1).optional(),
    following: z.boolean().optional(),
    keyboard: z.string().min(1).optional(),
});

const sourceSchema = z.union([
    z.strictObject({ fixture: z.string().min(1) }),
    z.strictObject({ run: z.string().min(1), video: z.number().int().positive(), file: z.string().min(1).optional() }),
    /** Any other screenshot file (e.g. the uncut original of a blacked-out fixture), relative to the repo. */
    z.strictObject({ file: z.string().min(1) }),
]);

const entrySchema = z.strictObject({
    id: z.string().regex(NAME, 'lowercase letters, digits and dashes only'),
    app: z.enum(BENCH_APPS),
    device: z.enum(Object.keys(BENCH_DEVICES) as [BenchDevice, ...BenchDevice[]]),
    screen: z.string().regex(NAME, 'lowercase letters, digits and dashes only'),
    /** Path of the image, relative to the manifest's folder: "<app>/<name>.png". */
    image: z.string().min(1),
    /** The image's real size in pixels. */
    size: z.strictObject({ width: z.number().int().positive(), height: z.number().int().positive() }),
    /**
     * Offline (computer) tests only: replay mode never shows it on the phone.
     * Required when the image isn't the phone's own size; optional otherwise.
     */
    offlineOnly: z.literal(true).optional(),
    controls: z.record(z.string().regex(CONTROL_NAME, 'letters and digits, starting with a letter'), controlSchema),
    expect: expectSchema,
    /** Replay mode: the screen shown after an action (a control name or a gesture). */
    next: z.record(z.string().min(1), z.string()).optional(),
    source: sourceSchema,
    note: z.string().optional(),
    /** Absent: not checked by a person yet, so not used by the tests or replay mode. */
    verified: z.strictObject({ by: z.string().min(1), at: z.string().regex(DATE, 'YYYY-MM-DD') }).optional(),
});

const manifestSchema = z.strictObject({
    version: z.literal(MANIFEST_VERSION),
    screens: z.array(entrySchema),
});

export type BenchBox = z.infer<typeof boxSchema>;
export type BenchControl = z.infer<typeof controlSchema>;
export type BenchExpect = z.infer<typeof expectSchema>;
export type BenchSource = z.infer<typeof sourceSchema>;
export type BenchScreen = z.infer<typeof entrySchema>;
export type BenchManifest = z.infer<typeof manifestSchema>;

/** A manifest that doesn't parse or doesn't pass the checks; `problems` lists every one. */
export class ManifestError extends Error {
    constructor(readonly problems: string[]) {
        super(`The bench screens manifest has ${problems.length === 1 ? 'a problem' : `${problems.length} problems`}:\n- ${problems.join('\n- ')}`);
        this.name = 'ManifestError';
    }
}

export const emptyManifest = (): BenchManifest => ({ version: MANIFEST_VERSION, screens: [] });

/** Shape check only (types, names, ranges). Throws a ManifestError. */
export function parseManifest(value: unknown): BenchManifest {
    const parsed = manifestSchema.safeParse(value);
    if (parsed.success) return parsed.data;
    throw new ManifestError(parsed.error.issues.map((issue) => {
        const at = issue.path.length ? issue.path.join('.') : 'manifest';
        return `${at}: ${issue.message}`;
    }));
}

/** Shape check of one entry (e.g. sent by the dashboard). Throws a ManifestError. */
export function parseEntry(value: unknown): BenchScreen {
    return parseManifest({ version: MANIFEST_VERSION, screens: [value] }).screens[0]!;
}

/** Pixels per point of this entry's image (2 for a real XR capture). */
export function entryScale(entry: Pick<BenchScreen, 'device' | 'size'>): number {
    return entry.size.width / BENCH_DEVICES[entry.device].width;
}

/** The image is exactly the phone's screen in pixels, so replay mode can show it 1:1. */
export function fitsPhone(device: BenchDevice, size: { width: number; height: number }): boolean {
    const spec = BENCH_DEVICES[device];
    return size.width === spec.width * spec.scale && size.height === spec.height * spec.scale;
}

/** Whether replay mode (Farm Bench app) may show this entry: confirmed, and not offline only. */
export function canReplay(entry: BenchScreen): boolean {
    return Boolean(entry.verified) && !entry.offlineOnly;
}

/** A box of `width` × `height` points centred on a point, kept inside the screen; rounded to 0.5 pt. */
export function boxAround(center: { x: number; y: number }, width: number, height: number, device: BenchDevice = 'iphone-xr'): BenchBox {
    const screen = BENCH_DEVICES[device];
    const w = Math.min(width, screen.width), h = Math.min(height, screen.height);
    const half = (value: number) => Math.round(value * 2) / 2;
    const x = Math.min(Math.max(center.x - w / 2, 0), screen.width - w);
    const y = Math.min(Math.max(center.y - h / 2, 0), screen.height - h);
    return [half(x), half(y), half(w), half(h)];
}

/** A rectangle in frame pixels as a box in points, kept inside the screen. */
export function boxFromPixels(rect: readonly [number, number, number, number], scale: number, device: BenchDevice = 'iphone-xr'): BenchBox {
    const [x, y, w, h] = rect.map((value) => value / scale) as [number, number, number, number];
    return boxAround({ x: x + w / 2, y: y + h / 2 }, w, h, device);
}

export async function imageSize(file: string): Promise<{ width: number; height: number }> {
    const { width, height } = await sharp(file).metadata();
    if (!width || !height) throw new Error(`Not an image: ${file}`);
    return { width, height };
}

/** The image path inside `directory`; undefined when the entry's path would leave it. */
export function imagePath(directory: string, image: string): string | undefined {
    const root = path.resolve(directory);
    const file = path.resolve(root, image);
    return file.startsWith(root + path.sep) ? file : undefined;
}

/**
 * Everything wrong with a manifest that already parsed: ids used twice,
 * images missing, unreadable or of another size than recorded, offlineOnly
 * missing on an image that isn't the phone's own size, boxes off the screen, `next` links to screens that
 * don't exist. Empty when all is well.
 */
export async function validateManifest(manifest: BenchManifest, directory = BENCH_SCREENS_DIR): Promise<string[]> {
    const problems: string[] = [];
    const ids = new Set<string>();
    for (const entry of manifest.screens) {
        if (ids.has(entry.id)) problems.push(`${entry.id}: the id is used by more than one screen`);
        ids.add(entry.id);
    }
    await Promise.all(manifest.screens.map(async (entry) => {
        const where = entry.id;
        if (!entry.image.startsWith(`${entry.app}/`)) problems.push(`${where}: the image must be in the ${entry.app}/ folder (got ${entry.image})`);
        const file = imagePath(directory, entry.image);
        if (!file) {
            problems.push(`${where}: the image path ${entry.image} leaves the bench screens folder`);
        } else {
            try {
                const size = await imageSize(file);
                if (size.width !== entry.size.width || size.height !== entry.size.height) {
                    problems.push(`${where}: the image is ${size.width}×${size.height} pixels, the manifest says ${entry.size.width}×${entry.size.height}`);
                }
            } catch {
                problems.push(`${where}: the image ${entry.image} is missing or can't be read`);
            }
        }
        const fits = fitsPhone(entry.device, entry.size);
        if (!fits && !entry.offlineOnly) {
            const spec = BENCH_DEVICES[entry.device];
            problems.push(`${where}: the image is not ${spec.width * spec.scale}×${spec.height * spec.scale}, so offlineOnly must be set`);
        }
        const screen = BENCH_DEVICES[entry.device];
        for (const [name, control] of Object.entries(entry.controls)) {
            const [x, y, w, h] = control.box;
            if (x < 0 || y < 0 || x + w > screen.width || y + h > screen.height) {
                problems.push(`${where}: the ${name} box [${control.box.join(', ')}] is not inside the ${screen.width}×${screen.height} point screen`);
            }
        }
        for (const [action, target] of Object.entries(entry.next ?? {})) {
            if (!(action in entry.controls) && !(BENCH_GESTURES as readonly string[]).includes(action)) {
                problems.push(`${where}: next.${action} is neither a control of this screen nor a gesture (${BENCH_GESTURES.join(', ')})`);
            }
            if (!ids.has(target)) problems.push(`${where}: next.${action} goes to ${target}, which is not in the manifest`);
        }
    }));
    return problems;
}

/** Reads, parses and checks the manifest. A missing file is an empty manifest. Throws a ManifestError. */
export async function loadManifest(directory = BENCH_SCREENS_DIR): Promise<BenchManifest> {
    let text: string;
    try {
        text = await readFile(path.join(directory, MANIFEST_FILE), 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyManifest();
        throw error;
    }
    let json: unknown;
    try {
        json = JSON.parse(text);
    } catch (error) {
        throw new ManifestError([`${MANIFEST_FILE} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`]);
    }
    const manifest = parseManifest(json);
    const problems = await validateManifest(manifest, directory);
    if (problems.length) throw new ManifestError(problems);
    return manifest;
}

/** Checks the manifest, then writes it (sorted by id, so diffs stay small). Throws a ManifestError and writes nothing on a problem. */
export async function saveManifest(manifest: BenchManifest, directory = BENCH_SCREENS_DIR): Promise<BenchManifest> {
    const parsed = parseManifest(manifest);
    const sorted: BenchManifest = { ...parsed, screens: [...parsed.screens].sort((a, b) => a.id.localeCompare(b.id)) };
    const problems = await validateManifest(sorted, directory);
    if (problems.length) throw new ManifestError(problems);
    await mkdir(directory, { recursive: true });
    const file = path.join(directory, MANIFEST_FILE);
    const temporary = `${file}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(sorted, null, 2)}\n`);
    await rename(temporary, file);
    return sorted;
}

let queue: Promise<unknown> = Promise.resolve();

/** Runs read-change-write steps on the manifest one at a time (within this process). */
export function withManifestLock<T>(work: () => Promise<T>): Promise<T> {
    const run = queue.then(work, work);
    queue = run.catch(() => undefined);
    return run;
}

/** Today as YYYY-MM-DD (local time), for `verified.at`. */
export function today(now = new Date()): string {
    const pad = (value: number) => String(value).padStart(2, '0');
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
