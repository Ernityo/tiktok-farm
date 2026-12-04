// The dashboard's Runs tab: the doomscroll timeline (every run with its stats:
// device, duration, videos, ads, skips, likes...) and each run's report, drawn
// live from the run folders in .agent-runs by the same page as the offline
// report files (src/agent/report.ts). The tab frames these pages:
//
//   /runs/view/timeline.html      every run on a day-by-day timeline, and the
//                                 runs the scheduler will start in the next days
//   /runs/view/index.html         the run list with the latency comparison
//   /runs/view/<run>/report.html  one run: its stats, then its latency
//   /runs/view/<run>/<frame>.png  the frames that report shows

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { FastifyInstance } from 'fastify';

import { plannedRuns, type PlannedRun, type PlannedSchedule } from '../agent/planned-runs.js';
import { deviceNames, loadAllRuns, loadRun, renderReport, RUNS_DIRECTORY, timelineRuns } from '../agent/report.js';

/** A run folder or frame name: no path separators, no `..`. */
const SAFE_NAME = /^[\w-][\w.-]*$/;

/** Where the upcoming runs come from: the scheduler's schedules (SchedulerRepository fits). */
export interface ScheduleSource { listSchedules(limit?: number): Promise<PlannedSchedule[]> }

/** The upcoming runs, or none when the scheduler can't be read (the past runs still show). */
async function upcoming(scheduler: ScheduleSource | undefined, names: Map<string, string>): Promise<PlannedRun[]> {
    if (typeof scheduler?.listSchedules !== 'function') return [];
    try {
        return plannedRuns(await scheduler.listSchedules(1000), names);
    } catch {
        return [];
    }
}

export function registerRunRoutes(
    app: FastifyInstance, { directory = RUNS_DIRECTORY, scheduler }: { directory?: string; scheduler?: ScheduleSource } = {},
): void {
    app.get('/runs/view/timeline.html', async (_request, reply) => {
        const names = await deviceNames();
        const [runs, planned] = await Promise.all([loadAllRuns(directory, names), upcoming(scheduler, names)]);
        return reply.type('text/html').header('cache-control', 'no-store')
            .send(await renderReport(timelineRuns(runs), 'timeline', { embed: true, planned }));
    });
    app.get('/runs/view/index.html', async (_request, reply) => reply.type('text/html').header('cache-control', 'no-store')
        .send(await renderReport(await loadAllRuns(directory), 'index', { embed: true })));
    app.get<{ Params: { run: string } }>('/runs/view/:run/report.html', async (request, reply) => {
        const { run } = request.params;
        const loaded = SAFE_NAME.test(run) ? await loadRun(path.join(directory, run), await deviceNames(), { captures: true }) : undefined;
        if (!loaded) return reply.code(404).type('text/html').send('<p>Run not found.</p>');
        return reply.type('text/html').header('cache-control', 'no-store').send(await renderReport([loaded], 'run', { embed: true }));
    });
    app.get<{ Params: { run: string; file: string } }>('/runs/view/:run/:file', async (request, reply) => {
        const { run, file } = request.params;
        if (!SAFE_NAME.test(run) || !SAFE_NAME.test(file) || !/\.(png|jpe?g)$/i.test(file)) return reply.code(404).send();
        const body = await readFile(path.join(directory, run, file)).catch(() => undefined);
        if (!body) return reply.code(404).send();
        return reply.type(/\.png$/i.test(file) ? 'image/png' : 'image/jpeg').header('cache-control', 'public, max-age=86400').send(body);
    });
}
