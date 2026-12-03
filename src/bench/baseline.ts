// The last good end-to-end run (.bench-runs/baseline.json), and how a new run
// compares with it. One entry per app and control backend ("tiktok/wda"), so
// runs of different kinds don't judge each other. Written by
// `npm run bench:e2e -- --update-baseline` after a passing run.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { CheckStatus } from './scorecard.js';

export const BASELINE_FILE = path.resolve('.bench-runs/baseline.json');

export interface BaselineEntry {
    savedAt: string;
    /** The run folder's name in .bench-runs. */
    run: string;
    sha: string;
    app: string;
    backend: string;
    metrics: Record<string, number>;
    checks: Record<string, CheckStatus>;
}

export interface BaselineFile {
    version: 1;
    entries: Record<string, BaselineEntry>;
}

export const baselineKey = (app: string, backend: string) => `${app}/${backend}`;

/** How each number may move before it counts as a regression. */
export const METRIC_RULES: Record<string, { label: string; better: 'higher' | 'lower'; tolerance: number; relative?: boolean; minAllowed?: number }> = {
    tapHitRate: { label: 'Taps in their button', better: 'higher', tolerance: 0 },
    meanMissPt: { label: 'Mean miss distance (pt)', better: 'lower', tolerance: 2 },
    swipePageRate: { label: 'Swipes that paged', better: 'higher', tolerance: 0 },
    typedExactRate: { label: 'Typed text exact', better: 'higher', tolerance: 0 },
    decisionMatchRate: { label: 'Decisions match the labels', better: 'higher', tolerance: 0 },
    plannedActionsDoneRate: { label: 'Planned actions done', better: 'higher', tolerance: 0 },
    offlinePassRate: { label: 'Offline suite pass rate', better: 'higher', tolerance: 0 },
    realismPassed: { label: 'Realism checks passed', better: 'higher', tolerance: 0 },
    // Timings wobble from run to run: only a 50 % slowdown counts, and never less than
    // 250 ms (CoreDevice's action latency is a few ms, where 3 → 5 ms is noise).
    captureP90Ms: { label: 'Capture p90 (ms)', better: 'lower', tolerance: 0.5, relative: true, minAllowed: 250 },
    actionOverheadP90Ms: { label: 'Action latency p90 (ms)', better: 'lower', tolerance: 0.5, relative: true, minAllowed: 250 },
};

export interface ComparisonRow {
    id: string;
    label: string;
    before?: number;
    now?: number;
    regression: boolean;
}

export interface Regression {
    kind: 'metric' | 'check';
    id: string;
    detail: string;
}

export interface BaselineComparison {
    /** No baseline for this app and backend yet. */
    missing: boolean;
    baseline?: Pick<BaselineEntry, 'savedAt' | 'run' | 'sha'>;
    rows: ComparisonRow[];
    regressions: Regression[];
}

function worse(id: string, before: number, now: number): boolean {
    const rule = METRIC_RULES[id];
    if (!rule) return false;
    const allowed = Math.max(rule.relative ? Math.abs(before) * rule.tolerance : rule.tolerance, rule.minAllowed ?? 0);
    return rule.better === 'higher' ? now < before - allowed - 1e-9 : now > before + allowed + 1e-9;
}

/** The new run against the baseline entry (pure). A check that passed and now fails is a regression too. */
export function compareWithBaseline(
    entry: BaselineEntry | undefined,
    current: { metrics: Record<string, number>; checks: Record<string, CheckStatus> },
): BaselineComparison {
    if (!entry) {
        return {
            missing: true,
            rows: Object.entries(current.metrics).map(([id, now]) => ({ id, label: METRIC_RULES[id]?.label ?? id, now, regression: false })),
            regressions: [],
        };
    }
    const regressions: Regression[] = [];
    const ids = [...new Set([...Object.keys(entry.metrics), ...Object.keys(current.metrics)])];
    const rows = ids.map((id): ComparisonRow => {
        const before = entry.metrics[id];
        const now = current.metrics[id];
        const regression = before !== undefined && now !== undefined && worse(id, before, now);
        if (regression) regressions.push({ kind: 'metric', id, detail: `${METRIC_RULES[id]?.label ?? id}: ${before} → ${now}` });
        return { id, label: METRIC_RULES[id]?.label ?? id, ...(before !== undefined ? { before } : {}), ...(now !== undefined ? { now } : {}), regression };
    });
    for (const [id, status] of Object.entries(current.checks)) {
        if (entry.checks[id] === 'pass' && status === 'fail') regressions.push({ kind: 'check', id, detail: `${id}: passed in the baseline, fails now` });
    }
    return { missing: false, baseline: { savedAt: entry.savedAt, run: entry.run, sha: entry.sha }, rows, regressions };
}

export async function readBaseline(file = BASELINE_FILE): Promise<BaselineFile> {
    try {
        const parsed = JSON.parse(await readFile(file, 'utf8')) as BaselineFile;
        if (parsed?.version === 1 && parsed.entries && typeof parsed.entries === 'object') return parsed;
    } catch {
        // none yet, or unreadable: start over
    }
    return { version: 1, entries: {} };
}

/** Saves `entry` as the baseline for its app and backend, keeping the others. */
export async function writeBaseline(entry: BaselineEntry, file = BASELINE_FILE): Promise<void> {
    const baseline = await readBaseline(file);
    baseline.entries[baselineKey(entry.app, entry.backend)] = entry;
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(baseline, null, 2)}\n`);
}
