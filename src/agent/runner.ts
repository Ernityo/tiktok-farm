// Agentic doomscroll (TikTok, Facebook Reels or Instagram Reels) driven by a
// vision model on OpenRouter instead of a Claude Code session. Ads, shop
// posts and non-Reel cards are skipped in code; every other video is judged
// by the model in one stateless call.
//
//   npm run agent:scroll -- [--app tiktok|facebook|instagram] --account @handle --minutes 10 [--mode normal|warmup1|warmup2] [--personality casual] [--language French] [--udid ...] [--niche "..."] [--swipe-style right-thumb|left-thumb|left-index|right-index|fixed] [--force-preflight]
//
// Before the app opens, the preflight (src/agent/preflight.ts) checks the phone, the
// model and a Farm Bench run, and stops with the reasons when something is off. A pass
// counts until 30 min after the last doomscroll on the phone ended; --force-preflight
// runs the full checks anyway.
//
// --mode picks the kind of session (src/agent/scroll-modes.ts):
//   normal   (default) niche based, at most 1 comment, 0-1 follow
//   warmup1  profile based (the niche's persona), at most 1 comment, 2-3 follows
//   warmup2  niche based, at most 3 comments, 5-10 follows
// Likes, saves and watch lengths come from --personality and from how well each
// video matches. The warm-up modes watch like the person behind a fresh account:
// off-niche videos the persona would enjoy are watched instead of skipped, and
// long skip streaks are broken. The search detour is the warm-up task's only
// (npm run agent:warmup).
//
// TikTok: after the first video or two the session checks the account on the
// Profile tab and switches to --account if the phone is on another one.
// Facebook/Instagram: --account only picks the niche (that app's niche for the
// handle, else its TikTok niche); or pass --niche. They like but never save.
// Every mode comments on every app, rarely (AGENT_COMMENT_CHANCE raises the rate),
// up to the mode's cap; skimmers never comment.
//
// --language is the language videos must be in (the phone's language: TikTok
// shows a translation link on anything else); other videos are skipped.
//
// Needs OPENROUTER_API_KEY; AGENT_MODEL overrides the model.

import { parseArgs } from 'node:util';

import { AGENT_APPS, DEFAULT_AGENT_MODEL, OpenRouterDecider, systemPrompt, type AgentApp } from './model.js';
import type { Personality } from '../tiktok/doomscroll-profile.js';
import { SWIPE_STYLES, type SwipeStyle } from '../devices/swipe-profiles.js';
import { AGENT_ADAPTERS } from './adapters.js';
import { runSession } from './loop.js';
import { AgentSession } from './session.js';
import { followsFor, parseScrollMode, REAL_PERSON_SKIP_STREAK, SCROLL_MODES } from './scroll-modes.js';

const PERSONALITIES: readonly Personality[] = ['skimmer', 'casual', 'engaged'];

const { values } = parseArgs({
    options: {
        app: { type: 'string', default: 'tiktok' },
        account: { type: 'string' },
        minutes: { type: 'string', default: '10' },
        personality: { type: 'string', default: 'casual' },
        udid: { type: 'string' },
        niche: { type: 'string' },
        language: { type: 'string', default: 'French' },
        'swipe-style': { type: 'string' },
        mode: { type: 'string', default: 'normal' },
        'force-preflight': { type: 'boolean', default: false },
    },
});
const swipeStyle = values['swipe-style'] as SwipeStyle | undefined;
if (swipeStyle !== undefined && !(SWIPE_STYLES as readonly string[]).includes(swipeStyle)) {
    throw new Error(`--swipe-style must be one of ${SWIPE_STYLES.join(', ')}`);
}

const app = values.app as AgentApp;
if (!(AGENT_APPS as readonly string[]).includes(app)) throw new Error(`--app must be one of ${AGENT_APPS.join(', ')}`);

const minutes = Number.parseInt(values.minutes, 10);
if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60) throw new Error('--minutes must be 1-60');
const personality = values.personality as Personality;
if (!PERSONALITIES.includes(personality)) throw new Error(`--personality must be one of ${PERSONALITIES.join(', ')}`);
const mode = parseScrollMode(values.mode);
const spec = SCROLL_MODES[mode];
const follows = AGENT_ADAPTERS[app].follow ? followsFor(mode) : 0;
const apiKey = process.env.OPENROUTER_API_KEY;
if (!apiKey) throw new Error('Set OPENROUTER_API_KEY in .env');
const model = process.env.AGENT_MODEL || DEFAULT_AGENT_MODEL;

const startOptions = {
    minutes,
    personality,
    ...(values.account ? { account: values.account } : {}),
    ...(values.udid ? { udid: values.udid } : {}),
    ...(values.niche ? { niche: { description: values.niche, keywords: [], avoid: [] } } : {}),
    ...(swipeStyle ? { swipeStyle } : {}),
    goal: spec.goal,
    follows,
    // TikTok comments only when asked (its adapter's commentsOptIn): every mode asks.
    comments: true,
    maxComments: spec.maxComments,
    meta: { mode },
    preflight: values['force-preflight'] ? 'force' as const : 'auto' as const,
};
let started: Awaited<ReturnType<typeof AgentSession.start>>;
try {
    started = await AgentSession.start({ ...startOptions, adapter: AGENT_ADAPTERS[app], source: 'runner' });
} catch (error) {
    console.error(`[scroll] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
}
const { session, observation: first } = started;
const decider = new OpenRouterDecider(apiKey, model, systemPrompt(session.niche, personality, values.language, app, {
    goal: spec.goal, follows: follows > 0, comments: true, noOcrText: true, realPerson: spec.realPerson,
}));
console.log(`[scroll] ${app} · ${session.account ?? 'current account'} · ${spec.label} · ${personality} · ${minutes} min · ${model}\n[scroll] niche: ${session.niche.description}${session.niche.avoid.length ? ` · avoid: ${session.niche.avoid.join(', ')}` : ''} · language: ${values.language}`);
console.log(`[scroll] ${follows ? `${follows} follow${follows > 1 ? 's' : ''}` : 'no follows'} · at most ${spec.maxComments} comment${spec.maxComments > 1 ? 's' : ''}`);

let stopping = false;
process.once('SIGINT', () => {
    stopping = true;
    console.log('\n[scroll] stopping after this video…');
});

const { summary, error } = await runSession(session, first, decider, {
    model, shouldStop: () => stopping, log: (line) => console.log(`[scroll] ${line}`),
    ...(spec.realPerson ? { skipStreak: REAL_PERSON_SKIP_STREAK } : {}),
});
if (error) {
    console.error(`[scroll] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
}

if (summary.reason === 'verification') {
    console.error(`[scroll] verification screen ("${summary.verification}"): the account is paused. Check the phone, then: npm run agent:resume -- --account ${session.account ?? '<handle>'}`);
    process.exitCode = 1;
}
console.log(`[scroll] done: ${JSON.stringify(summary)}`);
process.exit();
