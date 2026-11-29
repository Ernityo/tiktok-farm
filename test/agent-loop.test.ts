import assert from 'node:assert/strict';
import test from 'node:test';

import { runSession } from '../src/agent/loop.js';
import type { DecisionInput, ModelDecision, OpenRouterDecider } from '../src/agent/model.js';
import type { AgentPlan } from '../src/agent/plan.js';
import type { AgentSession, Frame, Observation, SessionSummary, StepTrace } from '../src/agent/session.js';

const engagement = { likes: 0, likesAllowed: 1, saves: 0, savesAllowed: 0 };
const summary = { reason: 'completed' } as SessionSummary;

function frame(video: number, tag: string): Frame {
    return { video, image: Buffer.from(tag), captionImage: Buffer.from(`${tag}-caption`), engagement };
}

function observed(of: Frame, extra: Partial<Observation> = {}): Observation {
    return { ...of, caption: `caption ${of.video}`, isAd: false, remainingMs: 60_000, place: 'feed', ...extra };
}

/**
 * A session that, on each step, reports the given frames (as capture does)
 * and then returns the observation; the steps' plans are recorded.
 */
function fakeSession(script: Array<{ frames: Frame[]; observation: (frames: Frame[]) => Observation }>) {
    let listener: ((frame: Frame) => void) | undefined;
    const plans: Array<{ plan: AgentPlan; extra: Record<string, unknown>; trace: StepTrace }> = [];
    let index = 0;
    const session = {
        onFrame(next: ((frame: Frame) => void) | undefined) { listener = next; },
        async step(plan: AgentPlan, extra: Record<string, unknown>, trace: StepTrace) {
            plans.push({ plan, extra, trace });
            const next = script[index++];
            if (!next) return { summary };
            for (const f of next.frames) listener?.(f);
            return { observation: next.observation(next.frames) };
        },
        async stop() { return summary; },
        async stopForVerification(phrase: string) { verifications.push(phrase); return { reason: 'verification', verification: phrase } as SessionSummary; },
    } as unknown as AgentSession;
    const verifications: string[] = [];
    return { session, plans, verifications, hasListener: () => listener !== undefined };
}

/** A model that answers "full" with on_niche = the call number, and records what it was shown. */
function fakeDecider(verificationOn?: (input: DecisionInput) => boolean) {
    const calls: DecisionInput[] = [];
    const decider = {
        async decide(input: DecisionInput): Promise<ModelDecision> {
            calls.push(input);
            if (verificationOn?.(input)) return { plan: { onNiche: 0, watch: 'skip', likeAtMs: null, save: false }, foreign: false, verification: true, ms: 5 };
            return { plan: { onNiche: calls.length / 10, watch: 'full', likeAtMs: null, save: false }, foreign: false, ms: 5 };
        },
    } as unknown as OpenRouterDecider;
    return { decider, calls };
}

const options = { model: 'm', shouldStop: () => false, log: () => undefined };

test('the model call starts on the frame and its answer is used for that video', async () => {
    const first = frame(1, 'v1');
    const second = frame(2, 'v2');
    const { session, plans, hasListener } = fakeSession([{ frames: [second], observation: ([f]) => observed(f!) }]);
    const { decider, calls } = fakeDecider();

    await runSession(session, observed(first), decider, options);

    // Video 1 had no early call (observed before the loop); video 2's started on its frame: two calls in all.
    assert.equal(calls.length, 2);
    assert.equal(calls[1]!.image, second.image);
    assert.equal(calls[1]!.caption, undefined, 'no OCR text for the model');
    assert.equal(plans[1]!.plan.onNiche, 0.2);
    assert.equal(hasListener(), false, 'the listener is removed when the session ends');
});

test('a video the code skips drops the early answer', async () => {
    const ad = frame(2, 'ad');
    const { session, plans } = fakeSession([{ frames: [ad], observation: ([f]) => observed(f!, { isAd: true, autoSkip: 'ad' }) }]);
    const { decider } = fakeDecider();

    await runSession(session, observed(frame(1, 'v1')), decider, options);

    assert.equal(plans[1]!.plan.watch, 'skip');
    assert.deepEqual(plans[1]!.extra, { auto: 'ad' });
});

test('after a retried swipe, the call on the last frame is the one used', async () => {
    const stale = frame(2, 'same-video-again');
    const fresh = frame(2, 'new-video');
    const { session, plans } = fakeSession([{ frames: [stale, fresh], observation: ([, f]) => observed(f!) }]);
    const { decider, calls } = fakeDecider();

    await runSession(session, observed(frame(1, 'v1')), decider, options);

    assert.equal(calls.length, 3);
    assert.equal(calls[2]!.image, fresh.image);
    assert.equal(plans[1]!.plan.onNiche, 0.3, 'the answer for the fresh frame');
});

test('the model call is timed and its start and end reach the step', async () => {
    const { session, plans } = fakeSession([{ frames: [frame(2, 'v2')], observation: ([f]) => observed(f!) }]);
    const { decider } = fakeDecider();

    await runSession(session, observed(frame(1, 'v1')), decider, options);

    const model = plans[1]!.trace.model!;
    assert.ok(model.start <= model.end);
    assert.deepEqual(plans[2] ? plans[2].trace : {}, {}, 'no trace on the closing step without a call');
});

test('AGENT_EARLY_DECIDE=0 waits for the observation before calling the model', async () => {
    process.env.AGENT_EARLY_DECIDE = '0';
    try {
        const second = frame(2, 'v2');
        const { session, hasListener } = fakeSession([{ frames: [second], observation: ([f]) => observed(f!, { caption: 'seen' }) }]);
        let listenerDuringRun = true;
        const { decider, calls } = fakeDecider();
        const original = session.step.bind(session);
        session.step = (async (...args: Parameters<AgentSession['step']>) => {
            listenerDuringRun &&= hasListener();
            return original(...args);
        }) as AgentSession['step'];

        await runSession(session, observed(frame(1, 'v1')), decider, options);

        assert.equal(listenerDuringRun, false, 'no frame listener');
        assert.equal(calls.length, 2);
        assert.equal(calls[1]!.image, second.image, 'video 2 judged from its observation');
    } finally {
        delete process.env.AGENT_EARLY_DECIDE;
    }
});

test('a skip streak is broken by a short watch, ignoring foreign videos', async () => {
    const script = Array.from({ length: 6 }, (_, i) => ({ frames: [frame(i + 2, `v${i + 2}`)], observation: ([f]: Frame[]) => observed(f!) }));
    const { session, plans } = fakeSession(script);
    let call = 0;
    const decider = {
        async decide(): Promise<ModelDecision> {
            call += 1;
            return { plan: { onNiche: 0, watch: 'skip', likeAtMs: null, save: false }, foreign: call === 3, ms: 5 };
        },
    } as unknown as OpenRouterDecider;

    await runSession(session, observed(frame(1, 'v1')), decider, { ...options, skipStreak: [2, 2] });

    // Calls 1-2 skip, 3 is foreign (not counted), 4 is the third skip in a row: watched.
    assert.deepEqual(plans.slice(0, 7).map((p) => p.plan.watch), ['skip', 'skip', 'skip', 'short', 'skip', 'skip', 'short']);
    assert.equal(plans[3]!.extra.unskipped, true);
    assert.equal(plans[3]!.plan.likeAtMs, null);
});

test('without skipStreak, skips stay skips', async () => {
    const script = Array.from({ length: 5 }, (_, i) => ({ frames: [frame(i + 2, `v${i + 2}`)], observation: ([f]: Frame[]) => observed(f!) }));
    const { session, plans } = fakeSession(script);
    const decider = {
        async decide(): Promise<ModelDecision> { return { plan: { onNiche: 0, watch: 'skip', likeAtMs: null, save: false }, foreign: false, ms: 5 }; },
    } as unknown as OpenRouterDecider;
    await runSession(session, observed(frame(1, 'v1')), decider, options);
    assert.ok(plans.slice(0, 6).every((p) => p.plan.watch === 'skip'));
});

test('a verification screen seen by the model ends the session before any step on it', async () => {
    const check = frame(2, 'captcha');
    const { session, plans, verifications } = fakeSession([{ frames: [check], observation: ([f]) => observed(f!) }]);
    const { decider } = fakeDecider((input) => input.image === check.image);

    const { summary: result } = await runSession(session, observed(frame(1, 'v1')), decider, options);

    assert.equal(plans.length, 1, 'only video 1 was carried out');
    assert.equal(verifications.length, 1);
    assert.equal(result.reason, 'verification');
});

test('a non-video screen skipped in code still stops on the model\'s verification call; an ad does not wait for it', async () => {
    const card = frame(2, 'card');
    const { session, plans, verifications } = fakeSession([{ frames: [card], observation: ([f]) => observed(f!, { autoSkip: 'card' }) }]);
    await runSession(session, observed(frame(1, 'v1')), fakeDecider((input) => input.image === card.image).decider, options);
    assert.equal(plans.length, 1);
    assert.equal(verifications.length, 1);

    const ad = frame(2, 'ad');
    const run = fakeSession([{ frames: [ad], observation: ([f]) => observed(f!, { isAd: true, autoSkip: 'ad' }) }]);
    await runSession(run.session, observed(frame(1, 'v1')), fakeDecider((input) => input.image === ad.image).decider, options);
    assert.equal(run.verifications.length, 0, 'ads are skipped in code without waiting for the model');
});

test('the step gets how the model decided (request, raw reply, model plan, early call), and why a failed call skipped', async () => {
    const request = { endpoint: 'e', body: { model: 'm' } };
    const { session, plans } = fakeSession([{ frames: [frame(2, 'v2')], observation: ([f]) => observed(f!) }]);
    let call = 0;
    const decider = {
        async decide(): Promise<ModelDecision> {
            call += 1;
            if (call >= 3) throw new Error(`down ${call}`);
            return { plan: { onNiche: 0.9, watch: 'full', likeAtMs: null, save: false }, foreign: false, ms: 5, request, raw: '{"watch":"full"}' };
        },
    } as unknown as OpenRouterDecider;

    await runSession(session, observed(frame(1, 'v1')), decider, options);

    assert.deepEqual(plans[0]!.extra.decision, {
        by: 'model', early: false, request, response: '{"watch":"full"}', modelPlan: { onNiche: 0.9, watch: 'full', likeAtMs: null, save: false },
    });
    assert.equal((plans[1]!.extra.decision as { early: boolean }).early, true, 'video 2 was decided by the call started on its frame');
    // Video 3 never came; the closing step has no decision. A failing call: see below.
    const failing = fakeSession([{ frames: [frame(2, 'v2')], observation: ([f]) => observed(f!) }]);
    const broken = { async decide(): Promise<ModelDecision> { throw new Error('timeout'); } } as unknown as OpenRouterDecider;
    await runSession(failing.session, observed(frame(1, 'v1')), broken, options);
    assert.deepEqual(failing.plans[0]!.extra, { auto: 'model-error', decision: { by: 'model-error', error: 'timeout', failedAttempts: ['timeout'] } });
});
