// Farm Bench round 2, step 3: the scripted run's plan (each action once) and
// planned / done against the farm's rows. Nothing here touches a phone.

import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT_ADAPTERS } from '../src/agent/adapters.js';
import {
    actionOutcomes, BENCH_APP_ACTIONS, describeRunPlan, planScriptedRun, SCRIPTED_COMMENT, type ScriptedRunPlan,
} from '../src/bench/action-plan.js';
import type { ScenarioScreen } from '../src/bench/scenario.js';
import { BENCH_APPS } from '../src/bench/screens.js';

const box = (x = 1, y = 1): [number, number, number, number] => [x, y, 20, 20];

const feed = (id: string, overrides: Partial<ScenarioScreen> = {}): ScenarioScreen => ({
    id, app: 'tiktok', screen: 'feed', image: `images/${id}.png`, tapPast: false, next: {},
    controls: { like: { box: box(), on: false }, comment: { box: box() }, save: { box: box(), on: false }, follow: { box: box() }, profile: { box: box() } },
    ...overrides,
});

/** A TikTok scenario where every action is possible: a sheet behind one video's comment button, a profile behind another's name. */
function fullScenario() {
    const screens: ScenarioScreen[] = [
        feed('v1', { next: { comment: 'sheet' } }),
        feed('ad', { screen: 'ad', decision: 'skip-ad' }),
        feed('v2'),
        feed('v3', { next: { profile: 'profile' } }),
        feed('live', { screen: 'live-preview', controls: {} }),
        feed('v4'),
        feed('v5'),
        feed('v6'),
        feed('sheet', { screen: 'comment-sheet', controls: { textBox: { box: box(20, 840) } }, textInput: { box: box(20, 840) }, next: { swipeDown: 'v1' } }),
        feed('profile', { screen: 'creator-profile', controls: { follow: { box: box() }, back: { box: box() } }, next: { follow: 'following', back: 'v3' } }),
        feed('following', { screen: 'creator-profile', controls: { back: { box: box() } }, next: { back: 'v3' } }),
    ];
    return { screens, order: ['v1', 'ad', 'v2', 'v3', 'live', 'v4', 'v5', 'v6'] };
}

const where = (plan: ScriptedRunPlan) => Object.fromEntries(plan.actions.map((entry) => [entry.action, entry.screenId ?? `not possible: ${entry.notPossible}`]));

test('the scripted run plans each action once, on its own video, and the same way every time', () => {
    const scenario = fullScenario();
    const plan = planScriptedRun(scenario, { app: 'tiktok', videos: 8, comment: SCRIPTED_COMMENT });
    assert.deepEqual(where(plan), { comment: 'v1', 'follow-profile': 'v3', 'follow-plus': 'v2', save: 'v4', like: 'v5' });
    assert.deepEqual(planScriptedRun(scenario, { app: 'tiktok', videos: 8, comment: SCRIPTED_COMMENT }), plan);
    const roles = Object.fromEntries(plan.screens.map((entry) => [entry.screenId, entry.role]));
    assert.equal(roles.ad, 'label-skip');
    assert.equal(roles.live, 'watch');
    assert.equal(roles.v6, 'skip');
    // Profile, sheet and following screens are never planned: they are only linked.
    assert.equal(plan.screens.length, 8);
    const byId = (id: string) => plan.screens.find((entry) => entry.screenId === id)!.plan;
    assert.deepEqual([byId('v1').watch, byId('v1').comment], ['full', SCRIPTED_COMMENT]);
    assert.deepEqual([byId('v3').watch, byId('v3').follow, byId('v3').followHow], ['full', true, 'profile']);
    assert.deepEqual([byId('v2').follow, byId('v2').followHow], [true, 'plus']);
    assert.equal(byId('v4').save, true);
    assert.equal(byId('v5').likeAtMs, 900);
    assert.equal(byId('ad').watch, 'skip');
    assert.ok(describeRunPlan(plan).includes('Comment (typing): video 1 (v1)'));
});

test('with too few videos the like goes with the save; with fewer still, it is "not possible"', () => {
    const scenario = fullScenario();
    const six = planScriptedRun(scenario, { app: 'tiktok', videos: 6, comment: SCRIPTED_COMMENT });
    assert.equal(where(six).like, 'v4');
    const both = six.screens.find((entry) => entry.screenId === 'v4')!;
    assert.equal(both.role, 'like+save');
    assert.deepEqual([both.plan.likeAtMs, both.plan.save], [900, true]);
    const three = planScriptedRun(scenario, { app: 'tiktok', videos: 3, comment: SCRIPTED_COMMENT });
    assert.match(where(three)['follow-profile']!, /not possible: no video in the first 3 videos whose creator name/);
});

test('without a comment sheet or a creator profile those two are "not possible", with the reason', () => {
    const scenario = fullScenario();
    const screens = scenario.screens.map((screen) => ({ ...screen, next: {} }));
    const plan = planScriptedRun({ screens, order: scenario.order }, { app: 'tiktok', videos: 8, comment: SCRIPTED_COMMENT });
    assert.match(where(plan).comment!, /not possible: .*comment sheet screen is missing/);
    assert.match(where(plan)['follow-profile']!, /not possible: .*creator profile screens at phone size are missing/);
    assert.equal(where(plan)['follow-plus'], 'v1');
    // Model decisions write their own comments: none planned.
    assert.match(where(planScriptedRun(scenario, { app: 'tiktok', videos: 8 })).comment!, /no comment text/);
    // Instagram can't save from the feed or follow from a profile.
    const instagram = planScriptedRun(scenario, { app: 'instagram', videos: 8, comment: SCRIPTED_COMMENT });
    assert.match(where(instagram).save!, /Instagram can't save/);
    assert.match(where(instagram)['follow-profile']!, /doesn't follow from profiles/);
    // Instagram and Facebook have their comment sheets: the reason says which link is missing.
    for (const app of ['instagram', 'facebook'] as const) {
        const unlinked = planScriptedRun({ screens, order: scenario.order }, { app, videos: 8, comment: SCRIPTED_COMMENT });
        assert.match(where(unlinked).comment!, new RegExp(`link a video's comment to ${app}-comment-sheet-empty`));
        assert.doesNotMatch(where(unlinked).comment!, /TikTok/);
    }
});

test('each app\'s abilities in the plan match its adapter', () => {
    for (const app of BENCH_APPS) {
        const adapter = AGENT_ADAPTERS[app];
        assert.equal(BENCH_APP_ACTIONS[app].save, adapter.canSave, app);
        assert.equal(BENCH_APP_ACTIONS[app].comment, Boolean(adapter.comment), app);
        assert.deepEqual([...BENCH_APP_ACTIONS[app].followModes], [...(adapter.followModes ?? ['plus', 'profile'])], app);
    }
});

test('planned / done: what the farm\'s rows say it did, per planned action', () => {
    const plan = planScriptedRun(fullScenario(), { app: 'tiktok', videos: 8, comment: SCRIPTED_COMMENT });
    const outcomes = actionOutcomes(plan, [
        { screenId: 'v1', done: { commented: { text: SCRIPTED_COMMENT, error: 'Typed the comment but found no send button; it was not posted' } } },
        { screenId: 'v2', done: { followed: { how: 'plus', verified: false } } },
        { screenId: 'v3', done: { followed: { how: 'profile', error: 'no Suivre button on the creator\'s profile' } } },
        { screenId: 'v4', done: { saved: true } },
        { screenId: 'v5', done: {} },
    ], [SCRIPTED_COMMENT]);
    const byAction = Object.fromEntries(outcomes.map((entry) => [entry.action, entry]));
    assert.equal(byAction.comment!.done, true);
    assert.match(byAction.comment!.detail!, /typed; not sent/);
    assert.equal(byAction['follow-plus']!.done, true);
    assert.match(byAction['follow-plus']!.detail!, /not confirmed/);
    assert.equal(byAction['follow-profile']!.done, false);
    assert.match(byAction['follow-profile']!.detail!, /Suivre/);
    assert.equal(byAction.save!.done, true);
    assert.equal(byAction.like!.done, false);
    // A comment that never reached the text box isn't done.
    const untyped = actionOutcomes(plan, [{ screenId: 'v1', done: { commented: { text: SCRIPTED_COMMENT, error: 'The TikTok comment sheet did not open' } } }]);
    assert.equal(untyped.find((entry) => entry.action === 'comment')!.done, false);
    // Not possible stays not planned.
    const none = actionOutcomes({ actions: [{ action: 'comment', notPossible: 'no sheet' }] }, []);
    assert.deepEqual(none, [{ action: 'comment', planned: false, done: false, notPossible: 'no sheet' }]);
});
