// The farm's normal agent session (src/agent/session.ts + loop.ts, as
// `npm run agent:scroll` wires them in src/agent/runner.ts), pointed at
// Farm Bench. Kept apart from e2e.ts so the orchestration can be tested with
// a fake session and this file (which needs the phone) is only loaded for real runs.

import { AGENT_ADAPTERS } from '../agent/adapters.js';
import { runSession } from '../agent/loop.js';
import { DEFAULT_AGENT_MODEL, OpenRouterDecider, systemPrompt, type Decider } from '../agent/model.js';
import { AgentSession, type BenchSessionOptions } from '../agent/session.js';
import type { Niche } from '../tiktok/niche.js';
import type { AgentRunner } from './e2e.js';

/** The bench has no account: the model judges against this (the scripted decider ignores it). */
export const BENCH_NICHE: Niche = { description: 'everyday short videos: food, travel, sport, humour, lifestyle', keywords: [], avoid: [] };
/** Shortest watches (plan.ts WATCH_RANGES), so a run stays short. */
const PERSONALITY = 'skimmer';
/** The session's time limit; --videos ends it long before. */
const MINUTES = 15;

const ENV_BY_APP = { tiktok: 'TIKTOK_BUNDLE_ID', instagram: 'INSTAGRAM_BUNDLE_ID', facebook: 'FACEBOOK_BUNDLE_ID' } as const;

/** What a dry-run test swaps in (BenchSessionOptions.connect: a fake Farm Bench instead of the phone). */
export interface FarmSessionOverrides {
    connect?: BenchSessionOptions['connect'];
}

/** The farm session runner; `overrides` only in tests. */
export function farmSessionRunner(overrides: FarmSessionOverrides = {}): AgentRunner {
    return (params) => runFarmSessionWith(params, overrides);
}

export const runFarmSession: AgentRunner = (params) => runFarmSessionWith(params, {});

async function runFarmSessionWith(params: Parameters<AgentRunner>[0], overrides: FarmSessionOverrides): ReturnType<AgentRunner> {
    // The app's bundle ID points at Farm Bench, for this process only. The adapters read
    // theirs when first imported, so the adapter used here also gets it directly.
    for (const name of Object.values(ENV_BY_APP)) process.env[name] = params.bundleId;
    // A short run never reaches the 5-minute comment warm-up (the scripted plan's exactPlan skips it anyway).
    if (params.comments) process.env.AGENT_COMMENT_WARMUP_MIN = '0';
    const adapter = { ...AGENT_ADAPTERS[params.app], bundleId: params.bundleId };
    const { session, observation } = await AgentSession.start({
        adapter,
        minutes: MINUTES,
        personality: PERSONALITY,
        udid: params.udid,
        niche: BENCH_NICHE,
        noComments: !params.comments,
        // TikTok only comments when asked (its adapter's commentsOptIn).
        ...(params.comments ? { comments: true } : {}),
        ...(params.follows > 0 ? { follows: params.follows } : {}),
        source: 'bench',
        bench: {
            logDirectory: params.logDirectory, wrapContext: params.wrapContext, exactPlan: params.exactPlan,
            ...(params.controlBackend ? { controlBackend: params.controlBackend } : {}),
            ...(params.coordinateProfile ? { coordinateProfile: params.coordinateProfile } : {}),
            ...(overrides.connect ? { connect: overrides.connect } : {}),
        },
    });
    let decider: Decider;
    let model: string;
    if (params.decisions.kind === 'model') {
        model = process.env.AGENT_MODEL || DEFAULT_AGENT_MODEL;
        decider = new OpenRouterDecider(params.decisions.apiKey, model, systemPrompt(session.niche, PERSONALITY, 'French', params.app, { noOcrText: true }));
    } else {
        model = 'scripted';
        decider = params.decisions.decider;
    }
    // runSession asks before each video: stop once `videos` have been carried out.
    let asked = 0;
    const { summary, error } = await runSession(session, observation, decider, {
        model,
        shouldStop: () => ++asked > params.videos,
        log: params.log,
    });
    return {
        logDirectory: summary.logDirectory,
        summary: summary as unknown as Record<string, unknown>,
        ...(error ? { error: error instanceof Error ? error.message : String(error) } : {}),
    };
}
