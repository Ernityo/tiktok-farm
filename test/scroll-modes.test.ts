import assert from 'node:assert/strict';
import test from 'node:test';

import { commentAllowance, commentOpen } from '../src/agent/comment.js';
import { timePlan } from '../src/agent/plan.js';
import { followsFor, modeForPhase, parseScrollMode, SCROLL_MODES } from '../src/agent/scroll-modes.js';

test('the three scroll modes', () => {
    assert.deepEqual(
        Object.fromEntries(Object.entries(SCROLL_MODES).map(([name, mode]) => [name, [mode.goal, mode.follows, mode.maxComments]])),
        { warmup1: ['persona', [2, 3], 1], warmup2: ['niche', [5, 10], 3], normal: ['niche', [0, 1], 1] },
    );
    assert.equal(parseScrollMode('warmup2'), 'warmup2');
    assert.throws(() => parseScrollMode('warmup3'), /mode must be one of/);
});

test('follows land inside the mode range, both ends included', () => {
    assert.equal(followsFor('warmup1', () => 0), 2);
    assert.equal(followsFor('warmup1', () => 0.999), 3);
    assert.equal(followsFor('warmup2', () => 0), 5);
    assert.equal(followsFor('warmup2', () => 0.999), 10);
    assert.equal(followsFor('normal', () => 0), 0);
    assert.equal(followsFor('normal', () => 0.999), 1);
});

test('warm-up phases map to modes', () => {
    assert.deepEqual((['persona', 'niche', 'done'] as const).map(modeForPhase), ['warmup1', 'warmup2', 'normal']);
});

test('the mode comment cap holds whatever the rate', () => {
    assert.equal(commentAllowance(1000, 0.5, 1), 1);
    assert.equal(commentAllowance(1000, 0.5, 3), 3);
    assert.equal(commentOpen(1000, 1, undefined, 0.5, 1), false);
    assert.equal(commentOpen(1000, 1, undefined, 0.5, 3), true);
    const plan = { onNiche: 0.9, watch: 'full' as const, likeAtMs: null, save: false, comment: 'trop drole ce chat' };
    const keep = () => 0;
    assert.equal(timePlan(plan, 'engaged', { judged: 400, likes: 0, saves: 0, comments: 1, maxComments: 1 }, keep).comment, undefined);
    assert.equal(timePlan(plan, 'engaged', { judged: 400, likes: 0, saves: 0, comments: 1, maxComments: 3 }, keep).comment, 'trop drole ce chat');
});
