// The swipe order of an end-to-end scenario, made to look like a real feed
// (npm run bench:e2e, docs/bench-replay.md): it starts on a normal video, then
// ads, LIVE previews, follow cards, shop promos and the ads-choice prompt are
// spread between normal videos, never two in a row while there are videos
// left to put between them. Profiles, comment sheets and keyboards are never
// swiped to: they are only in the scenario when a screen in the order links to
// them (a `next` link), and so are other link targets (a liked version).
// Two screens of the same Instagram Reel (expect.reelId) are never next to
// each other.
//
// Seeded: the same screens and seed give the same order every run.

/** What the feed order needs to know about a screen. */
export interface FeedScreen {
    id: string;
    /** The manifest's screen kind (feed, ad, live-preview, ...). */
    screen: string;
    /** expect.decision */
    decision?: string;
    /** expect.isAd */
    isAd?: boolean;
    next?: Record<string, string>;
    /** expect.reelId: Instagram's "Reel de <account>" (several screens can be the same Reel at other moments). */
    reelId?: string;
}

export type FeedRole = 'video' | 'ad' | 'break' | 'linked-only';

/** Screens never swiped to: reached only through a link. */
const LINKED_ONLY = new Set(['own-profile', 'creator-profile', 'comment-sheet', 'keyboard', 'ad-browser']);
/** Links that move along the feed (not to another state of the same screen). */
const FEED_LINKS = new Set(['swipeUp', 'swipeDown']);
export const DEFAULT_FEED_SEED = 1;

export function feedRole(screen: FeedScreen): FeedRole {
    if (LINKED_ONLY.has(screen.screen)) return 'linked-only';
    if (screen.screen === 'ad' || screen.isAd === true || screen.decision === 'skip-ad') return 'ad';
    if ((screen.screen === 'feed' || screen.screen === 'home-feed') && !screen.decision?.startsWith('skip-') && screen.decision !== 'tap-past') return 'video';
    return 'break';
}

/** mulberry32: a small seeded random generator. */
export function seededRandom(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

export function shuffled<T>(items: readonly T[], random: () => number): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
}

export interface FeedOrder {
    /** Swipe order; the first is the start screen. */
    order: string[];
    /** Screens kept only because a screen in the order links to them (directly or through another linked screen). */
    linked: string[];
    /** Screens dropped: not swiped to and nothing in the order links to them. */
    dropped: Array<{ id: string; why: string }>;
}

/**
 * Orders the screens like a feed. Videos first and between everything else;
 * the breaks alternate ads and the other kinds (LIVE, follow card, shop,
 * ads-choice), so the first few screens already hold a bit of each.
 */
export function feedOrder(screens: readonly FeedScreen[], seed = DEFAULT_FEED_SEED): FeedOrder {
    const random = seededRandom(seed);
    const ids = new Set(screens.map((screen) => screen.id));
    // A screen another screen links to by a button (a liked version, a comment sheet) is a state of that screen, not a feed item.
    // Links out of a profile, comment sheet or keyboard lead back to the video they were opened from: that stays a feed item.
    const linkTargets = new Set<string>();
    for (const screen of screens) {
        if (feedRole(screen) === 'linked-only') continue;
        for (const [action, target] of Object.entries(screen.next ?? {})) {
            if (!FEED_LINKS.has(action) && ids.has(target) && target !== screen.id) linkTargets.add(target);
        }
    }
    const candidates = screens.filter((screen) => feedRole(screen) !== 'linked-only' && !linkTargets.has(screen.id));
    const videos = shuffled(candidates.filter((screen) => feedRole(screen) === 'video'), random).map((screen) => screen.id);
    const ads = shuffled(candidates.filter((screen) => feedRole(screen) === 'ad'), random).map((screen) => screen.id);
    const others = shuffled(candidates.filter((screen) => feedRole(screen) === 'break'), random).map((screen) => screen.id);

    // The breaks, alternating ads and the rest (ads first), each list in its shuffled order.
    const breaks: string[] = [];
    for (let i = 0; i < Math.max(ads.length, others.length); i++) {
        if (i < ads.length) breaks.push(ads[i]!);
        if (i < others.length) breaks.push(others[i]!);
    }

    const order: string[] = [];
    if (!videos.length) {
        order.push(...breaks);
    } else {
        // After each video, a share of the breaks: one each while they last, evenly
        // spread when there are fewer breaks than videos; any extra goes after the last videos.
        const n = videos.length;
        const m = breaks.length;
        const slots = Array.from({ length: n }, (_, i) => (m >= n ? 1 : Math.floor(((i + 1) * m) / n) - Math.floor((i * m) / n)));
        if (m > n) for (let extra = 0; extra < m - n; extra++) slots[n - 1 - (extra % n)]! += 1;
        let next = 0;
        videos.forEach((video, i) => {
            order.push(video);
            for (let k = 0; k < slots[i]!; k++) order.push(breaks[next++]!);
        });
    }

    separateSameReel(order, new Map(screens.map((screen) => [screen.id, screen])));

    // Screens reached by a link from the order (and from those, and so on).
    const byId = new Map(screens.map((screen) => [screen.id, screen]));
    const reached = new Set(order);
    const queue = [...order];
    const linked: string[] = [];
    while (queue.length) {
        const screen = byId.get(queue.shift()!);
        for (const target of Object.values(screen?.next ?? {})) {
            if (!ids.has(target) || reached.has(target)) continue;
            reached.add(target);
            linked.push(target);
            queue.push(target);
        }
    }
    const dropped = screens.filter((screen) => !reached.has(screen.id)).map((screen) => ({
        id: screen.id,
        why: feedRole(screen) === 'linked-only'
            ? `${screen.screen} screens are never swiped to, and no screen in the feed links to it`
            : 'only reached through a link, and no screen in the feed links to it',
    }));
    return { order, linked, dropped };
}

/**
 * Two screens of the same Reel one after the other look, to the session, like
 * a swipe that didn't move the feed on (same caption, same "Reel de …"): it
 * would swipe again and skip the next screen unseen. Swaps the second one (or
 * else the first) with the nearest screen of the same role, later ones first,
 * where neither of the two then sits next to its own Reel. Only Instagram labels `reelId`; other
 * orders are unchanged.
 */
export function separateSameReel(order: string[], byId: ReadonlyMap<string, FeedScreen>): void {
    const reelAt = (index: number) => (index >= 0 && index < order.length ? byId.get(order[index]!)?.reelId : undefined);
    const clash = (index: number) => {
        const own = reelAt(index);
        return own !== undefined && (reelAt(index - 1) === own || reelAt(index + 1) === own);
    };
    /** Swaps the screen at `at` with the nearest one of the same role (later ones first) that leaves neither next to its own Reel. */
    const moveAway = (at: number): boolean => {
        const role = feedRole(byId.get(order[at]!)!);
        const candidates = [
            ...Array.from({ length: order.length - at - 1 }, (_, k) => at + 1 + k),
            ...Array.from({ length: at }, (_, k) => at - 1 - k),
        ];
        for (const j of candidates) {
            const other = byId.get(order[j]!)!;
            if (feedRole(other) !== role || other.reelId === reelAt(at)) continue;
            [order[at], order[j]] = [order[j]!, order[at]!];
            if (!clash(at) && !clash(j)) return true;
            [order[at], order[j]] = [order[j]!, order[at]!];
        }
        return false;
    };
    for (let i = 1; i < order.length; i++) {
        if (reelAt(i) === undefined || reelAt(i) !== reelAt(i - 1)) continue;
        if (!moveAway(i)) moveAway(i - 1);
    }
}
