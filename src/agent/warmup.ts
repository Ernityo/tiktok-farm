// One warm-up session (see src/tiktok/warmup.ts for the plan): works out the
// account's warm-up day and phase, then runs an agentic session per app, back
// to back in the order TikTok → Instagram → Facebook. Days 1-2 run scroll mode
// warmup1 (persona, at most 1 comment, 2-3 follows), days 3-5 warmup2 (niche,
// at most 3 comments, 5-10 follows), later days normal (see src/agent/scroll-modes.ts).
// Only TikTok searches (once a day) and checks/switches the account; on
// Instagram and Facebook the phone must already be on the account. Each app
// uses its own niche for the handle, else the TikTok one.
// An account without a saved warm-up runs scroll mode normal (past warm-up).
// One app failing doesn't stop the next. Run by the scheduler's "warmup"
// task, also for everyday sessions: --personality random picks one per run,
// --minutes-max picks a length in [--minutes, --minutes-max], --skip-chance
// skips the run now and then (3 daily schedules → 2-3 sessions a day).
// Also runnable by hand:
//
//   npm run agent:warmup -- --account @handle [--apps tiktok,instagram,facebook] [--minutes 10] [--minutes-max 13] [--personality casual|random] [--skip-chance 0.4] [--udid ...] [--phase persona|niche] [--dry-run] [--force-preflight]
//
// --minutes is per app. --dry-run prints what the sessions would do without touching the phone.
// Every session runs the preflight first (src/agent/preflight.ts); a failed preflight stops the
// warm-up (no other app runs). --force-preflight ignores a cached pass for the first app.
// Needs OPENROUTER_API_KEY; AGENT_MODEL overrides the model.

import path from 'node:path';
import { parseArgs } from 'node:util';

import { loadRegisteredDevices } from '../devices/registry.js';
import type { RegisteredDevice } from '../devices/registry.js';
import { AGENT_ADAPTERS } from './adapters.js';
import { DEFAULT_AGENT_MODEL, OpenRouterDecider, assertGoalFits, systemPrompt, type AgentApp, type ScrollGoal } from './model.js';
import { runSession } from './loop.js';
import { AgentSession, resolveDevice, type SearchDetour } from './session.js';
import { PreflightFailedError } from './preflight.js';
import { followsFor, modeForPhase, REAL_PERSON_SKIP_STREAK, SCROLL_MODES, type ScrollMode } from './scroll-modes.js';
import { describePause, loadPauses, pauseFor } from './verification.js';
import type { Personality } from '../tiktok/doomscroll-profile.js';
import { nicheForAccount, normalizeHandle, type Niche } from '../tiktok/niche.js';
import { searchedOn, warmupRuns } from '../tiktok/warmup-history.js';
import {
    localDate, WARMUP_PLAN, warmupApps, warmupDay, warmupForAccount, warmupPhase, type WarmupPhase, type WarmupState,
} from '../tiktok/warmup.js';

const PERSONALITIES: readonly Personality[] = ['skimmer', 'casual', 'engaged'];
/** How often --personality random picks each one: mostly casual. */
const RANDOM_PERSONALITY_WEIGHTS: ReadonlyArray<[Personality, number]> = [['casual', 0.6], ['engaged', 0.25], ['skimmer', 0.15]];

export function randomPersonality(random: () => number = Math.random): Personality {
    let roll = random();
    for (const [personality, weight] of RANDOM_PERSONALITY_WEIGHTS) {
        roll -= weight;
        if (roll < 0) return personality;
    }
    return 'casual';
}
/** A search query longer than this is too long to type; a niche description is only used when shorter. */
const MAX_QUERY_CHARS = 40;

const between = (min: number, max: number) => Math.round(min + Math.random() * (max - min));
const formatLength = (ms: number) => `${Math.floor(ms / 60_000)} min ${String(Math.round(ms / 1000) % 60).padStart(2, '0')} s`;

export interface WarmupSessionPlan {
    day: number;
    phase: WarmupPhase;
    mode: ScrollMode;
    goal: ScrollGoal;
    follows: number;
    maxComments: number;
    search?: SearchDetour;
    /** Why there is no search in a niche-phase session. */
    noSearchReason?: string;
}

/** A search query from the niche: one of its keywords, else a short description. */
export function searchQuery(niche: Niche, random: () => number = Math.random): string | undefined {
    const keywords = niche.keywords.map((keyword) => keyword.replace(/^#/, '').trim()).filter(Boolean);
    if (keywords.length) return keywords[Math.floor(random() * keywords.length)];
    return niche.description.length <= MAX_QUERY_CHARS ? niche.description : undefined;
}

export async function planWarmupSession(
    device: RegisteredDevice, account: string, state: WarmupState | undefined, niche: Niche, options: { phase?: WarmupPhase; now?: Date } = {},
): Promise<WarmupSessionPlan> {
    const now = options.now ?? new Date();
    if (!state) {
        // No warm-up saved: the account is past it (or never had one), so an everyday normal session.
        const mode = modeForPhase('done');
        const spec = SCROLL_MODES[mode];
        return { day: 0, phase: 'done', mode, goal: spec.goal, follows: followsFor(mode), maxComments: spec.maxComments };
    }
    const day = warmupDay(state, now);
    if (day < 1 && !options.phase) throw new Error(`${account}'s warm-up starts on ${state.startedOn}`);
    const phase = options.phase ?? warmupPhase(day);
    const mode = modeForPhase(phase);
    const spec = SCROLL_MODES[mode];
    const base = { day, phase, mode, goal: spec.goal, follows: followsFor(mode), maxComments: spec.maxComments };
    if (phase !== 'niche') return base;

    if (searchedOn(await warmupRuns(device.udid, account, state), localDate(now, state.timezone))) return { ...base, noSearchReason: 'already searched today' };
    const query = searchQuery(niche);
    if (!query) return { ...base, noSearchReason: 'the niche has no keywords to search' };
    return {
        ...base,
        // Scroll For You 1-5 min first, then a handful of results.
        search: { query, afterMs: between(60_000, 300_000), videos: between(4, 8) },
    };
}

async function main(): Promise<void> {
    const { values } = parseArgs({
        options: {
            account: { type: 'string', default: process.env.WARMUP_ACCOUNT },
            apps: { type: 'string', default: process.env.WARMUP_APPS ?? 'tiktok' },
            minutes: { type: 'string', default: process.env.WARMUP_MINUTES ?? '10' },
            'minutes-max': { type: 'string', default: process.env.WARMUP_MINUTES_MAX },
            'skip-chance': { type: 'string', default: process.env.WARMUP_SKIP_CHANCE ?? '0' },
            personality: { type: 'string', default: process.env.WARMUP_PERSONALITY ?? 'casual' },
            language: { type: 'string', default: process.env.WARMUP_LANGUAGE ?? 'French' },
            udid: { type: 'string' },
            phase: { type: 'string' },
            'dry-run': { type: 'boolean', default: false },
            'force-preflight': { type: 'boolean', default: false },
        },
    });
    if (!values.account) throw new Error('Pass --account @handle (or WARMUP_ACCOUNT)');
    const account = normalizeHandle(values.account);
    const minMinutes = Number.parseInt(values.minutes, 10);
    if (!Number.isInteger(minMinutes) || minMinutes < 1 || minMinutes > 60) throw new Error('--minutes must be 1-60');
    const maxMinutes = values['minutes-max'] === undefined ? minMinutes : Number.parseInt(values['minutes-max'], 10);
    if (!Number.isInteger(maxMinutes) || maxMinutes < minMinutes || maxMinutes > 60) throw new Error('--minutes-max must be --minutes to 60');
    // Each app session gets its own length, to the second, anywhere in [min, max] minutes.
    const pickLengthMs = () => Math.round((minMinutes + Math.random() * (maxMinutes - minMinutes)) * 60) * 1000;
    const lengths = new Map<AgentApp, number>();
    const skipChance = Number(values['skip-chance']);
    if (!Number.isFinite(skipChance) || skipChance < 0 || skipChance >= 1) throw new Error('--skip-chance must be 0 to below 1');
    const personality = values.personality === 'random' ? randomPersonality() : values.personality as Personality;
    if (!PERSONALITIES.includes(personality)) throw new Error(`--personality must be random or one of ${PERSONALITIES.join(', ')}`);
    if (values.phase !== undefined && values.phase !== 'persona' && values.phase !== 'niche') throw new Error('--phase must be persona or niche');

    const apps = warmupApps(values.apps);
    for (const app of apps) lengths.set(app, pickLengthMs());

    const device = resolveDevice(await loadRegisteredDevices(), values.udid);
    if (apps.includes('tiktok')) AGENT_ADAPTERS.tiktok.checkAccount!(device, account);
    const state = warmupForAccount(device, account);
    // Each app's own niche for the handle, else the TikTok one.
    const nicheFor = (app: AgentApp) => nicheForAccount(device, account, AGENT_ADAPTERS[app].pluginId) ?? nicheForAccount(device, account);
    for (const app of apps) {
        if (!nicheFor(app)) throw new Error(`${account} has no ${AGENT_ADAPTERS[app].label} niche on this device: save one (device page → Niches)`);
    }
    const niche = nicheFor(apps[0]!)!;

    const paused = pauseFor(await loadPauses(), device.udid, account);
    if (paused) {
        console.log(`[warmup] PAUSED, nothing to do: ${describePause(paused)}. Check the phone, then: npm run agent:resume -- --account ${account}`);
        return;
    }
    if (!values.phase && state && warmupDay(state) < 1) {
        console.log(`[warmup] ${account}'s warm-up starts on ${state.startedOn}; nothing to do yet`);
        return;
    }
    if (!values['dry-run'] && skipChance > 0 && Math.random() < skipChance) {
        console.log(`[warmup] ${account}: skipping this session (skip chance ${Math.round(skipChance * 100)}%), nothing to do`);
        return;
    }
    const plan = await planWarmupSession(device, account, state, niche, values.phase ? { phase: values.phase as WarmupPhase } : {});
    for (const app of apps) assertGoalFits(nicheFor(app)!, plan.goal);
    // Every app follows (where its adapter can); only TikTok searches.
    const appPlan = (app: AgentApp) => ({
        follows: AGENT_ADAPTERS[app].follow ? plan.follows : 0,
        search: app === 'tiktok' ? plan.search : undefined,
    });
    const searchText = plan.search
        ? `search "${plan.search.query}" after ${Math.round(plan.search.afterMs / 1000)} s, ${plan.search.videos} results`
        : plan.noSearchReason ? `no search (${plan.noSearchReason})` : 'no search';
    const spec = SCROLL_MODES[plan.mode];
    console.log(`[warmup] ${account} · ${state ? `day ${plan.day} · ${plan.phase}` : 'no warm-up'} · ${spec.label} · ${plan.goal === 'persona' ? `persona: ${niche.persona}` : `niche: ${niche.description}`}`);
    for (const app of apps) {
        const { follows } = appPlan(app);
        const appSearch = app !== 'tiktok' || plan.phase !== 'niche' ? 'no search' : searchText;
        console.log(`[warmup] ${AGENT_ADAPTERS[app].label}: ${formatLength(lengths.get(app)!)} · ${personality} · ${follows ? `${follows} follows` : 'no follows'} · ${appSearch} · at most ${plan.maxComments} comment${plan.maxComments > 1 ? 's' : ''}`);
    }
    if (values['dry-run']) return;

    const apiKey = process.env.OPENROUTER_API_KEY;
    if (!apiKey) throw new Error('Set OPENROUTER_API_KEY in .env');
    const model = process.env.AGENT_MODEL || DEFAULT_AGENT_MODEL;

    let stopping = false;
    const stop = () => {
        stopping = true;
        console.log('[warmup] stopping after this video…');
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);

    const failed: AgentApp[] = [];
    for (const app of apps) {
        if (stopping) break;
        const adapter = AGENT_ADAPTERS[app];
        const { follows, search } = appPlan(app);
        const log = (line: string) => console.log(`[warmup] ${adapter.label}: ${line}`);
        const appNiche = nicheFor(app)!;
        log('starting');
        try {
            const { session, observation } = await AgentSession.start({
                adapter, minutes: Math.max(1, Math.round(lengths.get(app)! / 60_000)), lengthMs: lengths.get(app)!, personality, account, udid: device.udid, niche: appNiche,
                // TikTok comments only when asked (its adapter's commentsOptIn).
                goal: plan.goal, follows, comments: true, maxComments: plan.maxComments,
                ...(search ? { search } : {}),
                meta: { mode: plan.mode, ...(state ? { warmup: { day: plan.day, phase: plan.phase, startedOn: state.startedOn, apps } } : {}) },
                source: 'warmup',
                preflight: values['force-preflight'] && app === apps[0] ? 'force' : 'auto',
            });
            const decider = new OpenRouterDecider(apiKey, model, systemPrompt(appNiche, personality, values.language, app, {
                goal: plan.goal, follows: follows > 0, comments: true, noOcrText: true, realPerson: spec.realPerson,
            }));
            const { summary, error } = await runSession(session, observation, decider, {
                model, shouldStop: () => stopping, log, ...(spec.realPerson ? { skipStreak: REAL_PERSON_SKIP_STREAK } : {}),
            });
            const feed = app === 'tiktok' ? 'For You' : 'Reels';
            const share = `${Math.round(summary.feedOnNicheShare * 100)}% of ${summary.feedVideos} ${feed} videos on-${plan.goal === 'persona' ? 'persona' : 'niche'}`;
            const target = plan.phase === 'niche' ? ` (aim: ~${Math.round(WARMUP_PLAN.targetOnNicheShare * 100)}% by day ${WARMUP_PLAN.personaDays + WARMUP_PLAN.nicheDays})` : '';
            log(`done: ${share}${target} · ${summary.likes} likes · ${summary.saves} saves · ${summary.follows} follows · ${summary.comments} comments`
                + `${summary.search ? ` · search "${summary.search.query}": ${summary.search.videos} videos${summary.search.error ? ` (${summary.search.error})` : ''}` : ''}`);
            log(`summary: ${JSON.stringify(summary)}`);
            if (summary.reason === 'verification') {
                // The account is paused: no other app runs on it until someone checks the phone.
                console.error(`[warmup] ${adapter.label} showed a verification screen ("${summary.verification}"); ${account} is paused, skipping the other apps`);
                failed.push(app);
                process.exitCode = 1;
                break;
            }
            if (error) throw error;
        } catch (error) {
            failed.push(app);
            console.error(`[warmup] ${adapter.label}: ${error instanceof Error ? error.message : String(error)}`);
            if (error instanceof PreflightFailedError) {
                // The phone itself isn't fit to scroll: no other app runs either.
                console.error('[warmup] preflight failed: skipping the other apps');
                process.exitCode = 1;
                break;
            }
            if (app !== apps[apps.length - 1] && !stopping) console.log('[warmup] going on with the next app');
        }
    }
    // A retry would rerun every app, so the task only fails when none of them ran.
    if (process.exitCode) return;
    if (failed.length && failed.length === apps.length) process.exitCode = 1;
    else if (failed.length) console.log(`[warmup] finished with errors on ${failed.map((app) => AGENT_ADAPTERS[app].label).join(', ')}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
    try {
        await main();
    } catch (error) {
        console.error(`[warmup] ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
    }
    process.exit();
}
