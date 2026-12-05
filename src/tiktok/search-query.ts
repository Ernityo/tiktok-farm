// What a session types into TikTok search. A person doesn't type the exact
// same words every day: the query is one of the niche's keywords, often with
// a word around it ("fruit drama part 2", "funny talking fruit"), and never
// one this account searched recently when there is another to choose.

import type { Niche } from './niche.js';
import { normalizeQuery } from './search.js';

/** A search query longer than this is too long to type; a niche description is only used when shorter. */
export const MAX_QUERY_CHARS = 40;

/** Words people add after a keyword when they look for more of a kind of video. */
export const QUERY_SUFFIXES = ['part 2', 'story', 'series', 'full story', 'episode 1', 'new', 'compilation', 'trend'] as const;
/** ... or before it. */
export const QUERY_PREFIXES = ['funny', 'new', 'best', 'viral'] as const;

/** Share of queries typed as the bare keyword; the rest get a suffix (most) or a prefix. */
const BARE_SHARE = 0.4;
const SUFFIX_SHARE = 0.35;

const pick = <T>(items: readonly T[], random: () => number): T => items[Math.floor(random() * items.length)]!;
const words = (text: string) => new Set(normalizeQuery(text).split(' ').filter(Boolean));

/** The keyword with a word added around it, or bare (lower case, as typed on a phone). */
function vary(keyword: string, random: () => number): string {
    const base = keyword.toLowerCase();
    const roll = random();
    if (roll < BARE_SHARE) return base;
    const has = words(base);
    if (roll < BARE_SHARE + SUFFIX_SHARE) {
        const suffix = pick(QUERY_SUFFIXES, random);
        return [...words(suffix)].some((word) => has.has(word)) ? base : `${base} ${suffix}`;
    }
    const prefix = pick(QUERY_PREFIXES, random);
    return has.has(prefix) ? base : `${prefix} ${base}`;
}

/**
 * A search query for the niche: a keyword not used in `recent` queries (any
 * if all were), maybe with a word around it, and never exactly a recent
 * query while another can be made. Without keywords, a short description is
 * used as is; undefined when there is nothing typeable.
 */
export function searchQuery(niche: Niche, recent: readonly string[] = [], random: () => number = Math.random): string | undefined {
    const keywords = niche.keywords.map((keyword) => keyword.replace(/^#/, '').trim()).filter((keyword) => keyword && keyword.length <= MAX_QUERY_CHARS);
    if (!keywords.length) return niche.description.length <= MAX_QUERY_CHARS ? niche.description : undefined;
    const used = new Set(recent.map(normalizeQuery));
    const recentWords = recent.map(normalizeQuery);
    // A keyword "used" when a recent query contains it.
    const fresh = keywords.filter((keyword) => !recentWords.some((query) => ` ${query} `.includes(` ${normalizeQuery(keyword)} `)));
    const pool = fresh.length ? fresh : keywords;
    for (let attempt = 0; attempt < 12; attempt++) {
        const query = vary(pick(pool, random), random);
        if (query.length <= MAX_QUERY_CHARS && !used.has(normalizeQuery(query))) return query;
    }
    return pick(pool, random).toLowerCase();
}
