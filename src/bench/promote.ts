// npm run bench:promote -- .agent-runs/<run> <video>
//
// Turns one video of an agent run into an unverified bench screen: the frame
// the decision was made on is copied into test/bench-screens/<app>/, and the
// labels are prefilled from that video's row in decisions.jsonl
// (docs/dataset.md): the buttons found before each tap, the rail icons the
// template matches found, the session's checks and its decision. When TikTok's
// ads-choice prompt was tapped past before the video, that screen becomes an
// entry too, linked to the video by `next`.
//
// Nothing is guessed: what the row doesn't record is left out.

import { copyFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import {
    BENCH_APPS, BENCH_SCREENS_DIR, boxAround, boxFromPixels, fitsPhone, imageSize, loadManifest, saveManifest, withManifestLock,
    type BenchApp, type BenchControl, type BenchExpect, type BenchScreen,
} from './screens.js';
import { SEED_BOX_SIZES } from './prefill.js';

interface Row {
    video: number;
    isAd?: boolean;
    reelId?: string;
    frame?: { file: string; width: number; height: number; scale: number };
    templates?: Array<{ check: string; x: number; y: number; passed: boolean }>;
    pixels?: Array<{ check: string; result: unknown }>;
    checks?: {
        ad?: { isAd?: boolean };
        shop?: boolean;
        autoSkip?: string;
        noControls?: boolean;
        reelId?: string;
        handledScreens?: Array<{ screen: string; choice: string; file: string; target: { x: number; y: number; box?: [number, number, number, number] } }>;
    };
    decision?: { by: string; rule?: string };
    actions?: { taps?: Array<{ kind: string; target: { x: number; y: number; on: boolean } | null }> };
    outcome?: { likedAfterTap?: boolean; savedAfterTap?: boolean };
}

/** Rail icons by the last part of their template check ("facebook.rail.like" → like). */
const RAIL_CONTROLS: Record<string, string> = { like: 'like', heart: 'like', comment: 'comment', bubble: 'comment', share: 'share', save: 'save', bookmark: 'save' };

/** Pixel checks that tell a button's on/off state ("tiktok.likedRed" → like). */
const STATE_CHECKS: Record<string, string> = { likedRed: 'like', likedDisc: 'like', savedYellow: 'save' };

/** Box sizes for buttons only known by their centre (points). */
const RAIL_SIZE: Record<BenchApp, readonly [number, number]> = {
    tiktok: SEED_BOX_SIZES.tiktokRail, instagram: SEED_BOX_SIZES.instagramRail, facebook: SEED_BOX_SIZES.facebookRail,
};

const ADS_CHOICE = 'tiktok-ads-choice';

/** The run's app: session.json, or else the folder name ("…-facebook-account"). */
async function runApp(run: string): Promise<BenchApp> {
    try {
        const session = JSON.parse(await readFile(path.join(run, 'session.json'), 'utf8')) as { app?: string };
        if ((BENCH_APPS as readonly string[]).includes(session.app ?? '')) return session.app as BenchApp;
    } catch { /* older runs: no session.json */ }
    const fromName = BENCH_APPS.find((app) => path.basename(run).includes(`-${app}-`));
    // Runs from before the app was in the folder name were all TikTok.
    return fromName ?? 'tiktok';
}

export async function readRow(run: string, video: number): Promise<Row> {
    let text: string;
    try {
        text = await readFile(path.join(run, 'decisions.jsonl'), 'utf8');
    } catch {
        throw new Error(`No decisions.jsonl in ${run}`);
    }
    for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        const row = JSON.parse(line) as Row;
        if (row.video === video) return row;
    }
    throw new Error(`Video ${video} is not in ${path.join(run, 'decisions.jsonl')}`);
}

/** The labels a dataset row gives for its own frame. */
export function labelsFromRow(row: Row, app: BenchApp): { screen: string; controls: Record<string, BenchControl>; expect: BenchExpect } {
    const scale = row.frame?.scale ?? 2;
    const controls: Record<string, BenchControl> = {};
    for (const template of row.templates ?? []) {
        const [, kind, icon] = template.check.split('.');
        const name = kind === 'rail' && icon ? RAIL_CONTROLS[icon] : undefined;
        if (!name || !template.passed || controls[name]) continue;
        controls[name] = { box: boxAround({ x: template.x / scale, y: template.y / scale }, ...RAIL_SIZE[app]) };
    }
    for (const pixel of row.pixels ?? []) {
        const name = STATE_CHECKS[pixel.check.split('.')[1] ?? ''];
        const control = name ? controls[name] : undefined;
        if (control && typeof pixel.result === 'boolean') control.on = pixel.result;
    }
    // A button found right before a tap (points): its on/off state is the one before the tap.
    for (const tap of row.actions?.taps ?? []) {
        if (!tap.target) continue;
        controls[tap.kind] = { box: boxAround(tap.target, ...RAIL_SIZE[app]), on: tap.target.on };
    }
    const expect: BenchExpect = {};
    const isAd = row.checks?.ad?.isAd ?? row.isAd;
    if (isAd !== undefined) expect.isAd = isAd;
    if (row.checks?.shop !== undefined) expect.shop = row.checks.shop;
    if (row.checks?.noControls) expect.noControls = true;
    const reelId = row.checks?.reelId ?? row.reelId;
    if (reelId) expect.reelId = reelId;
    const rule = row.decision?.by === 'rule' ? row.decision.rule : row.checks?.autoSkip;
    const decision = rule === 'ad' ? 'skip-ad' : rule === 'shop' ? 'skip-shop' : rule === 'card' ? 'skip-card' : rule === 'foreign' ? 'skip-foreign' : undefined;
    if (decision) expect.decision = decision;
    const screen = isAd ? 'ad' : rule === 'shop' ? 'shop-promo' : rule === 'card' ? 'other' : 'feed';
    return { screen, controls, expect };
}

const stamp = (run: string) => path.basename(run).slice(0, 19).toLowerCase().replace(/[^a-z0-9]+/g, '-');

export interface PromoteResult { added: BenchScreen[] }

export async function promote(run: string, video: number, options: { directory?: string; repoRoot?: string } = {}): Promise<PromoteResult> {
    const directory = options.directory ?? BENCH_SCREENS_DIR;
    const runPath = path.resolve(run);
    const runLabel = path.relative(options.repoRoot ?? process.cwd(), runPath) || runPath;
    const app = await runApp(runPath);
    const row = await readRow(runPath, video);
    if (!row.frame?.file) throw new Error(`Video ${video} has no frame in its row (a run from before the dataset rows, docs/dataset.md)`);

    return withManifestLock(async () => {
        const manifest = await loadManifest(directory);
        const taken = new Set(manifest.screens.map((entry) => entry.id));
        const added: BenchScreen[] = [];

        const addEntry = async (id: string, file: string, fill: (scale: number) => Pick<BenchScreen, 'screen' | 'controls' | 'expect' | 'next' | 'note'>, sourceFile?: string) => {
            if (taken.has(id)) throw new Error(`${id} is already in the manifest: video ${video} of this run was promoted before`);
            const from = path.join(runPath, file);
            const size = await imageSize(from).catch(() => { throw new Error(`The frame ${file} is missing from ${run}`); });
            const image = `${app}/${id.slice(app.length + 1)}${path.extname(file).toLowerCase()}`;
            const entry: BenchScreen = {
                id, app, device: 'iphone-xr', ...fill(size.width / 414), image, size,
                ...(fitsPhone('iphone-xr', size) ? {} : { offlineOnly: true as const }),
                source: { run: runLabel, video, ...(sourceFile ? { file: sourceFile } : {}) },
            };
            await mkdir(path.join(directory, app), { recursive: true });
            await copyFile(from, path.join(directory, image));
            taken.add(id);
            added.push(entry);
            return entry;
        };

        const base = `${app}-${stamp(runPath)}-v${video}`;
        const videoEntry = await addEntry(base, row.frame!.file, () => labelsFromRow(row, app));
        for (const handled of row.checks?.handledScreens ?? []) {
            const kind = handled.screen === ADS_CHOICE ? 'ads-choice' : handled.screen.replace(/^(tiktok|instagram|facebook)-/, '');
            await addEntry(`${base}-${kind}`, handled.file, (scale) => {
                const box = handled.target.box
                    ? boxFromPixels(handled.target.box, scale)
                    : boxAround(handled.target, 40, 24);
                const control = handled.screen === ADS_CHOICE ? 'genericAds' : 'choice';
                return {
                    screen: kind, controls: { [control]: { box } }, expect: { decision: 'tap-past' },
                    next: { [control]: videoEntry.id }, note: `Tapped past by choosing "${handled.choice}".`,
                };
            }, handled.file);
        }
        manifest.screens.push(...added);
        await saveManifest(manifest, directory);
        return { added };
    });
}

async function main(): Promise<void> {
    const [run, videoText] = process.argv.slice(2).filter((arg) => arg !== '--');
    const video = Number(videoText);
    if (!run || !Number.isInteger(video) || video < 1) {
        console.error('Usage: npm run bench:promote -- .agent-runs/<run> <video number>');
        process.exit(2);
    }
    const { added } = await promote(run, video);
    for (const entry of added) console.log(`[bench:promote] added ${entry.id} (${entry.screen}) → ${path.join(path.relative(process.cwd(), BENCH_SCREENS_DIR), entry.image)}`);
    console.log('[bench:promote] Unverified: check the labels on the dashboard\'s Screens page, then Confirm.');
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
    main().catch((error: unknown) => {
        console.error(error instanceof Error ? error.message : error);
        process.exit(1);
    });
}
