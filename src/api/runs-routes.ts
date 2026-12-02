// The dashboard's Runs tab: the doomscroll timeline (every run with its stats:
// device, duration, videos, ads, skips, likes...) and each run's report, drawn
// live from the run folders in .agent-runs by the same page as the offline
// report files (src/agent/report.ts). The tab frames these pages:
//
//   /runs/view/timeline.html      every run on a day-by-day timeline
//   /runs/view/index.html         the run list with the latency comparison
//   /runs/view/<run>/report.html  one run: its stats, then its latency
//   /runs/view/<run>/<frame>.png  the frames that report shows

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { FastifyInstance } from 'fastify';

import { deviceNames, loadAllRuns, loadRun, renderReport, RUNS_DIRECTORY, timelineRuns } from '../agent/report.js';

/** A run folder or frame name: no path separators, no `..`. */
const SAFE_NAME = /^[\w-][\w.-]*$/;

export function registerRunRoutes(app: FastifyInstance, { directory = RUNS_DIRECTORY }: { directory?: string } = {}): void {
    app.get('/runs/view/timeline.html', async (_request, reply) => reply.type('text/html').header('cache-control', 'no-store')
        .send(await renderReport(timelineRuns(await loadAllRuns(directory)), 'timeline', { embed: true })));
    app.get('/runs/view/index.html', async (_request, reply) => reply.type('text/html').header('cache-control', 'no-store')
        .send(await renderReport(await loadAllRuns(directory), 'index', { embed: true })));
    app.get<{ Params: { run: string } }>('/runs/view/:run/report.html', async (request, reply) => {
        const { run } = request.params;
        const loaded = SAFE_NAME.test(run) ? await loadRun(path.join(directory, run), await deviceNames()) : undefined;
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
