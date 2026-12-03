// The Runs timeline's upcoming runs: every active doomscroll / warm-up schedule
// projected over the next days. The next fire time is the stored one (its jitter
// is already picked); the ones after it are their cron slots, which will really
// fire up to an hour either side. A warm-up runs its apps back to back, so it
// shows as one run per app.

import { FACEBOOK_PLUGIN_ID } from '../facebook-plugin.js';
import { INSTAGRAM_PLUGIN_ID, INSTAGRAM_REELS_TASK_TYPE } from '../instagram-plugin.js';
import { RECURRING_JITTER_MS, upcomingSlots } from '../scheduler/recurrence.js';
import type { JsonObject, ScheduleTiming } from '../types.js';
import { warmupApps } from '../tiktok/warmup.js';

export const UPCOMING_DAYS = 7;

/** The schedule fields the projection needs (a ScheduleRow fits). */
export interface PlannedSchedule {
    id: string;
    deviceUdid: string;
    pluginId: string;
    taskType: string;
    payload: JsonObject;
    timing: ScheduleTiming;
    status: string;
    nextRunAt: Date | null;
}

export interface PlannedRun {
    /** Unique per occurrence and app. */
    id: string;
    scheduleId: string;
    app: string;
    udid: string;
    device?: string;
    account?: string;
    personality?: string;
    /** Planned start (ISO). */
    startedAt: string;
    /** Expected length, to draw the bar. */
    estimatedMs: number;
    /** "10 min" or "8-12 min". */
    minutes: string;
    /** True past the next fire time: it lands within ±jitterMinutes of startedAt. */
    approximate: boolean;
    jitterMinutes: number;
    /** Chance the session is skipped (warm-up skipChance). */
    skipChance?: number;
    /** 'warmup' or 'doomscroll'. */
    kind: string;
    /** Position in a warm-up's back-to-back apps (1-based), and how many. */
    step?: number;
    steps?: number;
}

const str = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

/** The apps a schedule scrolls, in order, or undefined when it isn't a scroll task. */
function scheduleApps(schedule: PlannedSchedule): string[] | undefined {
    if (schedule.taskType === 'warmup') return warmupApps(schedule.payload.apps);
    if (schedule.taskType === 'doomscroll') return ['tiktok'];
    if (schedule.pluginId === FACEBOOK_PLUGIN_ID && schedule.taskType === 'reels-doomscroll') return ['facebook'];
    if (schedule.pluginId === INSTAGRAM_PLUGIN_ID && schedule.taskType === INSTAGRAM_REELS_TASK_TYPE) return ['instagram'];
    return undefined;
}

export function plannedRuns(
    schedules: PlannedSchedule[], names: Map<string, string> = new Map(), now = new Date(), days = UPCOMING_DAYS,
): PlannedRun[] {
    const until = new Date(now.getTime() + days * 86_400_000);
    const planned: PlannedRun[] = [];
    for (const schedule of schedules) {
        if (schedule.status !== 'active' || !schedule.nextRunAt || schedule.timing.kind === 'now') continue;
        const apps = scheduleApps(schedule);
        if (!apps?.length) continue;
        const next = schedule.nextRunAt;
        const starts: Array<{ at: Date; approximate: boolean }> = [];
        if (next <= until) starts.push({ at: next, approximate: false });
        if (schedule.timing.kind === 'daily' || schedule.timing.kind === 'weekly') {
            for (const at of upcomingSlots(schedule.timing, next, until)) starts.push({ at, approximate: true });
        }
        const payload = schedule.payload;
        const low = num(payload.durationMinutes) ?? 10;
        const high = Math.max(low, num(payload.durationMinutesMax) ?? low);
        // A warm-up session opens the app first (and on TikTok checks the account and searches): about a minute.
        const perAppMs = ((low + high) / 2) * 60_000 + (schedule.taskType === 'warmup' ? 60_000 : 0);
        const skipChance = num(payload.skipChance);
        for (const { at, approximate } of starts) {
            apps.forEach((app, index) => {
                planned.push({
                    id: `${schedule.id}-${at.getTime()}-${app}`,
                    scheduleId: schedule.id,
                    app,
                    udid: schedule.deviceUdid,
                    ...(names.get(schedule.deviceUdid) ? { device: names.get(schedule.deviceUdid) } : {}),
                    ...(str(payload.account) ? { account: str(payload.account) } : {}),
                    ...(str(payload.personality) ? { personality: str(payload.personality) } : {}),
                    startedAt: new Date(at.getTime() + index * perAppMs).toISOString(),
                    estimatedMs: perAppMs,
                    minutes: high > low ? `${low}-${high} min` : `${low} min`,
                    approximate,
                    jitterMinutes: approximate ? RECURRING_JITTER_MS / 60_000 : 0,
                    ...(skipChance ? { skipChance } : {}),
                    kind: schedule.taskType === 'warmup' ? 'warmup' : 'doomscroll',
                    ...(apps.length > 1 ? { step: index + 1, steps: apps.length } : {}),
                });
            });
        }
    }
    return planned.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}
