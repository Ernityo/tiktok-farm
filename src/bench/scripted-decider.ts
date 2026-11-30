// Farm Bench's stand-in for the model (npm run bench:e2e without
// --model-decisions): free, and the same plan every run for the same scenario.
//
// The run's plan comes from src/bench/action-plan.ts: over the videos the farm
// carries out, each kind of action once where the screens allow it (like,
// save, follow with the +, follow from the profile, comment), the other videos
// watched briefly or skipped in turn, and screens labelled `skip-…` skipped.
// The decider finds which scenario screen it is shown (src/bench/fingerprint.ts)
// and answers with that screen's plan. The session carries the plan out as
// given (BenchSessionOptions.exactPlan): no random drops; its timings still vary.

import type { Decider, DecisionInput, ModelDecision } from '../agent/model.js';
import type { AgentPlan } from '../agent/plan.js';
import { labelSkips, planScriptedRun, type ScriptedRunPlan } from './action-plan.js';
import { fingerprint, matchFingerprint, type ScreenPrint } from './fingerprint.js';
import type { Scenario, ScenarioScreen } from './scenario.js';

export { canCommentOn, SCRIPTED_COMMENT } from './action-plan.js';

export const SCRIPTED_PROVIDER = 'scripted';

const WATCH: AgentPlan = { onNiche: 0.6, watch: 'short', likeAtMs: null, save: false };
const SKIP: AgentPlan = { onNiche: 0, watch: 'skip', likeAtMs: null, save: false };

/**
 * The plan for a screen (undefined: not recognised, a brief watch). A screen
 * outside the run's plan (shown past the planned videos) is watched briefly,
 * or skipped when its label says so. Pure.
 */
export function scriptedPlan(screen: ScenarioScreen | undefined, run: Pick<ScriptedRunPlan, 'screens'>): AgentPlan {
    if (!screen) return WATCH;
    const planned = run.screens.find((entry) => entry.screenId === screen.id);
    if (planned) return planned.plan;
    return labelSkips(screen) ? SKIP : WATCH;
}

export interface ScriptedChoice {
    video: number;
    screenId?: string;
    distance?: number;
    plan: AgentPlan;
}

export class ScriptedDecider implements Decider {
    /** Every call, in order (frames the session later skipped in code included). */
    readonly choices: ScriptedChoice[] = [];
    /** Screens whose action was already handed out: each action once, even when a screen comes back. */
    private readonly acted = new Set<string>();
    /** The swipe order: a video is one of these, never a linked screen with the same picture. */
    private readonly swiped: ReadonlySet<string>;

    constructor(
        private readonly scenario: Pick<Scenario, 'screens' | 'order'>,
        private readonly prints: readonly ScreenPrint[],
        readonly run: ScriptedRunPlan,
    ) {
        this.swiped = new Set(scenario.order);
    }

    /** A plan for a scenario on its own (tests): every screen, no comment. */
    static forScenario(scenario: Pick<Scenario, 'screens' | 'order'>, prints: readonly ScreenPrint[], options: { comment?: string } = {}): ScriptedDecider {
        const app = scenario.screens[0]?.app ?? 'tiktok';
        return new ScriptedDecider(scenario, prints, planScriptedRun(scenario, { app, videos: scenario.order.length, ...options }));
    }

    async decide(observation: DecisionInput): Promise<ModelDecision> {
        const started = Date.now();
        const match = matchFingerprint(await fingerprint(observation.image), this.prints, undefined, this.swiped);
        const screen = match ? this.scenario.screens.find((entry) => entry.id === match.id) : undefined;
        let plan = scriptedPlan(screen, this.run);
        if (screen) {
            const engaged = plan.likeAtMs != null || plan.save || plan.follow || Boolean(plan.comment);
            if (engaged && this.acted.has(screen.id)) plan = plan.watch === 'skip' ? SKIP : WATCH;
            else if (engaged) this.acted.add(screen.id);
        }
        this.choices.push({ video: observation.video, ...(match ? { screenId: match.id, distance: match.distance } : {}), plan });
        return {
            plan, foreign: false, ms: Date.now() - started, provider: SCRIPTED_PROVIDER,
            raw: JSON.stringify({ scripted: true, screen: match?.id ?? null, distance: match ? Math.round(match.distance * 1000) / 1000 : null }),
        };
    }
}
