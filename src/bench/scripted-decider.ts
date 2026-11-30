// Farm Bench's stand-in for the model (npm run bench:e2e without
// --model-decisions): free, and the same plan every run for the same screen.
//
// It finds which scenario screen it is shown (src/bench/fingerprint.ts) and
// follows that screen's label: a screen labelled `skip-…` is skipped (the
// session should have skipped it in code already; the model would too).
// Every other screen gets a fixed engagement script keyed on its place in the
// scenario's order, so a short run still likes, watches and skips:
//
//   position 0, 3, 6, … : short watch + like (when the screen has a like button that is off)
//   position 1, 4, 7, … : short watch
//   position 2, 5, 8, … : skip
//
// and one comment, on the first screen whose comment button leads to a
// comment sheet with a text box (when a comment text is given). The session's
// own humanising (timings, the odd dropped like or comment) still applies.

import type { Decider, DecisionInput, ModelDecision } from '../agent/model.js';
import type { AgentPlan } from '../agent/plan.js';
import { fingerprint, matchFingerprint, type ScreenPrint } from './fingerprint.js';
import type { Scenario, ScenarioScreen } from './scenario.js';

export const SCRIPTED_PROVIDER = 'scripted';
/** The comment the scripted decider leaves: already in the farm's comment style (lowercase, no punctuation). */
export const SCRIPTED_COMMENT = 'trop bien cette video';
/** When the like lands after the decision (the session adds its own jitter). */
const LIKE_AT_MS = 900;

/** Whether the screen's comment button opens a comment sheet the farm can type in. */
export function canCommentOn(screen: ScenarioScreen, scenario: Pick<Scenario, 'screens'>): boolean {
    const target = screen.next.comment;
    if (!screen.controls.comment || !target) return false;
    return Boolean(scenario.screens.find((entry) => entry.id === target)?.textInput);
}

/** The plan for a screen (undefined: not recognised). Pure. */
export function scriptedPlan(
    screen: ScenarioScreen | undefined,
    scenario: Pick<Scenario, 'screens' | 'order'>,
    options: { comment?: string } = {},
): AgentPlan {
    const watch: AgentPlan = { onNiche: 0.6, watch: 'short', likeAtMs: null, save: false };
    if (!screen) return watch;
    if (screen.decision?.startsWith('skip-') || screen.decision === 'tap-past') return { onNiche: 0, watch: 'skip', likeAtMs: null, save: false };
    if (options.comment) {
        const first = scenario.order.map((id) => scenario.screens.find((entry) => entry.id === id)).find((entry) => entry && canCommentOn(entry, scenario));
        // Comments only follow a full watch (plan.ts).
        if (first?.id === screen.id) return { onNiche: 0.9, watch: 'full', likeAtMs: null, save: false, comment: options.comment };
    }
    const position = Math.max(0, scenario.order.indexOf(screen.id));
    switch (position % 3) {
        case 0:
            return screen.controls.like && screen.controls.like.on !== true
                ? { onNiche: 0.85, watch: 'short', likeAtMs: LIKE_AT_MS, save: false }
                : watch;
        case 1:
            return watch;
        default:
            return { onNiche: 0.2, watch: 'skip', likeAtMs: null, save: false };
    }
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

    constructor(
        private readonly scenario: Pick<Scenario, 'screens' | 'order'>,
        private readonly prints: readonly ScreenPrint[],
        private readonly options: { comment?: string } = {},
    ) {}

    async decide(observation: DecisionInput): Promise<ModelDecision> {
        const started = Date.now();
        const match = matchFingerprint(await fingerprint(observation.image), this.prints);
        const screen = match ? this.scenario.screens.find((entry) => entry.id === match.id) : undefined;
        const plan = scriptedPlan(screen, this.scenario, this.options);
        this.choices.push({ video: observation.video, ...(match ? { screenId: match.id, distance: match.distance } : {}), plan });
        return {
            plan, foreign: false, ms: Date.now() - started, provider: SCRIPTED_PROVIDER,
            raw: JSON.stringify({ scripted: true, screen: match?.id ?? null, distance: match ? Math.round(match.distance * 1000) / 1000 : null }),
        };
    }
}
