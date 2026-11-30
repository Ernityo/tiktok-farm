import assert from 'node:assert/strict';
import test from 'node:test';

import { sessionStartSteps } from '../src/agent/session.js';

test('without Farm Bench the session starts exactly as before: relaunch, open the feed, honour account pauses', () => {
    assert.deepEqual(sessionStartSteps(false), { relaunch: true, openFeed: true, accountPauses: true });
});

test('on Farm Bench the real-app-only steps are left out', () => {
    assert.deepEqual(sessionStartSteps(true), { relaunch: false, openFeed: false, accountPauses: false });
});
