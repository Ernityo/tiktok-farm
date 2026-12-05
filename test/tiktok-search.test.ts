import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import sharp from 'sharp';

import { AppStuckError } from '../src/agent/comment.js';
import type { AppContext } from '../src/agent/session.js';
import { coordinatesForProfile } from '../src/devices/coordinates.js';
import type { PointerAction } from '../src/devices/humanize.js';
import type { OcrWord } from '../src/tiktok/ocr.js';
import { fieldShows, leaveTikTokSearch, openTikTokSearch, readSearchScreen, searchHeaderFromWords } from '../src/tiktok/search.js';

// Real SE3 screens from mapping the flow (MCP looks: 500 px wide, so 500/375 px a point), and
// `full-` frames from the first search run (750 px, 2x), which are tested at both sizes.
const SCALE = 500 / 375;
type Shot = 'feed' | 'feed-back' | 'search-page-keyboard' | 'search-page' | 'results-top' | 'results-top-loading'
    | 'results-videos' | 'results-videos-loading' | 'player-1' | 'player-2'
    | 'full-search-page-typed' | 'full-results-videos-loading' | 'full-results-videos-white-cards';
const fixture = (name: Shot) => readFile(new URL(`./fixtures/tiktok-search/se3-${name}.jpg`, import.meta.url));
const shots = new Map<Shot, Buffer>();
/** The screen at the look size (500 px wide); `full-` frames are scaled down to it. */
const shot = async (name: Shot) => {
    if (!shots.has(name)) {
        const image = await fixture(name);
        shots.set(name, name.startsWith('full-') ? await sharp(image).resize(500).jpeg({ quality: 92 }).toBuffer() : image);
    }
    return shots.get(name)!;
};

test('real 2x frames: the typed query in the field, the spinner, and a grid of white-heavy cards', async () => {
    const typed = await readSearchScreen(await fixture('full-search-page-typed'), 2);
    assert.equal(typed.kind, 'search-page');
    assert.ok(typed.kind === 'search-page' && fieldShows(typed.field, 'fruit drama'), JSON.stringify(typed));
    const loading = await readSearchScreen(await fixture('full-results-videos-loading'), 2);
    assert.ok(loading.kind === 'results' && loading.videosTab?.selected && !loading.firstRow, JSON.stringify(loading));
    // White hair, a cream blouse and a white "PART 3" title: still the grid, at the thumbnails' middle (~255 pt).
    const grid = await readSearchScreen(await fixture('full-results-videos-white-cards'), 2);
    assert.ok(grid.kind === 'results' && grid.firstRow, JSON.stringify(grid));
    assert.ok(Math.abs(grid.firstRow[0].y - 255) <= 12 && Math.abs(grid.firstRow[0].x - 94) <= 6, JSON.stringify(grid.firstRow));
});

test('the For You feed, before and after a search, reads as the feed', async () => {
    for (const name of ['feed', 'feed-back'] as const) assert.equal((await readSearchScreen(await shot(name), SCALE)).kind, 'feed', name);
});

test('the search page reads with its grey suggestion in the field, keyboard up or not', async () => {
    for (const name of ['search-page-keyboard', 'search-page'] as const) {
        const screen = await readSearchScreen(await shot(name), SCALE);
        assert.equal(screen.kind, 'search-page', name);
        if (screen.kind !== 'search-page') continue;
        assert.match(screen.field, /roblox christmas/i);
        // The field's line: ~43 pt down.
        assert.ok(Math.abs(screen.fieldPoint.y - 43) <= 6, JSON.stringify(screen.fieldPoint));
        assert.equal(fieldShows(screen.field, 'fruit drama'), false);
    }
});

test('the Top tab: results for the query, Videos tab found and not selected, no grid', async () => {
    for (const name of ['results-top', 'results-top-loading'] as const) {
        const screen = await readSearchScreen(await shot(name), SCALE);
        assert.equal(screen.kind, 'results', name);
        if (screen.kind !== 'results') continue;
        assert.ok(fieldShows(screen.field, 'fruit drama'), screen.field);
        assert.ok(screen.videosTab, 'no Videos tab');
        // Measured: (241, 86).
        assert.ok(Math.abs(screen.videosTab.x - 241) <= 8 && Math.abs(screen.videosTab.y - 86) <= 6, JSON.stringify(screen.videosTab));
        assert.equal(screen.videosTab.selected, false);
        assert.equal(screen.firstRow, undefined);
    }
});

test('the Videos tab: selected; the grid only once it has loaded', async () => {
    const loading = await readSearchScreen(await shot('results-videos-loading'), SCALE);
    assert.equal(loading.kind, 'results');
    assert.equal(loading.kind === 'results' && loading.videosTab?.selected, true);
    assert.equal(loading.kind === 'results' ? loading.firstRow : 'x', undefined);

    const grid = await readSearchScreen(await shot('results-videos'), SCALE);
    assert.equal(grid.kind, 'results');
    if (grid.kind !== 'results') return;
    assert.ok(grid.firstRow, 'no grid');
    // Measured: columns at x ≈ 93 / 281, thumbnails 112-397 pt.
    const [left, right] = grid.firstRow;
    assert.ok(Math.abs(left.x - 93) <= 6 && Math.abs(right.x - 281) <= 6, JSON.stringify(grid.firstRow));
    assert.ok(left.y > 200 && left.y < 320, JSON.stringify(grid.firstRow));
});

test('a result open in the player reads as the player (its "Add comment..." bar)', async () => {
    for (const name of ['player-1', 'player-2'] as const) assert.equal((await readSearchScreen(await shot(name), SCALE)).kind, 'player', name);
});

const word = (text: string, x: number, y: number, width = 40): OcrWord => ({ text, x, y, width, height: 14, confidence: 90 });

test('the header words: tabs make the results, the red Search button the search page', () => {
    const width = 750, height = 1334;
    const results = searchHeaderFromWords([word('fruit', 160, 80), word('drama', 230, 80), word('Top', 230, 165), word('Users', 330, 165), word('Videos', 450, 165)], width, height);
    assert.equal(results.kind, 'results');
    assert.equal(results.field, 'fruit drama');
    assert.deepEqual(results.tabs.map((tab) => tab.name), ['top', 'users', 'videos']);
    const page = searchHeaderFromWords([word('Roblox', 160, 80), word('Search', 620, 80, 80)], width, height);
    assert.equal(page.kind, 'search-page');
    assert.equal(page.field, 'Roblox');
    // French guesses.
    assert.equal(searchHeaderFromWords([word('Top', 230, 165), word('Utilisateurs', 330, 165), word('Vidéos', 470, 165)], width, height).kind, 'results');
    assert.equal(searchHeaderFromWords([word('Rechercher', 600, 80, 120)], width, height).kind, 'search-page');
    assert.equal(searchHeaderFromWords([word('Following', 300, 80), word('For', 450, 80)], width, height).kind, 'other');
});

test('the field check: same words, case and punctuation aside; one slip only in a long query', () => {
    assert.equal(fieldShows('Fruit drama', 'fruit drama'), true);
    assert.equal(fieldShows('fruit  drama.', 'fruit drama'), true);
    assert.equal(fieldShows('fruit dramma', 'fruit drama'), true);
    assert.equal(fieldShows('fruit', 'fruit drama'), false);
    assert.equal(fieldShows('Roblox Christmas Tree Tut', 'fruit drama'), false);
    assert.equal(fieldShows('AI stori', 'AI story'), true);
    assert.equal(fieldShows('AI st', 'AI story'), false);
    assert.equal(fieldShows('', 'AI'), false);
});

/**
 * A fake phone walking the real screens: `next` gives the screen after a tap
 * (the tap's point, in points), typing moves the field on.
 */
function walk(start: Shot, next: (screen: Shot, tap: { x: number; y: number }) => Shot, typed: (screen: Shot, text: string) => Shot = (screen) => screen) {
    let screen = start;
    const taps: { on: Shot; x: number; y: number }[] = [];
    const texts: string[] = [];
    const context = {
        scale: SCALE,
        coordinates: coordinatesForProfile('iphonese3'),
        window: { width: 375, height: 667 },
        screenshot: () => shot(screen),
        touch: {
            udid: 'fake',
            async perform(actions: readonly PointerAction[]) {
                const move = actions.find((action) => action.type === 'pointerMove') as Extract<PointerAction, { type: 'pointerMove' }>;
                taps.push({ on: screen, x: move.x, y: move.y });
                screen = next(screen, move);
            },
        },
        phone: {
            async typeText(text: string) {
                texts.push(text);
                screen = typed(screen, text);
                return { text, keystrokes: text.length, typos: 0 };
            },
        },
    } as unknown as AppContext;
    const deps = { railVisible: async () => screen === 'feed' || screen === 'feed-back', sleep: async () => {} };
    return { context, deps, taps, texts, get screen() { return screen; }, jump(to: Shot) { screen = to; } };
}

const near = (tap: { x: number; y: number }, x: number, y: number, slack: number) => Math.abs(tap.x - x) <= slack && Math.abs(tap.y - y) <= slack;

// What the app did on the SE3: player → Videos → Top → search page (keyboard) → keyboard closed → For You.
const BACK_STEPS: Partial<Record<Shot, Shot>> = {
    'player-2': 'results-videos', 'results-videos': 'results-top', 'results-top': 'search-page-keyboard',
    'search-page-keyboard': 'search-page', 'search-page': 'feed-back',
};

test('leaving search: "<" five times from the player, never once on For You', async () => {
    const phone = walk('player-2', (screen, tap) => {
        assert.ok(near(tap, 22, 42, 6), `tap at ${JSON.stringify(tap)} on ${screen}`);
        return BACK_STEPS[screen] ?? screen;
    });
    const { backTaps } = await leaveTikTokSearch(phone.context, phone.deps);
    assert.equal(backTaps, 5);
    assert.equal(phone.screen, 'feed-back');
    assert.ok(phone.taps.every((tap) => tap.on !== 'feed' && tap.on !== 'feed-back'));
});

test('leaving search when the back taps stop working: AppStuckError after a bounded number of taps', async () => {
    const phone = walk('results-top', (screen) => screen);
    await assert.rejects(leaveTikTokSearch(phone.context, phone.deps), AppStuckError);
    assert.equal(phone.taps.length, 8);
});

test('opening search: icon, typed query checked in the field, sent, Videos tab, a first-row result', async () => {
    const phone = walk('feed', (screen, tap) => {
        if (screen === 'feed') { assert.ok(near(tap, 347, 42, 6), `search icon tap ${JSON.stringify(tap)}`); return 'search-page-keyboard'; }
        if (screen === 'results-top') { assert.ok(near(tap, 241, 86, 8), `Videos tab tap ${JSON.stringify(tap)}`); return 'full-results-videos-loading'; }
        if (screen === 'full-results-videos-white-cards') {
            assert.ok(near(tap, 94, 255, 25) || near(tap, 281, 255, 25), `result tap ${JSON.stringify(tap)}`);
            return 'player-1';
        }
        throw new Error(`unexpected tap on ${screen}`);
    }, (screen, text) => (text === '\n' ? 'results-top' : screen === 'search-page-keyboard' ? 'full-search-page-typed' : screen));
    // The grid loads after a couple of looks at the spinner.
    let spinnerLooks = 0;
    const screenshot = phone.context.screenshot;
    phone.context.screenshot = async () => {
        if (phone.screen === 'full-results-videos-loading' && ++spinnerLooks > 2) phone.jump('full-results-videos-white-cards');
        return screenshot();
    };
    await openTikTokSearch(phone.context, 'fruit drama', phone.deps);
    assert.deepEqual(phone.texts, ['fruit drama', '\n']);
    assert.equal(phone.screen, 'player-1');
    assert.equal(phone.taps.length, 3);
});

test('opening search refuses to send when the field does not show the query, and goes back to For You', async () => {
    const phone = walk('feed', (screen) => (screen === 'feed' ? 'search-page-keyboard' : BACK_STEPS[screen] ?? screen));
    await assert.rejects(openTikTokSearch(phone.context, 'fruit drama', phone.deps), /field does not show the query/);
    assert.deepEqual(phone.texts, ['fruit drama'], 'sent it anyway');
    assert.equal(phone.screen, 'feed-back');
});

test('opening search from somewhere other than For You throws without a tap', async () => {
    const phone = walk('results-top', (screen) => screen);
    await assert.rejects(openTikTokSearch(phone.context, 'fruit drama', phone.deps), /not on the For You feed/);
    assert.equal(phone.taps.length, 0);
});
