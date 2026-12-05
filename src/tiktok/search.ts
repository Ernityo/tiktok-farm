// TikTok search, for the warm-up's daily niche search (src/agent/session.ts
// searchDetour). Mapped one tap at a time on the SE3 (TikTok in English,
// iOS 27, 2026-12-06; fixtures in test/fixtures/tiktok-search):
//
//   For You: the magnifier at the top right (coordinates tiktok.search)
//   opens the search page with the field already focused and the keyboard
//   up. The "🔍 Search · ..." strip some videos show above the tab bar is
//   another way in; it is never used (it only shows on some videos).
//   Search page: "<", the field, a red "Search" button on the right, then
//   history and "You may like". The empty field shows a grey suggestion
//   ("Roblox Christmas Tree Tutorial"): submitting it empty searches that, so
//   the typed query is read back in the field before it is sent.
//   Results open on the Top tab, whose layout changes per search (topic
//   cards, a "How was this search experience?" survey, users...). The Videos
//   tab is a plain two-column grid, so that is where a result is opened.
//   Both tabs show a spinner for a second or two first.
//   A card opens a full-screen player: the same right rail as For You, a
//   search box at the top instead of the Following / For You tabs, and an
//   "Add comment..." bar instead of the tab bar. A swipe up shows the next
//   result in grid order.
//   Back ("<" top left, the same spot as the profile player's: playerBack):
//   player → Videos grid → Top tab (the tab switch is a step) → search page
//   with keyboard → same page, keyboard closed → For You (on the video it
//   left). For You's LIVE button sits right where that "<" is, so a back tap
//   is only made while two fresh screenshots both show a search screen.
//
// Everything is read off screenshots (OCR and pixels), never the
// accessibility tree. The French app's words are guessed, not seen yet.

import sharp from 'sharp';

import { AppStuckError } from '../agent/comment.js';
import type { AppContext } from '../agent/session.js';
import { tapCoordinate } from './actions.js';
import { bottomBarFromWords, readBottomBar } from './creator-profile.js';
import { recognizeWords, type OcrWord } from './ocr.js';

export interface Point { x: number; y: number }

export interface SearchTab extends Point {
    name: SearchTabName;
}

export type SearchTabName = 'top' | 'users' | 'videos' | 'shop' | 'sounds' | 'live' | 'photos' | 'places';

/** What a search header (the top bar, and the tabs on the results) says. Pixels of the screenshot. */
export interface SearchHeader {
    kind: 'search-page' | 'results' | 'other';
    /** Text in the field (typed, or the grey suggestion on an empty search page), words joined. */
    field: string;
    /** The results' tabs, left to right. */
    tabs: SearchTab[];
}

export type SearchScreen =
    | { kind: 'feed' }
    | { kind: 'player' }
    | { kind: 'search-page'; field: string; fieldPoint: Point }
    | { kind: 'results'; field: string; videosTab?: Point & { selected: boolean }; firstRow?: [Point, Point] }
    | { kind: 'other' };

const TAB_WORDS: [SearchTabName, RegExp][] = [
    ['top', /^top$/],
    ['users', /^(users|utilisateurs|comptes)$/],
    ['videos', /^vid[eé]os$/],
    ['shop', /^(shop|boutique)$/],
    ['sounds', /^(sounds|sons)$/],
    ['live', /^(live|lives)$/],
    ['photos', /^photos$/],
    ['places', /^(places|lieux)$/],
];
const SEARCH_BUTTON = /^(search|rechercher)$/;

/** The top bar and the tabs: shares of the screen height. */
const HEADER_BAND = { top: 0.035, bottom: 0.165 } as const;
/** The field line (y ≈ 43 pt of 667 on the SE) is above this share; the tabs (≈ 87 pt) below. */
const FIELD_LINE_MAX = 0.1;
/** The field starts right of the "<" and ends before the red Search button / the ✕ / ⋯ (shares of the width). */
const FIELD_SPAN = { left: 0.12, right: 0.76 } as const;

const plain = (text: string) => text.trim().toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** Lower case words, single spaces, no punctuation: how a typed query and the field's OCR are compared. */
export function normalizeQuery(text: string): string {
    return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** Whether the field's OCR shows `query` (a slip of one or two characters allowed in a long query). */
export function fieldShows(field: string, query: string): boolean {
    const a = normalizeQuery(field), b = normalizeQuery(query);
    if (!b) return false;
    if (a === b) return true;
    return b.length >= 8 && editDistance(a, b) <= 1;
}

function editDistance(a: string, b: string): number {
    const row = Array.from({ length: b.length + 1 }, (_, index) => index);
    for (let i = 1; i <= a.length; i++) {
        let previous = row[0]!;
        row[0] = i;
        for (let j = 1; j <= b.length; j++) {
            const kept = row[j]!;
            row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
            previous = kept;
        }
    }
    return row[b.length]!;
}

/**
 * Reads the search header from OCR words of the top band (pixels of the
 * whole screenshot): three tab names on one line = the results; the red
 * "Search" button at the right of the field line = the search page.
 */
export function searchHeaderFromWords(words: readonly OcrWord[], width: number, height: number): SearchHeader {
    const fieldLine = words.filter((word) => word.y + word.height / 2 < height * FIELD_LINE_MAX);
    const field = fieldLine
        .filter((word) => word.x >= width * FIELD_SPAN.left && word.x + word.width <= width * FIELD_SPAN.right)
        .filter((word) => /[\p{L}\p{N}]/u.test(word.text))
        .sort((a, b) => a.x - b.x)
        .map((word) => word.text.trim())
        .join(' ');
    const tabs: SearchTab[] = [];
    for (const word of words) {
        if (word.y + word.height / 2 < height * FIELD_LINE_MAX) continue;
        const text = plain(word.text);
        const name = TAB_WORDS.find(([, pattern]) => pattern.test(text))?.[0];
        if (name && !tabs.some((tab) => tab.name === name)) tabs.push({ name, x: word.x + word.width / 2, y: word.y + word.height / 2 });
    }
    tabs.sort((a, b) => a.x - b.x);
    if (tabs.length >= 3) return { kind: 'results', field, tabs };
    const searchButton = fieldLine.some((word) => SEARCH_BUTTON.test(plain(word.text)) && word.x > width * 0.75);
    return { kind: searchButton ? 'search-page' : 'other', field, tabs: [] };
}

const luminance = (data: Buffer, offset: number) => 0.299 * data[offset]! + 0.587 * data[offset + 1]! + 0.114 * data[offset + 2]!;

/**
 * OCR words of the top band, dark text on the white search screens (the red
 * Search button and the grey suggestion count as dark), in screenshot pixels.
 */
async function readHeaderWords(data: Buffer, width: number, height: number, channels: number): Promise<OcrWord[]> {
    const top = Math.round(height * HEADER_BAND.top);
    const bandHeight = Math.round(height * HEADER_BAND.bottom) - top;
    const mask = Buffer.alloc(width * bandHeight);
    for (let y = 0; y < bandHeight; y++) {
        for (let x = 0; x < width; x++) {
            mask[y * width + x] = luminance(data, ((y + top) * width + x) * channels) < 185 ? 0 : 255;
        }
    }
    // Small screenshots (MCP looks) read better doubled.
    const factor = width < 600 ? 2 : 1;
    const image = await sharp(mask, { raw: { width, height: bandHeight, channels: 1 } })
        .resize(width * factor, bandHeight * factor).withMetadata({ density: 300 }).png().toBuffer();
    return (await recognizeWords(image, 0)).map((word) => ({
        ...word, x: word.x / factor, y: word.y / factor + top, width: word.width / factor, height: word.height / factor,
    }));
}

/**
 * The underline of a selected tab: rows a few points under its word where
 * most pixels across the word are near black.
 */
export function tabUnderlined(data: Buffer, width: number, height: number, channels: number, tab: Point, wordWidthPx: number, scale: number): boolean {
    const left = Math.max(0, Math.round(tab.x - wordWidthPx / 2));
    const right = Math.min(width - 1, Math.round(tab.x + wordWidthPx / 2));
    for (let y = Math.round(tab.y + 8 * scale); y <= Math.min(height - 1, Math.round(tab.y + 22 * scale)); y++) {
        let dark = 0;
        for (let x = left; x <= right; x++) if (luminance(data, (y * width + x) * channels) < 90) dark++;
        if (dark >= (right - left + 1) * 0.7) return true;
    }
    return false;
}

/**
 * The top of the first row of cards in raw pixels: the first point below
 * `fromY` where most of the next `minRows` rows are almost all off the page's white.
 * Thumbnails can hold big white or cream areas, so a pixel counts as card
 * unless it is near pure white (the page is 255, the cards' captions are
 * below the thumbnails).
 */
export function findCardsTop(data: Buffer, width: number, height: number, channels: number, fromY: number, minRows: number): number | undefined {
    const cardRow = (y: number) => {
        let card = 0, total = 0;
        for (let x = 0; x < width; x += 2) {
            const offset = (y * width + x) * channels;
            const r = data[offset]!, g = data[offset + 1]!, b = data[offset + 2]!;
            total++;
            if (Math.min(r, g, b) < 243) card++;
        }
        // The gutters (left, middle, right) are ~4% of the width; a white title over one card ("PART 3") takes ~20% more.
        // The page around the cards (tabs, captions) is under 30%.
        return card / total > 0.65;
    };
    // Burnt-in white titles ("PART 3") break some rows: 80% of the window is enough, starting on a card row.
    const rows: boolean[] = [];
    for (let y = 0; y < height; y++) rows.push(y >= fromY && cardRow(y));
    for (let y = Math.max(0, fromY); y + minRows <= height; y++) {
        if (!rows[y]) continue;
        let card = 0;
        for (let row = y; row < y + minRows; row++) if (rows[row]) card++;
        if (card >= minRows * 0.8) return y;
    }
    return undefined;
}

/** Thumbnail height over column width on the Videos grid (measured: 285 pt over 180 pt). */
const CARD_ASPECT = 1.58;

/**
 * The bottom strip: the feed's tab bar, the player's "Add comment..." bar, or
 * neither. The player's grey placeholder is too dim for readBottomBar's white
 * text pass, so two grey thresholds are tried after it.
 */
async function readBottom(screenshot: Buffer): Promise<'feed' | 'player' | 'other'> {
    const first = await readBottomBar(screenshot);
    if (first !== 'other') return first;
    const { width = 0, height = 0 } = await sharp(screenshot).metadata();
    const top = Math.round(height * 0.9);
    for (const threshold of [120, 90]) {
        const strip = await sharp(screenshot).extract({ left: 0, top, width, height: height - top })
            .greyscale().threshold(threshold).negate().resize(width * 2).withMetadata({ density: 300 }).png().toBuffer();
        const bar = bottomBarFromWords(await recognizeWords(strip, 0));
        if (bar !== 'other') return bar;
    }
    return 'other';
}

/** Share of light pixels in the top band: the search page and the results are white there, a video is not. */
function lightShare(data: Buffer, width: number, height: number, channels: number): number {
    let light = 0, total = 0;
    for (let y = Math.round(height * HEADER_BAND.top); y < Math.round(height * HEADER_BAND.bottom); y += 2) {
        for (let x = 0; x < width; x += 2) {
            total++;
            if (luminance(data, (y * width + x) * channels) > 200) light++;
        }
    }
    return light / total;
}

/** What the screen shows, for the search flow. Points. */
export async function readSearchScreen(screenshot: Buffer, scale: number): Promise<SearchScreen> {
    const bottom = await readBottom(screenshot);
    if (bottom === 'feed') return { kind: 'feed' };
    if (bottom === 'player') return { kind: 'player' };
    const { data, info } = await sharp(screenshot).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const { width, height, channels } = info;
    // Light mode only (as the profile reading): a video under the top band is not a search screen.
    if (lightShare(data, width, height, channels) < 0.6) return { kind: 'other' };
    const words = await readHeaderWords(data, width, height, channels);
    const header = searchHeaderFromWords(words, width, height);
    const toPoints = (point: Point): Point => ({ x: Math.round(point.x / scale), y: Math.round(point.y / scale) });
    if (header.kind === 'search-page') {
        const line = words.filter((word) => word.y + word.height / 2 < height * FIELD_LINE_MAX);
        const y = line.length ? line.reduce((sum, word) => sum + word.y + word.height / 2, 0) / line.length : height * 0.065;
        return { kind: 'search-page', field: header.field, fieldPoint: toPoints({ x: width * 0.4, y }) };
    }
    if (header.kind !== 'results') return { kind: 'other' };

    const tab = header.tabs.find((candidate) => candidate.name === 'videos');
    const tabWord = tab && words.find((word) => Math.abs(word.x + word.width / 2 - tab.x) < 1 && Math.abs(word.y + word.height / 2 - tab.y) < 1);
    const selected = Boolean(tab && tabWord && tabUnderlined(data, width, height, channels, tab, tabWord.width, scale));
    const result: SearchScreen = { kind: 'results', field: header.field, ...(tab ? { videosTab: { ...toPoints(tab), selected } } : {}) };
    if (!selected) return result;
    // The grid: a card's worth of image rows right under the tabs (the spinner page is white).
    const tabsBottom = Math.round(tab!.y + 20 * scale);
    const columnWidth = width / 2;
    const cardHeight = columnWidth * CARD_ASPECT;
    const gridTop = findCardsTop(data, width, height, channels, tabsBottom, Math.round(cardHeight * 0.3));
    if (gridTop === undefined || gridTop > tabsBottom + 40 * scale || gridTop + cardHeight > height) return result;
    const y = gridTop + cardHeight / 2;
    return { ...result, firstRow: [toPoints({ x: width / 4, y }), toPoints({ x: (width * 3) / 4, y })] };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const between = (min: number, max: number) => Math.round(min + Math.random() * (max - min));

export interface SearchDeps {
    /** The feed's right rail is on screen (with the tab bar: For You, not a player). */
    railVisible(): Promise<boolean>;
    /** Waits (tests pass a no-op). */
    sleep?(ms: number): Promise<void>;
}

/** Fresh screenshots until `accept` takes one, at most `tries` of them half a second apart. */
async function waitFor<T extends SearchScreen>(context: AppContext, deps: SearchDeps, tries: number, accept: (screen: SearchScreen) => screen is T): Promise<T | undefined>;
async function waitFor(context: AppContext, deps: SearchDeps, tries: number, accept: (screen: SearchScreen) => boolean): Promise<SearchScreen | undefined>;
async function waitFor(context: AppContext, deps: SearchDeps, tries: number, accept: (screen: SearchScreen) => boolean): Promise<SearchScreen | undefined> {
    for (let attempt = 0; attempt < tries; attempt++) {
        if (attempt > 0) await (deps.sleep ?? sleep)(500);
        const screen = await readSearchScreen(await context.screenshot(), context.scale).catch(() => ({ kind: 'other' as const }));
        if (accept(screen)) return screen;
    }
    return undefined;
}

const isSearchScreen = (screen: SearchScreen) => screen.kind === 'player' || screen.kind === 'results' || screen.kind === 'search-page';

/**
 * From For You: opens search, types `query`, checks it in the field, sends
 * it, goes to the Videos tab and opens one of the first two results in the
 * player. Throws when it can't (back on For You); throws AppStuckError when
 * For You can't be brought back either.
 */
export async function openTikTokSearch(context: AppContext, query: string, deps: SearchDeps): Promise<{ durationMs: number }> {
    const started = Date.now();
    const pause = deps.sleep ?? sleep;
    const start = await readSearchScreen(await context.screenshot(), context.scale);
    if (start.kind !== 'feed' || !(await deps.railVisible())) throw new Error('not on the For You feed');
    const icon = context.coordinates.tiktok.search;
    await tapCoordinate(context.touch, icon.x, icon.y, 'Search icon', { radius: 4 });
    await pause(1200);
    const page = await waitFor(context, deps, 8, (screen): screen is Extract<SearchScreen, { kind: 'search-page' }> => screen.kind === 'search-page');
    if (!page) {
        const now = await readSearchScreen(await context.screenshot(), context.scale);
        if (now.kind === 'feed') throw new Error('the search icon did not open search');
        await leaveTikTokSearch(context, deps);
        throw new Error('the search icon did not open the search page');
    }

    try {
        await pause(between(500, 1400));
        const typed = await context.phone.typeText(query, { field: page.fieldPoint });
        console.log(`[search] typed ${JSON.stringify(typed.text)} (${typed.keystrokes} taps, ${typed.typos} slips)`);
        await pause(400);
        const check = await waitFor(context, deps, 4, (screen) => screen.kind === 'search-page' && fieldShows(screen.field, query));
        if (!check) {
            const now = await readSearchScreen(await context.screenshot(), context.scale);
            throw new Error(`the field does not show the query (read ${JSON.stringify(now.kind === 'search-page' ? now.field : now.kind)})`);
        }
        await pause(between(300, 900));
        await context.phone.typeText('\n');

        const results = await waitFor(context, deps, 16, (screen) => screen.kind === 'results' && Boolean(screen.videosTab));
        if (!results || results.kind !== 'results' || !results.videosTab) throw new Error('no search results (or no Videos tab)');
        if (!fieldShows(results.field, query)) console.log(`[search] results field reads ${JSON.stringify(results.field)}, expected ${JSON.stringify(query)}`);
        // A look at the Top tab first.
        await pause(between(1200, 3500));
        const videosTab = results.videosTab;
        await tapCoordinate(context.touch, videosTab.x, videosTab.y, 'Videos tab', { radius: 4 });
        await pause(1000);
        const grid = await waitFor(context, deps, 12, (screen) => screen.kind === 'results' && Boolean(screen.firstRow));
        if (!grid || grid.kind !== 'results' || !grid.firstRow) throw new Error('the Videos grid did not show');

        // Browsing the grid a moment, then one of the first row (the left one more often).
        await pause(between(1500, 4000));
        const card = grid.firstRow[Math.random() < 0.6 ? 0 : 1];
        await tapCoordinate(context.touch, card.x, card.y, 'Search result', { radius: 15 });
        await pause(1500);
        const player = await waitFor(context, deps, 10, (screen) => screen.kind === 'player');
        if (!player) throw new Error('the result did not open in the player');
        return { durationMs: Date.now() - started };
    } catch (error) {
        if (error instanceof AppStuckError) throw error;
        await leaveTikTokSearch(context, deps);
        throw error;
    }
}

/**
 * From anywhere in search (player, results, search page) back to For You:
 * "<" until the feed shows (tab bar and rail). Each tap only while two fresh
 * screenshots, a moment apart, both show a search screen: For You's LIVE
 * button is in the same spot, and the app lags. Throws AppStuckError when
 * For You can't be confirmed.
 */
export async function leaveTikTokSearch(context: AppContext, deps: SearchDeps): Promise<{ backTaps: number }> {
    const pause = deps.sleep ?? sleep;
    let backTaps = 0;
    let unknown = 0;
    const read = async () => readSearchScreen(await context.screenshot(), context.scale).catch(() => ({ kind: 'other' as const }));
    while (backTaps < 8) {
        const screen = await read();
        if (screen.kind === 'feed' && await deps.railVisible()) return { backTaps };
        if (!isSearchScreen(screen)) {
            if (++unknown >= 4) break;
            await pause(1200);
            continue;
        }
        await pause(400);
        const again = await read();
        if (!isSearchScreen(again)) continue;
        unknown = 0;
        const back = context.coordinates.tiktok.playerBack;
        backTaps += 1;
        await tapCoordinate(context.touch, back.x, back.y, `Search back (${backTaps}, on ${again.kind})`, { radius: 3 });
        await pause(between(1400, 2200));
    }
    for (let check = 0; check < 3; check++) {
        const screen = await read();
        if (screen.kind === 'feed' && await deps.railVisible()) return { backTaps };
        await pause(1200);
    }
    throw new AppStuckError(`Could not get back to For You from search (${backTaps} back taps)`);
}
