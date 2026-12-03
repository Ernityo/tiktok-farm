import assert from 'node:assert/strict';
import test from 'node:test';

import { plannedRuns, type PlannedSchedule } from '../src/agent/planned-runs.js';

const now = new Date('2026-12-03T08:00:00.000Z');
const base = { deviceUdid: 'udid-1', status: 'active' } as const;

test('a daily warm-up shows its next fire time exactly, then a run per app per day at its slot (±1 h)', () => {
    const schedule: PlannedSchedule = {
        ...base, id: 'w1', pluginId: 'com.git-agni.tiktok', taskType: 'warmup',
        payload: { account: '@julie', apps: ['tiktok', 'instagram'], durationMinutes: 8, durationMinutesMax: 12, personality: 'random', skipChance: 0.2 },
        timing: { kind: 'daily', localTime: '10:00', timezone: 'UTC' },
        nextRunAt: new Date('2026-12-03T10:20:00.000Z'),
    };
    const runs = plannedRuns([schedule], new Map([['udid-1', 'iPhone SE3']]), now, 3);
    // Today (exact) + the slots before now + 3 days (Dec 4 and 5 at 10:00; Dec 6 08:00 ends it), 2 apps each.
    assert.equal(runs.length, 6);
    const [first, second] = runs;
    assert.equal(first?.startedAt, '2026-12-03T10:20:00.000Z');
    assert.equal(first?.approximate, false);
    assert.equal(first?.app, 'tiktok');
    assert.equal(first?.device, 'iPhone SE3');
    assert.equal(first?.minutes, '8-12 min');
    assert.equal(first?.skipChance, 0.2);
    // Instagram follows TikTok: 10 min average + 1 min to open the app.
    assert.equal(second?.app, 'instagram');
    assert.equal(second?.startedAt, '2026-12-03T10:31:00.000Z');
    assert.deepEqual([second?.step, second?.steps], [2, 2]);
    assert.equal(runs[2]?.startedAt, '2026-12-04T10:00:00.000Z');
    assert.equal(runs[2]?.approximate, true);
    assert.equal(runs[2]?.jitterMinutes, 60);
});

test('only active scroll schedules are projected; a one-off shows once', () => {
    const schedules: PlannedSchedule[] = [
        { ...base, id: 'once', pluginId: 'com.git-agni.facebook', taskType: 'reels-doomscroll', payload: { durationMinutes: 5 },
            timing: { kind: 'once', runAt: '2026-12-04T09:00:00.000Z' }, nextRunAt: new Date('2026-12-04T09:00:00.000Z') },
        { ...base, id: 'paused', status: 'paused', pluginId: 'com.git-agni.tiktok', taskType: 'doomscroll', payload: { durationMinutes: 5 },
            timing: { kind: 'daily', localTime: '10:00', timezone: 'UTC' }, nextRunAt: new Date('2026-12-03T10:00:00.000Z') },
        { ...base, id: 'post', pluginId: 'com.git-agni.tiktok', taskType: 'post', payload: {},
            timing: { kind: 'once', runAt: '2026-12-04T09:00:00.000Z' }, nextRunAt: new Date('2026-12-04T09:00:00.000Z') },
        { ...base, id: 'far', pluginId: 'com.git-agni.tiktok', taskType: 'doomscroll', payload: { durationMinutes: 5 },
            timing: { kind: 'once', runAt: '2026-12-20T09:00:00.000Z' }, nextRunAt: new Date('2026-12-20T09:00:00.000Z') },
    ];
    const runs = plannedRuns(schedules, new Map(), now);
    assert.deepEqual(runs.map((run) => [run.scheduleId, run.app, run.approximate, run.estimatedMs]), [['once', 'facebook', false, 300_000]]);
});
