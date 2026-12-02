// The three kinds of agentic doomscroll session. A mode fixes what the session
// teaches the feed (the persona or the niche), its follows and its comment cap;
// everything else (watch lengths, likes, saves, how often a comment is even
// considered) still comes from the personality and from how well each video
// matches.
//
//   warmup1  profile based (the niche's persona), at most 1 comment, 2-3 follows
//   warmup2  niche based, at most 3 comments, 5-10 follows
//   normal   niche based, at most 1 comment, 0-1 follow
//
// The warm-up uses warmup1 on its persona days, warmup2 on its niche days and
// normal once it is done (modeForPhase).

import type { ScrollGoal } from './model.js';
import type { WarmupPhase } from '../tiktok/warmup.js';

export const SCROLL_MODE_NAMES = ['warmup1', 'warmup2', 'normal'] as const;
export type ScrollMode = typeof SCROLL_MODE_NAMES[number];

export interface ScrollModeSpec {
    label: string;
    goal: ScrollGoal;
    /** Follows per session, picked at random in this range (inclusive). */
    follows: readonly [number, number];
    /** Comments per session at most (the personality's comment rate still applies, so often fewer). */
    maxComments: number;
    /**
     * Watch like the person behind a fresh account rather than a filter
     * (off-niche videos the persona enjoys are watched, long skip streaks broken).
     */
    realPerson: boolean;
}

export const SCROLL_MODES: Record<ScrollMode, ScrollModeSpec> = {
    warmup1: { label: 'warm-up 1 (profile)', goal: 'persona', follows: [2, 3], maxComments: 1, realPerson: true },
    warmup2: { label: 'warm-up 2 (niche)', goal: 'niche', follows: [5, 10], maxComments: 3, realPerson: true },
    normal: { label: 'normal', goal: 'niche', follows: [0, 1], maxComments: 1, realPerson: false },
};

/** Model skips in a row before the next video is watched briefly anyway (warm-up modes only; see runSession). */
export const REAL_PERSON_SKIP_STREAK: [number, number] = [3, 6];

export function parseScrollMode(value: string): ScrollMode {
    if ((SCROLL_MODE_NAMES as readonly string[]).includes(value)) return value as ScrollMode;
    throw new Error(`mode must be one of ${SCROLL_MODE_NAMES.join(', ')}; received "${value}"`);
}

/** The mode a warm-up session runs on a day of this phase. */
export function modeForPhase(phase: WarmupPhase): ScrollMode {
    return phase === 'persona' ? 'warmup1' : phase === 'niche' ? 'warmup2' : 'normal';
}

/** Follows for one session of this mode. */
export function followsFor(mode: ScrollMode, random: () => number = Math.random): number {
    const [min, max] = SCROLL_MODES[mode].follows;
    return min + Math.floor(random() * (max - min + 1));
}
