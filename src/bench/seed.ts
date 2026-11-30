// npm run bench:seed [-- --refresh]
// npm run bench:seed -- --files <list.json>
//
// Copies the screenshots in test/fixtures/ into test/bench-screens/ as
// unverified entries, with labels prefilled by the current detectors
// (src/bench/prefill.ts). test/fixtures/ itself is left alone.
//
// Entries already in the manifest are kept as they are (a person may have
// fixed or confirmed them). --refresh re-runs the detectors on the
// unverified ones; confirmed entries are never touched.
//
// --files adds other screenshots instead (e.g. the uncut originals of the
// blacked-out TikTok fixtures): a JSON list of { id, file, screen?, note? },
// `file` relative to the repo. Each is copied (never moved) and prefilled the
// same way, and is not verified.

import { copyFile, mkdir, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { prefillLabels, screenKind, type ScreenKind } from './prefill.js';
import {
    BENCH_SCREENS_DIR, fitsPhone, imageSize, loadManifest, saveManifest, type BenchApp, type BenchScreen,
} from './screens.js';

export const FIXTURES_DIR = path.resolve('test/fixtures');

/** The fixture folders that hold whole screens (tiktok-progress only has strips of the progress bar). */
export const SEED_FOLDERS: Record<string, { app?: BenchApp; kind: ScreenKind; part: string }> = {
    'tiktok-feed': { app: 'tiktok', kind: 'video', part: 'feed' },
    'tiktok-ads': { app: 'tiktok', kind: 'video', part: 'ads' },
    'tiktok-consent': { app: 'tiktok', kind: 'consent', part: 'consent' },
    'tiktok-account': { app: 'tiktok', kind: 'own-profile', part: 'account' },
    'tiktok-profile': { app: 'tiktok', kind: 'creator-profile', part: 'profile' },
    'instagram-reels': { app: 'instagram', kind: 'video', part: 'reels' },
    'facebook-reels': { app: 'facebook', kind: 'video', part: 'reels' },
    // Shared folders: the app is the start of the file name.
    'comment-sheet': { kind: 'comment-sheet', part: 'comment-sheet' },
    keyboard: { kind: 'keyboard', part: 'keyboard' },
};

/**
 * Screen names the fixtures' file names already state (a person named
 * them when the screenshot was taken); the detectors name the rest.
 */
const NAMED_SCREENS: Array<[RegExp, string]> = [
    [/live-preview/, 'live-preview'],
    [/shop-promo/, 'shop-promo'],
    [/follow-back-card/, 'follow-card'],
    [/suggestion-card/, 'suggestion-card'],
    [/^home-feed/, 'home-feed'],
    [/^ad-browser/, 'ad-browser'],
    [/^comment-sheet/, 'comment-sheet'],
    [/^ad-/, 'ad'],
    [/^(post|reel|progress)-/, 'feed'],
];

const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** "tiktok-feed/feed-normal-1.png" → app tiktok, id "tiktok-feed-normal-1", image "tiktok/feed-normal-1.png". */
export function seedName(folder: string, file: string): { app: BenchApp; id: string; image: string; kind: ScreenKind; screen?: string } | undefined {
    const spec = SEED_FOLDERS[folder];
    if (!spec) return undefined;
    const base = slug(path.parse(file).name);
    const app = spec.app ?? (['tiktok', 'instagram', 'facebook'] as const).find((name) => base.startsWith(`${name}-`));
    if (!app) return undefined;
    // Drop the app (and the folder part) where the file name repeats it.
    let rest = base.startsWith(`${app}-`) ? base.slice(app.length + 1) : base;
    if (rest.startsWith(`${spec.part}-`)) rest = rest.slice(spec.part.length + 1);
    const name = `${spec.part}-${rest}`;
    let screen = NAMED_SCREENS.find(([pattern]) => pattern.test(rest))?.[1];
    // A screen of another kind caught in the feed (a comment sheet left open) is
    // checked with the feed's detectors (it must read as a card), and its name
    // says so: the offline bench picks the detectors from the name (screenKind).
    if (screen && spec.kind === 'video' && screenKind(screen) !== 'video') screen = `${screen}-in-feed`;
    return { app, id: `${app}-${name}`, image: `${app}/${name}${path.extname(file).toLowerCase()}`, kind: spec.kind, ...(screen ? { screen } : {}) };
}

export interface SeedResult { added: string[]; refreshed: string[]; kept: string[] }

export async function seed(options: { fixtures?: string; directory?: string; refresh?: boolean; log?: (line: string) => void } = {}): Promise<SeedResult> {
    const fixtures = options.fixtures ?? FIXTURES_DIR;
    const directory = options.directory ?? BENCH_SCREENS_DIR;
    const log = options.log ?? (() => {});
    const manifest = await loadManifest(directory);
    const byFixture = new Map(manifest.screens.flatMap((entry) => 'fixture' in entry.source ? [[entry.source.fixture, entry] as const] : []));
    const result: SeedResult = { added: [], refreshed: [], kept: [] };

    for (const folder of Object.keys(SEED_FOLDERS)) {
        const files = (await readdir(path.join(fixtures, folder)).catch(() => [] as string[]))
            .filter((file) => /\.(png|jpe?g)$/i.test(file)).sort();
        for (const file of files) {
            const named = seedName(folder, file);
            if (!named) continue;
            const fixture = `test/fixtures/${folder}/${file}`;
            const existing = byFixture.get(fixture) ?? manifest.screens.find((entry) => entry.id === named.id);
            if (existing && (existing.verified || !options.refresh)) {
                result.kept.push(existing.id);
                continue;
            }
            const source = path.join(fixtures, folder, file);
            const image = await readFile(source);
            const size = await imageSize(source);
            const labels = await prefillLabels({ app: named.app, kind: named.kind, image, ...(named.screen ? { screen: named.screen } : {}) });
            const entry: BenchScreen = {
                id: existing?.id ?? named.id,
                app: named.app,
                device: 'iphone-xr',
                screen: labels.screen,
                image: existing?.image ?? named.image,
                size,
                ...(fitsPhone('iphone-xr', size) ? {} : { offlineOnly: true as const }),
                controls: labels.controls,
                expect: labels.expect,
                ...(existing?.next ? { next: existing.next } : {}),
                source: { fixture },
                ...(existing?.note ? { note: existing.note } : {}),
            };
            await mkdir(path.join(directory, named.app), { recursive: true });
            await copyFile(source, path.join(directory, entry.image));
            if (existing) {
                manifest.screens[manifest.screens.indexOf(existing)] = entry;
                result.refreshed.push(entry.id);
            } else {
                manifest.screens.push(entry);
                result.added.push(entry.id);
            }
            log(`${existing ? 'refreshed' : 'added'} ${entry.id} (${entry.screen}${entry.offlineOnly ? ', offline only' : ''})`);
        }
    }
    await saveManifest(manifest, directory);
    return result;
}

/** One screenshot for seedFiles. */
export interface FileSeed {
    /** The new screen's id, starting with its app ("tiktok-full-ad-booking"). */
    id: string;
    /** The screenshot, relative to the repo (or absolute). Copied, never moved. */
    file: string;
    /** The kind of screen ("ad", "live-preview"…); the detectors name it when absent. */
    screen?: string;
    note?: string;
}

/**
 * Adds screenshots that aren't test fixtures as unverified screens, prefilled
 * like the fixtures. The image goes to "<app>/<id without the app>.png".
 * An id already in the manifest is kept as it is (--refresh: re-run on it
 * when it isn't confirmed yet).
 */
export async function seedFiles(items: FileSeed[], options: { directory?: string; root?: string; refresh?: boolean; log?: (line: string) => void } = {}): Promise<SeedResult> {
    const directory = options.directory ?? BENCH_SCREENS_DIR;
    const root = path.resolve(options.root ?? '.');
    const log = options.log ?? (() => {});
    const manifest = await loadManifest(directory);
    const result: SeedResult = { added: [], refreshed: [], kept: [] };
    for (const item of items) {
        const app = (['tiktok', 'instagram', 'facebook'] as const).find((name) => item.id.startsWith(`${name}-`));
        if (!app) throw new Error(`${item.id}: the id must start with the app (tiktok-, instagram- or facebook-)`);
        const existing = manifest.screens.find((entry) => entry.id === item.id);
        if (existing && (existing.verified || !options.refresh)) {
            result.kept.push(existing.id);
            continue;
        }
        const source = path.resolve(root, item.file);
        const image = await readFile(source);
        const size = await imageSize(source);
        const labels = await prefillLabels({ app, kind: screenKind(item.screen ?? 'feed'), image, ...(item.screen ? { screen: item.screen } : {}) });
        const entry: BenchScreen = {
            id: item.id,
            app,
            device: 'iphone-xr',
            screen: labels.screen,
            image: existing?.image ?? `${app}/${item.id.slice(app.length + 1)}${path.extname(source).toLowerCase() || '.png'}`,
            size,
            ...(fitsPhone('iphone-xr', size) ? {} : { offlineOnly: true as const }),
            controls: labels.controls,
            expect: labels.expect,
            ...(existing?.next ? { next: existing.next } : {}),
            source: { file: path.isAbsolute(item.file) ? path.relative(root, source) : item.file },
            ...(item.note ?? existing?.note ? { note: item.note ?? existing?.note } : {}),
        };
        await mkdir(path.join(directory, app), { recursive: true });
        await copyFile(source, path.join(directory, entry.image));
        if (existing) {
            manifest.screens[manifest.screens.indexOf(existing)] = entry;
            result.refreshed.push(entry.id);
        } else {
            manifest.screens.push(entry);
            result.added.push(entry.id);
        }
        log(`${existing ? 'refreshed' : 'added'} ${entry.id} (${entry.screen}${entry.offlineOnly ? ', offline only' : ''})`);
    }
    await saveManifest(manifest, directory);
    return result;
}

async function main(): Promise<void> {
    const refresh = process.argv.includes('--refresh');
    const filesAt = process.argv.indexOf('--files');
    if (filesAt >= 0) {
        const list = process.argv[filesAt + 1];
        if (!list) throw new Error('--files needs a JSON file: a list of { id, file, screen?, note? }');
        const items = JSON.parse(await readFile(list, 'utf8')) as FileSeed[];
        if (!Array.isArray(items)) throw new Error(`${list}: expected a JSON list`);
        const result = await seedFiles(items, { refresh, log: (line) => console.log(`[bench:seed] ${line}`) });
        console.log(`[bench:seed] ${result.added.length} added, ${result.refreshed.length} refreshed, ${result.kept.length} kept as they were. `
            + 'All new entries are unverified: check them on the dashboard\'s Screens page.');
        return;
    }
    const result = await seed({ refresh, log: (line) => console.log(`[bench:seed] ${line}`) });
    console.log(`[bench:seed] ${result.added.length} added, ${result.refreshed.length} refreshed, ${result.kept.length} kept as they were. `
        + 'All new entries are unverified: check them on the dashboard\'s Screens page.');
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
    main().catch((error: unknown) => {
        console.error(error instanceof Error ? error.message : error);
        process.exit(1);
    });
}
