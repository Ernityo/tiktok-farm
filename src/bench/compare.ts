// The offline bench (docs/farm-bench-plan.md, step 3): runs the farm's
// detectors on each bench screen (through src/bench/prefill.ts, the same
// wiring bench:seed uses) and compares what they say with the screen's
// labels: control centres, on/off states, the `expect` flags and the
// session's decision.
//
// Used by test/bench-screens.test.ts (verified screens only) and by
// `npm run bench:offline` (all screens, with a summary). The result types are
// exported for the HTML report (step 5).

import { readFile } from 'node:fs/promises';

import { prefillLabels, screenKind, type Prefill, type ScreenKind } from './prefill.js';
import { BENCH_SCREENS_DIR, imagePath, type BenchApp, type BenchBox, type BenchExpect, type BenchScreen } from './screens.js';

export { screenKind };

/** A detected control passes inside the labelled box, or this close (points) to its centre (for small boxes). */
export const CENTRE_TOLERANCE_PT = 6;
/** How far a read video progress may be from the label (0 to 1). */
export const PROGRESS_TOLERANCE = 0.03;

/** One compared value: a control's centre or state, an `expect` field, or a control found/missing. */
export interface FieldCheck {
    /** e.g. "controls.like.centre", "controls.like.on", "controls.follow", "expect.isAd", "expect.decision". */
    field: string;
    /** The detector (or rule) that gave the value, e.g. "engagement-controls", "session rules". */
    detector: string;
    expected: unknown;
    /** undefined: the detector gave nothing. */
    got: unknown;
    pass: boolean;
    /** Extra words for a failure, e.g. the distance between centres. */
    detail?: string;
}

/** One screen's comparison. */
export interface EntryResult {
    id: string;
    app: BenchApp;
    screen: string;
    kind: ScreenKind;
    image: string;
    verified: boolean;
    checks: FieldCheck[];
    /** Labelled controls that no detector reads (only used by replay mode). */
    unchecked: string[];
    /** The detectors threw: no checks then. */
    error?: string;
    pass: boolean;
    ms: number;
}

export interface FieldTally { field: string; pass: number; fail: number }

export interface AppSummary {
    app: BenchApp;
    screens: number;
    passed: number;
    /** Per field, with the controls folded by name ("controls.like.centre"). */
    fields: FieldTally[];
}

export interface OfflineReport {
    startedAt: string;
    ms: number;
    verifiedOnly: boolean;
    results: EntryResult[];
    summary: AppSummary[];
    /** Failures among verified screens only: what decides the exit code. */
    verifiedFailures: number;
}

/** The detector behind a control, per app and kind of screen; undefined when no detector reads it. */
export function controlDetector(app: BenchApp, kind: ScreenKind, control: string): string | undefined {
    switch (kind) {
        case 'comment-sheet':
        case 'keyboard':
            return control === 'textBox' || control === 'send' ? 'comment-flow' : undefined;
        case 'consent':
            return control === 'genericAds' || control === 'choice' ? 'consent-screen' : undefined;
        case 'own-profile':
            return control === 'switcher' ? 'account' : undefined;
        case 'creator-profile':
            return control === 'follow' || /^video\d+$/.test(control) ? 'creator-profile' : undefined;
        case 'video':
            if (app === 'tiktok') {
                if (control === 'like' || control === 'comment' || control === 'save') return 'engagement-controls';
                if (control === 'follow') return 'follow-button';
                if (control === 'profile') return 'creator-profile';
                return undefined;
            }
            if (control === 'like' || control === 'comment') return app === 'instagram' ? 'reels-screen' : 'reels-controls';
            if (control === 'follow') return 'follow-text';
            return undefined;
    }
}

/** The detector behind an `expect` field. */
export function expectDetector(app: BenchApp, kind: ScreenKind, field: keyof BenchExpect): string {
    switch (field) {
        case 'decision': return kind === 'consent' ? 'consent-screen' : 'session rules';
        case 'isAd': return app === 'instagram' ? 'ad-detection+reels-screen' : 'ad-detection';
        case 'shop': return 'ad-detection (caption)';
        case 'noControls': return app === 'facebook' ? 'reels-controls' : app === 'instagram' ? 'reels-screen' : 'engagement-controls';
        case 'progress': return app === 'tiktok' ? 'video-progress' : app === 'instagram' ? 'reels-screen' : 'reels-progress';
        case 'reelId': return 'reels-screen';
        case 'translated': return 'reels-controls';
        case 'handle': return kind === 'own-profile' ? 'account' : 'creator-profile';
        case 'following': return 'creator-profile';
        case 'keyboard': return 'screen-keyboard';
    }
}

const centre = (box: BenchBox) => ({ x: box[0] + box[2] / 2, y: box[1] + box[3] / 2 });
const insideBox = (point: { x: number; y: number }, box: BenchBox) =>
    point.x >= box[0] && point.x <= box[0] + box[2] && point.y >= box[1] && point.y <= box[1] + box[3];
const EXPECT_FIELDS = ['isAd', 'shop', 'noControls', 'progress', 'decision', 'reelId', 'translated', 'handle', 'following', 'keyboard'] as const satisfies ReadonlyArray<keyof BenchExpect>;

/** Levenshtein distance (characters added, dropped or changed). */
export function editDistance(a: string, b: string): number {
    let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
    for (let i = 1; i <= a.length; i++) {
        const row = [i];
        for (let j = 1; j <= b.length; j++) row[j] = Math.min(previous[j]! + 1, row[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
        previous = row;
    }
    return previous[b.length]!;
}

/**
 * Compares the detectors' answers (`got`, as prefillLabels gives them) with a
 * screen's labels. Controls no detector reads are left out (`unchecked`);
 * a control a detector found that isn't labelled fails. An `expect` field
 * left out of the labels isn't checked, except `decision`: none means the
 * model decides, so a decision made in code fails ("watch" counts as none).
 */
export function compareLabels(
    entry: Pick<BenchScreen, 'app' | 'controls' | 'expect'>,
    kind: ScreenKind,
    got: Pick<Prefill, 'controls' | 'expect'>,
): { checks: FieldCheck[]; unchecked: string[] } {
    const checks: FieldCheck[] = [];
    const unchecked: string[] = [];

    for (const [name, control] of Object.entries(entry.controls)) {
        const detector = controlDetector(entry.app, kind, name);
        if (!detector) {
            unchecked.push(name);
            continue;
        }
        const found = got.controls[name];
        const want = centre(control.box);
        if (!found) {
            checks.push({ field: `controls.${name}.centre`, detector, expected: want, got: undefined, pass: false, detail: 'not found' });
            continue;
        }
        // The detector's answer is where the farm taps: it must land inside the labelled box (as replay
        // mode scores a tap), or near its centre for a box smaller than the tolerance.
        const at = centre(found.box);
        const distance = Math.hypot(at.x - want.x, at.y - want.y);
        const inside = insideBox(at, control.box);
        checks.push({
            field: `controls.${name}.centre`, detector, expected: want, got: at, pass: inside || distance <= CENTRE_TOLERANCE_PT,
            detail: `${distance.toFixed(1)} pt from the box centre, ${inside ? 'inside' : 'outside'} the box (tolerance ${CENTRE_TOLERANCE_PT})`,
        });
        if (control.on !== undefined) {
            checks.push({ field: `controls.${name}.on`, detector, expected: control.on, got: found.on, pass: found.on === control.on });
        }
    }
    for (const [name, found] of Object.entries(got.controls)) {
        if (name in entry.controls) continue;
        const detector = controlDetector(entry.app, kind, name) ?? 'unknown';
        checks.push({ field: `controls.${name}.centre`, detector, expected: undefined, got: centre(found.box), pass: false, detail: 'found, but not labelled' });
    }

    for (const field of EXPECT_FIELDS) {
        const expected = entry.expect[field];
        const value = got.expect[field];
        const detector = expectDetector(entry.app, kind, field);
        if (field === 'decision') {
            const want = expected === 'watch' ? undefined : expected;
            checks.push({ field: 'expect.decision', detector, expected: expected ?? 'model decides', got: value ?? 'model decides', pass: want === value });
            continue;
        }
        if (expected === undefined) continue;
        if (field === 'progress') {
            const pass = typeof value === 'number' && Math.abs(value - (expected as number)) <= PROGRESS_TOLERANCE;
            checks.push({ field: 'expect.progress', detector, expected, got: value, pass, ...(typeof value === 'number' ? { detail: `tolerance ${PROGRESS_TOLERANCE}` } : {}) });
            continue;
        }
        if (field === 'handle') {
            // Messages only: OCR may add, drop or change one character (cleanHandle in creator-profile.ts).
            const distance = typeof value === 'string' ? editDistance(value, expected as string) : Infinity;
            checks.push({ field: 'expect.handle', detector, expected, got: value, pass: distance <= 1, ...(distance === 1 ? { detail: 'one character off (OCR)' } : {}) });
            continue;
        }
        checks.push({ field: `expect.${field}`, detector, expected, got: value, pass: value === expected });
    }
    return { checks, unchecked };
}

/** Runs the detectors on one screen and compares. Never throws: a detector error is the result's `error`. */
export async function checkEntry(entry: BenchScreen, directory = BENCH_SCREENS_DIR): Promise<EntryResult> {
    const started = Date.now();
    const kind = screenKind(entry.screen);
    const base = { id: entry.id, app: entry.app, screen: entry.screen, kind, image: entry.image, verified: Boolean(entry.verified) };
    try {
        const file = imagePath(directory, entry.image);
        if (!file) throw new Error(`the image path ${entry.image} leaves the bench screens folder`);
        const got = await prefillLabels({ app: entry.app, kind, device: entry.device, screen: entry.screen, image: await readFile(file) });
        const { checks, unchecked } = compareLabels(entry, kind, got);
        return { ...base, checks, unchecked, pass: checks.every((check) => check.pass), ms: Date.now() - started };
    } catch (error) {
        return { ...base, checks: [], unchecked: [], error: error instanceof Error ? error.message : String(error), pass: false, ms: Date.now() - started };
    }
}

/** Folds the checks per app and field (one row per field, pass and fail counts). */
export function summarize(results: readonly EntryResult[]): AppSummary[] {
    const apps = [...new Set(results.map((result) => result.app))];
    return apps.map((app) => {
        const mine = results.filter((result) => result.app === app);
        const tallies = new Map<string, FieldTally>();
        for (const result of mine) {
            const fields = result.error ? [{ field: 'detectors ran', pass: false }] : result.checks;
            for (const { field, pass } of fields) {
                const tally = tallies.get(field) ?? { field, pass: 0, fail: 0 };
                if (pass) tally.pass += 1; else tally.fail += 1;
                tallies.set(field, tally);
            }
        }
        return {
            app, screens: mine.length, passed: mine.filter((result) => result.pass).length,
            fields: [...tallies.values()].sort((a, b) => a.field.localeCompare(b.field)),
        };
    });
}

/** Runs the comparison over the manifest's screens (verified only, or all), a few at a time. */
export async function runOffline(
    screens: readonly BenchScreen[],
    options: { verifiedOnly?: boolean; directory?: string; concurrency?: number } = {},
): Promise<OfflineReport> {
    const started = Date.now();
    const chosen = screens.filter((entry) => !options.verifiedOnly || entry.verified);
    const results: EntryResult[] = new Array(chosen.length);
    let next = 0;
    const worker = async () => {
        while (next < chosen.length) {
            const index = next++;
            results[index] = await checkEntry(chosen[index]!, options.directory);
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 4) }, worker));
    return {
        startedAt: new Date(started).toISOString(),
        ms: Date.now() - started,
        verifiedOnly: Boolean(options.verifiedOnly),
        results,
        summary: summarize(results),
        verifiedFailures: results.filter((result) => result.verified && !result.pass).length,
    };
}

const show = (value: unknown): string => {
    if (value === undefined) return 'nothing';
    if (value && typeof value === 'object' && 'x' in value && 'y' in value) {
        const point = value as { x: number; y: number };
        return `(${point.x.toFixed(1)}, ${point.y.toFixed(1)})`;
    }
    return JSON.stringify(value);
};

/** One failed check as a line: "<id>: <field> [<detector>]: expected X, got Y (detail)". */
export function describeFailure(id: string, check: FieldCheck): string {
    return `${id}: ${check.field} [${check.detector}]: expected ${show(check.expected)}, got ${show(check.got)}${check.detail ? ` (${check.detail})` : ''}`;
}

/** Every failure of a result, one line each. */
export function failureLines(result: EntryResult): string[] {
    if (result.error) return [`${result.id}: the detectors threw: ${result.error}`];
    return result.checks.filter((check) => !check.pass).map((check) => describeFailure(result.id, check));
}

/** The report as text: a table per app (pass/fail per field), then the mismatches. */
export function formatReport(report: OfflineReport): string {
    const lines: string[] = [];
    const verified = report.results.filter((result) => result.verified).length;
    lines.push(`Offline bench: ${report.results.length} screens (${verified} verified) in ${(report.ms / 1000).toFixed(1)} s`);
    for (const app of report.summary) {
        lines.push('', `${app.app}: ${app.passed}/${app.screens} screens pass`);
        const width = Math.max(5, ...app.fields.map((tally) => tally.field.length));
        lines.push(`  ${'field'.padEnd(width)}  pass  fail`);
        for (const tally of app.fields) {
            lines.push(`  ${tally.field.padEnd(width)}  ${String(tally.pass).padStart(4)}  ${String(tally.fail).padStart(4)}`);
        }
    }
    const failed = report.results.filter((result) => !result.pass);
    lines.push('', failed.length ? `Mismatches (${failed.length} screens):` : 'No mismatches.');
    for (const result of failed) {
        for (const line of failureLines(result)) lines.push(`  ${result.verified ? '[verified] ' : ''}${line}`);
    }
    lines.push('', report.verifiedFailures
        ? `${report.verifiedFailures} verified screen(s) fail.`
        : `All verified screens pass${verified ? '' : ' (none verified yet)'}.`);
    return lines.join('\n');
}
