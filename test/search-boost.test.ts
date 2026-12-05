import assert from 'node:assert/strict';
import test from 'node:test';

import { boostSearchPlan, isSearchMatch, SEARCH_BOOST, timePlan, type AgentPlan } from '../src/agent/plan.js';
import { MAX_QUERY_CHARS, searchQuery } from '../src/tiktok/search-query.js';
import { normalizeQuery } from '../src/tiktok/search.js';

const niche = {
    description: 'AI-generated fruit drama stories',
    keywords: ['fruit drama', 'AI fruit story', 'talking fruit', 'AI story', 'fruit soap opera', 'AI drama'],
    avoid: [],
};

/** A seeded random (mulberry32), so a run of draws is the same every time. */
function seeded(seed: number): () => number {
    return () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

test('search queries vary: many different ones, all built on a keyword, lower case, short enough', () => {
    const random = seeded(1);
    const queries = Array.from({ length: 200 }, () => searchQuery(niche, [], random)!);
    assert.ok(new Set(queries).size >= 30, `only ${new Set(queries).size} different queries`);
    const bare = queries.filter((query) => niche.keywords.some((keyword) => keyword.toLowerCase() === query)).length;
    // About 40% bare, the rest varied.
    assert.ok(bare > 40 && bare < 130, `${bare} bare of 200`);
    for (const query of queries) {
        assert.equal(query, query.toLowerCase());
        assert.ok(query.length <= MAX_QUERY_CHARS, query);
        assert.ok(niche.keywords.some((keyword) => query.includes(keyword.toLowerCase())), `${query} has no keyword`);
        assert.doesNotMatch(query, /\b(\w+) \1\b/, `${query} repeats a word`);
    }
});

test('a search query avoids the keywords of recent searches, and never repeats one exactly', () => {
    const random = seeded(7);
    const recent = ['fruit drama part 2', 'talking fruit', 'funny ai story'];
    for (let draw = 0; draw < 100; draw++) {
        const query = searchQuery(niche, recent, random)!;
        assert.ok(!recent.map(normalizeQuery).includes(normalizeQuery(query)), `repeated ${query}`);
        for (const used of ['fruit drama', 'talking fruit']) assert.ok(!` ${query} `.includes(` ${used} `), `${query} reuses "${used}"`);
    }
    // Every keyword used lately: any keyword again, but still not the exact same words.
    const all = niche.keywords.map((keyword) => keyword.toLowerCase());
    for (let draw = 0; draw < 50; draw++) {
        const query = searchQuery(niche, all, random)!;
        assert.ok(query.length > 0);
    }
});

test('search query fallbacks: a short description without keywords, nothing when it is too long', () => {
    assert.equal(searchQuery({ ...niche, keywords: [] }), niche.description);
    assert.equal(searchQuery({ ...niche, keywords: [], description: 'x'.repeat(60) }), undefined);
});

const plan = (fields: Partial<AgentPlan>): AgentPlan => ({ onNiche: 0.9, watch: 'short', ...fields });

test('an on-niche search result is watched in full; an off-niche one is left alone', () => {
    assert.equal(isSearchMatch(plan({ onNiche: SEARCH_BOOST.minOnNiche })), true);
    assert.equal(isSearchMatch(plan({ onNiche: 0.3 })), false);
    assert.equal(boostSearchPlan(plan({ watch: 'skip' }), 'casual', () => 0.99).watch, 'full');
    const off = plan({ onNiche: 0.2, watch: 'skip' });
    assert.equal(boostSearchPlan(off, 'casual', () => 0), off);
});

test('the boost adds likes, saves and follows at about twice the rate, never removes the model\'s', () => {
    const random = seeded(3);
    let likes = 0, saves = 0, follows = 0;
    const runs = 4000;
    for (let index = 0; index < runs; index++) {
        const boosted = boostSearchPlan(plan({}), 'casual', random);
        if (boosted.likeAtMs !== undefined) likes++;
        if (boosted.save) saves++;
        if (boosted.follow) follows++;
    }
    // casual: like 0.18, save 0.06 → 0.36 and 0.12 added.
    assert.ok(Math.abs(likes / runs - 0.36) < 0.03, `likes ${likes / runs}`);
    assert.ok(Math.abs(saves / runs - 0.12) < 0.02, `saves ${saves / runs}`);
    assert.ok(Math.abs(follows / runs - SEARCH_BOOST.followChance) < 0.03, `follows ${follows / runs}`);
    const kept = boostSearchPlan(plan({ likeAtMs: 1234, save: true, follow: true }), 'casual', () => 0.99);
    assert.equal(kept.likeAtMs, 1234);
    assert.equal(kept.save, true);
    assert.equal(kept.follow, true);
});

test('timePlan: the search rate factor doubles the like budget', () => {
    // casual likes 0.18: 10 judged allow 2 likes, 4 with the factor.
    const soFar = { judged: 9, likes: 2, saves: 0 };
    const liked = (rateFactor?: number) => timePlan(plan({ watch: 'full', likeAtMs: 3000 }), 'casual', soFar, () => 0.5, rateFactor ? { rateFactor } : {}).likeAtMs !== undefined;
    assert.equal(liked(), false);
    assert.equal(liked(SEARCH_BOOST.rateFactor), true);
});
