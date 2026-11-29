import assert from 'node:assert/strict';
import test from 'node:test';

import type { SwipeRecord } from '../src/agent/plan.js';
import { captureAfterSwipe, MAX_SWIPE_RETRIES, STALE_RECHECK_MS, type SwipeCheckFrame } from '../src/agent/session.js';

const PREVIOUS = { caption: '@chef_anna easy pasta in ten minutes #pasta #dinner' };
const NEXT = '@runner_joe morning 10k along the river #running';

type Frame = SwipeCheckFrame & { id: number };

/** Plays the captions in order, one per capture, and records what the session did. */
function script(captions: string[], { verification }: { verification?: number } = {}) {
    const events: string[] = [];
    let captures = 0;
    const io = {
        capture: async (): Promise<Frame> => {
            const id = captures++;
            const caption = captions[Math.min(id, captions.length - 1)]!;
            events.push(`capture ${id}`);
            return { id, caption, grabMs: 100 * (id + 1), verification: Promise.resolve(id === verification ? 'Vérifiez que vous êtes humain' : undefined) };
        },
        swipeAgain: async (): Promise<SwipeRecord> => {
            events.push('swipe');
            return { style: 'ad' } as unknown as SwipeRecord;
        },
        saveStale: async (frame: Frame, n: number) => {
            events.push(`save ${frame.id} as ${n}`);
            return `0007-stale${n > 1 ? `-${n}` : ''}.jpg`;
        },
        wait: async (ms: number) => { events.push(`wait ${ms}`); },
        log: () => undefined,
    };
    return { io, events };
}

test('a normal swipe: one capture, no wait, nothing logged', async () => {
    const { io, events } = script([NEXT]);
    const result = await captureAfterSwipe(PREVIOUS, io);
    assert.equal(result.frame.caption, NEXT);
    assert.deepEqual(events, ['capture 0']);
    assert.deepEqual(result.staleRechecks, []);
    assert.deepEqual(result.retrySwipes, []);
    assert.equal(result.retriedAt, undefined);
});

test('a stale first frame: looked at again after a pause, no extra swipe', async () => {
    const { io, events } = script([PREVIOUS.caption, NEXT]);
    const result = await captureAfterSwipe(PREVIOUS, io);
    assert.equal(result.frame.caption, NEXT);
    assert.deepEqual(events, ['capture 0', `wait ${STALE_RECHECK_MS}`, 'capture 1', 'save 0 as 1']);
    assert.deepEqual(result.staleRechecks, [{ file: '0007-stale.jpg', grabMs: 100, recheckGrabMs: 200, confirmed: false }]);
    assert.deepEqual(result.retrySwipes, []);
    assert.equal(result.retriedAt, undefined);
});

test('a swipe that really did not move the feed: confirmed, then swiped again', async () => {
    const { io, events } = script([PREVIOUS.caption, PREVIOUS.caption, NEXT]);
    const result = await captureAfterSwipe(PREVIOUS, io);
    assert.equal(result.frame.caption, NEXT);
    assert.deepEqual(events, ['capture 0', `wait ${STALE_RECHECK_MS}`, 'capture 1', 'save 0 as 1', 'swipe', 'capture 2']);
    assert.deepEqual(result.staleRechecks, [{ file: '0007-stale.jpg', grabMs: 100, recheckGrabMs: 200, confirmed: true }]);
    assert.equal(result.retrySwipes.length, 1);
    assert.ok(result.retriedAt);
});

test('extra swipes stop at MAX_SWIPE_RETRIES, each after a confirming second look', async () => {
    const { io, events } = script([PREVIOUS.caption]);
    const result = await captureAfterSwipe(PREVIOUS, io);
    assert.equal(result.retrySwipes.length, MAX_SWIPE_RETRIES);
    assert.equal(result.staleRechecks.length, MAX_SWIPE_RETRIES);
    assert.ok(result.staleRechecks.every((recheck) => recheck.confirmed));
    assert.deepEqual(result.staleRechecks.map((recheck) => recheck.file), ['0007-stale.jpg', '0007-stale-2.jpg']);
    assert.equal(events.filter((event) => event === 'swipe').length, MAX_SWIPE_RETRIES);
    assert.equal(events.at(-1), `capture ${2 * MAX_SWIPE_RETRIES}`, 'no second look once out of retries');
});

test('no second look and no swipe on a verification screen', async () => {
    const { io, events } = script([PREVIOUS.caption], { verification: 0 });
    const result = await captureAfterSwipe(PREVIOUS, io);
    assert.deepEqual(events, ['capture 0']);
    assert.deepEqual(result.staleRechecks, []);
});

test('a verification screen on the second look: recorded, not swiped', async () => {
    const { io, events } = script([PREVIOUS.caption], { verification: 1 });
    const result = await captureAfterSwipe(PREVIOUS, io);
    assert.equal(result.frame.id, 1);
    assert.deepEqual(events, ['capture 0', `wait ${STALE_RECHECK_MS}`, 'capture 1', 'save 0 as 1']);
    assert.equal(result.staleRechecks[0]!.confirmed, true);
    assert.deepEqual(result.retrySwipes, []);
});

test('without a previous video (first video, or the app moved on itself) there is no check', async () => {
    const { io, events } = script([PREVIOUS.caption]);
    await captureAfterSwipe(undefined, io);
    assert.deepEqual(events, ['capture 0']);
});
