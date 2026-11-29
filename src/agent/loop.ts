// The decide → step loop shared by the CLI runner and the scheduled warm-up:
// every video is judged by the model in one stateless call (or skipped in
// code), then carried out by the session. The call starts as soon as the
// frame is captured, while the session OCRs the caption and runs its checks;
// when those skip the video, the model's answer is dropped. So the model gets
// the images only, no OCR text: build its prompt with `noOcrText`.
// AGENT_EARLY_DECIDE=0 waits for the OCR and the checks first (the old order).

import { FrameComparer } from './frame-compare.js';
import type { DecisionRecord } from './dataset.js';
import { ModelReplyError, type DecisionInput, type ModelDecision, type OpenRouterDecider } from './model.js';
import type { AgentPlan } from './plan.js';
import type { AgentSession, Frame, Observation, SessionSummary, StepTrace } from './session.js';
import { earlyDecideEnabled } from './trace.js';

/** Consecutive model failures before the session is stopped. */
const MAX_MODEL_FAILURES = 3;

/** The `verification` reason logged and stored in the pause when the model, not the OCR, spotted the screen. */
const MODEL_SAW_VERIFICATION = 'verification screen (seen by the model)';

const SKIP: AgentPlan = { onNiche: 0, watch: 'skip', likeAtMs: null, save: false };

/** The model's input: screenshot, caption crop and counts; no OCR text or ad flag (ads are skipped in code). */
function modelInput({ video, image, captionImage, engagement }: Frame): DecisionInput {
    return { video, image, captionImage, engagement, isAd: false };
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A model call that failed twice, with what the attempts sent and got (for the dataset row). */
class ModelFailure extends Error {
    constructor(readonly cause: unknown, readonly failedAttempts: string[]) {
        super(message(cause));
    }
}

async function decide(decider: OpenRouterDecider, observation: DecisionInput, log: (line: string) => void): Promise<{ decision: ModelDecision; failedAttempts: string[] }> {
    try {
        return { decision: await decider.decide(observation), failedAttempts: [] };
    } catch (first) {
        log(`model call failed, retrying: ${message(first)}`);
        try {
            return { decision: await decider.decide(observation), failedAttempts: [message(first)] };
        } catch (second) {
            throw new ModelFailure(second, [message(first)]);
        }
    }
}

/** The decision, with when its call started and finished (for the run's step timings). */
async function timedDecide(
    decider: OpenRouterDecider, observation: DecisionInput, log: (line: string) => void,
): Promise<{ decision: ModelDecision; failedAttempts: string[]; trace: StepTrace }> {
    const start = Date.now();
    const { decision, failedAttempts } = await decide(decider, observation, log);
    return { decision, failedAttempts, trace: { model: { start, end: Date.now() } } };
}

/** How the model decided, for the video's dataset row. */
function modelDecisionRecord(decision: ModelDecision, failedAttempts: string[], early: boolean): Extract<DecisionRecord, { by: 'model' }> {
    return {
        by: 'model', early,
        ...(failedAttempts.length ? { failedAttempts } : {}),
        ...(decision.request ? { request: decision.request } : {}),
        ...(decision.raw !== undefined ? { response: decision.raw } : {}),
        modelPlan: decision.plan,
        ...(decision.foreign ? { foreign: true as const } : {}),
    };
}

function modelErrorRecord(error: unknown): DecisionRecord {
    const failedAttempts = error instanceof ModelFailure ? error.failedAttempts : [];
    const cause = error instanceof ModelFailure ? error.cause : error;
    return {
        by: 'model-error', error: message(cause),
        ...(failedAttempts.length ? { failedAttempts } : {}),
        ...(cause instanceof ModelReplyError ? { request: cause.request, ...(cause.raw !== undefined ? { response: cause.raw } : {}) } : {}),
    };
}

/** A model skip turned into a short watch (see `skipStreak`). */
function unskip(plan: AgentPlan): AgentPlan {
    return { ...plan, watch: 'short', likeAtMs: null, save: false, comment: null, follow: false };
}

export function describePlan(plan: AgentPlan): string {
    return `${plan.watch.padEnd(5)} ${plan.onNiche.toFixed(2)}${plan.likeAtMs ? ' like' : ''}${plan.save ? ' save' : ''}`
        + `${plan.follow ? ' follow' : ''}${plan.comment ? ` comment ${JSON.stringify(plan.comment)}` : ''}`;
}

/**
 * Runs the session to its end (or until `shouldStop` turns true, checked
 * between videos). Never throws: an error stops the session and is returned
 * with its summary.
 */
export async function runSession(
    session: AgentSession,
    first: Observation,
    decider: OpenRouterDecider,
    { model, shouldStop, log, skipStreak }: {
        model: string; shouldStop: () => boolean; log: (line: string) => void;
        /**
         * Warm-up: after this many model skips in a row (a random count in the range,
         * drawn again each time), the next one is watched briefly instead, so a cold
         * feed isn't all flicking. Ads, code skips and foreign videos don't count.
         */
        skipStreak?: [number, number];
    },
): Promise<{ summary: SessionSummary; error?: unknown }> {
    let observation = first;
    let failures = 0;
    const streakLimit = () => skipStreak ? Math.round(skipStreak[0] + Math.random() * (skipStreak[1] - skipStreak[0])) : Infinity;
    let skipsInRow = 0;
    let maxSkips = streakLimit();
    // AGENT_FRAME_COMPARE: observations carry both frame sources.
    const comparer = new FrameComparer(decider, log);
    // The call started on the latest frame, if any (a retried swipe replaces it).
    let early: { image: Buffer; decision: ReturnType<typeof timedDecide> } | undefined;
    if (earlyDecideEnabled()) {
        session.onFrame((frame) => {
            const decision = timedDecide(decider, modelInput(frame), log);
            decision.catch(() => undefined); // dropped when the video is skipped in code
            early = { image: frame.image, decision };
        });
    }
    try {
        for (;;) {
            if (shouldStop()) return { summary: await session.stop('stopped') };
            const skipReason = observation.autoSkip;
            const started = early?.image === observation.image ? early.decision : undefined;
            early = undefined;
            let plan: AgentPlan;
            let extra: Record<string, unknown>;
            let trace: StepTrace = {};
            if (skipReason) {
                // A non-video screen skipped in code may be a verification screen: the model's answer
                // on it is already on its way, so it gets the last word on that (ads don't wait).
                if (skipReason === 'card' && started) {
                    const seen = await started.then(({ decision }) => decision.verification, () => undefined);
                    if (seen) return { summary: await session.stopForVerification(MODEL_SAW_VERIFICATION) };
                }
                plan = SKIP;
                extra = { auto: skipReason }; // the session records it as decided by that rule
            } else {
                try {
                    const timed = await (started ?? timedDecide(decider, modelInput(observation), log));
                    const { decision } = timed;
                    if (decision.verification) return { summary: await session.stopForVerification(MODEL_SAW_VERIFICATION) };
                    trace = timed.trace;
                    failures = 0;
                    plan = decision.plan;
                    const record = modelDecisionRecord(decision, timed.failedAttempts, started !== undefined);
                    extra = { model, modelMs: decision.ms, provider: decision.provider, ...(decision.foreign ? { foreign: true } : {}), decision: record };
                    if (!decision.foreign) {
                        if (plan.watch !== 'skip') skipsInRow = 0;
                        else if (++skipsInRow > maxSkips) {
                            plan = unskip(plan);
                            extra.unskipped = true;
                            record.unskipped = true;
                            skipsInRow = 0;
                            maxSkips = streakLimit();
                        }
                    }
                } catch (error) {
                    failures += 1;
                    if (failures >= MAX_MODEL_FAILURES) throw error;
                    log(`model failed twice, skipping this video: ${message(error)}`);
                    plan = SKIP;
                    extra = { auto: 'model-error', decision: modelErrorRecord(error) };
                }
            }
            const where = observation.place === 'search' ? ' [search]' : '';
            comparer.add(observation, skipReason || extra.auto ? undefined : plan);
            log(`#${String(observation.video).padStart(3)}${where} ${describePlan(plan)}  ${skipReason ? `(auto: ${skipReason})` : `(${String(extra.modelMs)} ms${extra.foreign ? ', not in language' : ''}${extra.unskipped ? ', watched to break a skip streak' : ''})`}  ${observation.caption.slice(0, 70)}`);
            const result = await session.step(plan, extra, trace);
            if ('summary' in result) return { summary: result.summary };
            observation = result.observation;
        }
    } catch (error) {
        return { summary: await session.stop('error'), error };
    } finally {
        session.onFrame(undefined);
        await comparer.finish();
    }
}
