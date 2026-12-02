// npm run ble:gain-probe: find out why long planned moves undershoot (tap-check 2026-11-30: 6-12 % short on
// 300-650 pt moves) by measuring iOS's per-report gain under the conditions the planner creates. Moves only, no
// press; Home screen; pointer located in CoreDevice frames. About 3-4 minutes.
//
//   npm run ble:gain-probe -- --udid <UDID> [--port /dev/cu.usbserial-0001] [--devices devices.json]
//                             [--radius 36.7 --border 175,34,14 --border-width 7.7] [--out gain-probe.json]
//                             [--seed N] [--skip pacing,angles,minor,moves,rest] [--write]
//
// --write: from the "moves" and "rest" parts, set bleCalibration.planGain (planner moves' measured / planned,
// times the current planGain) and bleCalibration.restBonusPt (extra movement of one report after rest) in
// --devices. A quick write-only run: --skip pacing,angles --write.
// The JSON (--out) is written even when the run stops early (with "aborted"); a section where the pointer
// is lost is skipped, not fatal.
//
// Parts (each sample = a burst of reports from rest, then a frame; a sample whose frame needed a wake nudge or
// that hit a link hiccup is discarded):
//   pacing: the same report (0, +-s) for s = 8, 16, 22 at 17 / 25 / 35 / 50 ms between reports.
//   angles: mixed-angle reports (8,16) (16,8) (8,22) (22,8) (12,20) (20,12) (16,16) (12,12) (8,8), there and back.
//   minor:  reports with one component under minStep but a vector length above it: (2,12) (4,12) (6,12) (3,18)
//           (6,18) and the same sideways, there and back. If they follow the vector model, the planner does not
//           need its "every non-zero component >= minStep" rule (the cause of the zigzag in glides).
//   moves:  full planner moves (450 pt down, 450 pt up, 300 pt diagonal and back), 3 times, measured vs the plan.
//   rest:   bursts of k = 1, 2, 4, 8 reports of (12, 0) then (-12, 0) (back), each after 1.5 s still: rest bonus.
// Ratios are measured / predicted by the calibration (devices.json bleCalibration, else the default).

import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

import { seededRandom } from '../../bench/feed-order.js';
import { HelperEyes } from '../eyes/helper-eyes.js';
import type { Point } from '../humanize.js';
import { loadRegisteredDevices, saveRegisteredDevices } from '../registry.js';
import { arg, pointerStyleFromArgs } from './cli-args.js';
import { CursorTracker, type PointerBorder } from './cursor-tracker.js';
import { compareMove, compareReports, fitStartLoss, gainCorrections, summarize, type GainComparison } from './gain-probe-analysis.js';
import { DEFAULT_BLE_CALIBRATION, executePointerPlan, planPointerMove, resolveCalibration } from './pointer-planner.js';
import { BleLinkError, openBleSerialLink } from './serial-link.js';

const SETTLE_MS = 400;
const SWEEP_PT = 110;

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    const udid = arg(args, '--udid') ?? process.env.IOS_UDID;
    if (!udid) throw new Error('no device: pass --udid <UDID> or set IOS_UDID');
    const devicesPath = path.resolve(arg(args, '--devices') ?? process.env.DEVICES_CONFIG_PATH ?? 'devices.json');
    const devices = await loadRegisteredDevices(devicesPath);
    const entry = devices.find((device) => device.udid === udid);
    const write = args.includes('--write');
    if (write && !entry) throw new Error(`--write: ${udid} is not in ${devicesPath}`);
    const port = arg(args, '--port') ?? entry?.bleSerialPort ?? process.env.BLE_SERIAL_PORT;
    const pointer = pointerStyleFromArgs(args) ?? entry?.blePointer;
    const border: PointerBorder | undefined = pointer?.border;
    const cal = resolveCalibration(entry?.bleCalibration ?? DEFAULT_BLE_CALIBRATION);
    const out = path.resolve(arg(args, '--out') ?? `gain-probe-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    const seedArg = arg(args, '--seed');
    const seed = seedArg ? Number.parseInt(seedArg, 10) : Date.now() % 1_000_000;
    const skip = new Set((arg(args, '--skip') ?? '').split(',').filter(Boolean));
    const random = seededRandom(seed);

    console.log(`starting CoreDevice capture on ${udid} ...`);
    const capture = new HelperEyes({ udid, service: 'coredevice' });
    const link = await openBleSerialLink(port, { log: (m) => console.log(m) });
    const tracker = new CursorTracker({ link, ...(pointer ? { radiusPt: pointer.radiusPt } : {}), ...(border ? { border } : {}) });
    const results: Record<string, unknown[]> = { pacing: [], angles: [], minor: [], moves: [], rest: [] };
    const startedAt = performance.now();
    let aborted: string | undefined;
    const skipped: string[] = [];
    let counters: Record<string, unknown> = {};
    try {
        const pong = await link.ping();
        if (!pong.ready) throw new Error('phone not ready (not connected or mouse not subscribed): check npm run ble:ping');
        console.log(`calibration ${JSON.stringify(cal)} (${entry?.bleCalibration ? 'devices.json' : 'default'}), link report interval ${link.reportIntervalMs} ms, seed ${seed}`);
        console.log('The phone must be on the Home screen. Moves only, no taps.');
        for (let s = 5; s > 0; s -= 1) {
            console.log(`starting in ${s} s (Ctrl+C to stop)`);
            await delay(1000);
        }
        const before = await link.ping();
        counters = { before };

        const nudge = async () => {
            await link.move(cal.minStep + 2, cal.minStep + 2);
            await link.move(-cal.minStep, -cal.minStep);
        };
        /** The pointer's position; `nudged` when a wake nudge had to move it first (the sample is then discarded).
         * Throws PointerLost after 6 looks (the caller skips the rest of its section). */
        const locate = async (label: string): Promise<Point & { nudged: boolean }> => {
            await delay(SETTLE_MS);
            let nudged = false;
            for (let attempt = 0; attempt < 6; attempt += 1) {
                const observation = await tracker.observe(await capture.frame());
                if (observation.detection && observation.detection.confidence >= 0.7) {
                    return { x: observation.detection.x, y: observation.detection.y, nudged };
                }
                if (attempt >= 1) {
                    await nudge();
                    nudged = true;
                    await delay(800);
                }
            }
            throw new PointerLost(`${label}: pointer not found (check --radius/--border, the DDI mount, the Home screen)`);
        };
        /** Run one section; a lost pointer skips the rest of it (re-found before the next section). */
        const section = async (name: string, run: () => Promise<void>) => {
            if (skip.has(name)) return;
            try {
                await run();
            } catch (error) {
                if (!(error instanceof PointerLost)) throw error;
                console.log(`  ${name}: ${error.message}; skipping the rest of this section`);
                skipped.push(`${name}: ${error.message}`);
                tracker.reset();
                at = await locate(`re-find after ${name}`);
                tracker.predict(at);
            }
        };

        await nudge();
        let at: Point = await locate('start');
        tracker.predict(at);
        /** Put the pointer at `p` (planned move, then located: not a measurement). */
        const goTo = async (p: Point) => {
            const plan = planPointerMove(at, p, cal, { random, reportIntervalMs: link.reportIntervalMs });
            await executePointerPlan(link, plan, { allowUnknownPosition: true });
            at = await locate(`go to (${p.x}, ${p.y})`);
        };

        /** `count` reports (dx, dy) with `gapMs` between them; null when the sample must be discarded. */
        const burst = async (dx: number, dy: number, count: number, gapMs: number): Promise<{ moved: Point; meanGapMs: number } | null> => {
            const sentAt: number[] = [];
            try {
                for (let i = 0; i < count; i += 1) {
                    if (i > 0) {
                        const wait = sentAt[i - 1]! + gapMs - performance.now();
                        if (wait > 1) await delay(wait);
                    }
                    await link.move(dx, dy);
                    sentAt.push(performance.now());
                }
            } catch (error) {
                if (!(error instanceof BleLinkError)) throw error;
                console.log(`  (${dx}, ${dy}) x ${count}: link hiccup, discarded`);
                await nudge();
                at = await locate('after hiccup');
                return null;
            }
            const next = await locate(`(${dx}, ${dy}) x ${count}`);
            const moved = { x: next.x - at.x, y: next.y - at.y };
            at = next;
            if (next.nudged) {
                console.log(`  (${dx}, ${dy}) x ${count}: pointer was hidden, discarded`);
                return null;
            }
            const gaps = sentAt.slice(1).map((t, i) => t - sentAt[i]!);
            return { moved, meanGapMs: gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : 0 };
        };
        const fmt = (c: GainComparison) => `ratio ${c.ratio.toFixed(3)} (${Math.hypot(c.perReport.x, c.perReport.y).toFixed(2)} vs ${Math.hypot(c.predicted.x, c.predicted.y).toFixed(2)} pt/report, perp ${c.perpendicularPt.toFixed(2)})`;

        // ---- pacing
        await section('pacing', async () => {
            console.log('\n== pacing: same report, different gaps (vertical, there and back)');
            await goTo({ x: 207, y: 448 });
            for (const s of [8, 16, 22].filter((v) => v <= cal.maxStep)) {
                const count = Math.max(4, Math.round(SWEEP_PT / reportLength(cal, s)));
                for (const gapMs of [17, 25, 35, 50]) {
                    for (const sign of [1, -1]) {
                        const r = await burst(0, sign * s, count, gapMs);
                        if (!r) continue;
                        const c = compareReports(cal, 0, sign * s, count, r.moved);
                        results.pacing!.push({ s, sign, gapMs, actualGapMs: r.meanGapMs, count, ...c });
                        console.log(`  s ${String(sign * s).padStart(3)} gap ${gapMs} ms (actual ${r.meanGapMs.toFixed(1)}): ${fmt(c)}`);
                    }
                }
            }
        });

        // ---- angles
        await section('angles', async () => {
            console.log('\n== angles: mixed reports, there and back');
            await goTo({ x: 207, y: 448 });
            const reports: Array<[number, number]> = [[8, 8], [12, 12], [16, 16], [8, 16], [16, 8], [8, 22], [22, 8], [12, 20], [20, 12]];
            for (const [dx, dy] of reports.filter(([x, y]) => Math.hypot(x, y) <= cal.maxStep)) {
                const count = Math.max(4, Math.round(SWEEP_PT / reportLength(cal, Math.hypot(dx, dy))));
                for (const sign of [1, -1]) {
                    const r = await burst(sign * dx, sign * dy, count, link.reportIntervalMs);
                    if (!r) continue;
                    const c = compareReports(cal, sign * dx, sign * dy, count, r.moved);
                    const axisModel = compareReports({ ...cal, gainModel: cal.gainModel === 'vector' ? 'axis' : 'vector' }, sign * dx, sign * dy, count, r.moved);
                    results.angles!.push({ dx: sign * dx, dy: sign * dy, count, ...c, otherModelRatio: axisModel.ratio });
                    console.log(`  (${sign * dx}, ${sign * dy}) x ${count}: ${fmt(c)}; ${cal.gainModel === 'vector' ? 'axis' : 'vector'} model ratio ${axisModel.ratio.toFixed(3)}`);
                }
            }
        });

        // ---- minor: a small sideways component inside a report that is long enough as a whole
        await section('minor', async () => {
            console.log('\n== minor: reports with one component under minStep (vector length >= minStep), there and back');
            await goTo({ x: 207, y: 448 });
            const reports: Array<[number, number]> = [[2, 12], [4, 12], [6, 12], [3, 18], [6, 18], [12, 2], [12, 4], [12, 6], [18, 3], [18, 6], [-4, 12], [12, -4]];
            for (const [dx, dy] of reports.filter(([x, y]) => Math.hypot(x, y) <= cal.maxStep)) {
                const count = Math.max(4, Math.round(SWEEP_PT / reportLength(cal, Math.hypot(dx, dy))));
                for (const sign of [1, -1]) {
                    const r = await burst(sign * dx, sign * dy, count, link.reportIntervalMs);
                    if (!r) continue;
                    // Always against the vector model: the axis model gives a component under minStep no movement at all.
                    const c = compareReports({ ...cal, gainModel: 'vector' }, sign * dx, sign * dy, count, r.moved);
                    results.minor!.push({ dx: sign * dx, dy: sign * dy, count, ...c });
                    console.log(`  (${sign * dx}, ${sign * dy}) x ${count}: ${fmt(c)}; moved (${c.perReport.x.toFixed(2)}, ${c.perReport.y.toFixed(2)}) vs (${c.predicted.x.toFixed(2)}, ${c.predicted.y.toFixed(2)}) pt/report`);
                }
            }
        });

        // ---- planner moves
        await section('moves', async () => {
            console.log('\n== planner moves vs plan (3 rounds)');
            const legs: Array<[string, Point, Point]> = [
                ['450 down', { x: 207, y: 220 }, { x: 207, y: 670 }],
                ['450 up', { x: 207, y: 670 }, { x: 207, y: 220 }],
                ['300 diagonal', { x: 100, y: 300 }, { x: 312, y: 512 }],
                ['300 diagonal back', { x: 312, y: 512 }, { x: 100, y: 300 }],
            ];
            for (let round = 1; round <= 3; round += 1) {
                for (const [label, from, to] of legs) {
                    if (Math.hypot(at.x - from.x, at.y - from.y) > 3) await goTo(from);
                    // The pointer has been still for the frame (~1.4 s): plan from rest, as BleHands does.
                    const plan = planPointerMove(at, to, cal, { random, reportIntervalMs: link.reportIntervalMs, fromRest: true });
                    const start = { ...at };
                    let ok = true;
                    try {
                        await executePointerPlan(link, plan, { allowUnknownPosition: true });
                    } catch (error) {
                        if (!(error instanceof BleLinkError)) throw error;
                        ok = false;
                    }
                    const next = await locate(label);
                    at = next;
                    if (!ok || next.nudged) {
                        console.log(`  ${label}: discarded (${ok ? 'pointer was hidden' : 'link hiccup'})`);
                        continue;
                    }
                    const planned = { x: plan.end.x - plan.from.x, y: plan.end.y - plan.from.y };
                    const measured = { x: next.x - start.x, y: next.y - start.y };
                    const c = compareMove(planned, measured);
                    const sizes = plan.reports.map((r) => Math.hypot(r.dx, r.dy));
                    const meanSize = sizes.reduce((a, b) => a + b, 0) / sizes.length;
                    const meanDelay = plan.durationMs / Math.max(1, plan.reports.length - 1);
                    results.moves!.push({ round, label, planned, measured, reports: plan.reports.length, meanReportUnits: meanSize, maxReportUnits: Math.max(...sizes), meanDelayMs: meanDelay, ...c });
                    console.log(`  ${round} ${label.padEnd(18)} ratio ${c.ratio.toFixed(3)} short ${c.shortfallPt.toFixed(1)} pt perp ${c.perpendicularPt.toFixed(1)} pt (${plan.reports.length} reports, mean ${meanSize.toFixed(1)} u, max ${Math.max(...sizes).toFixed(1)} u, ${meanDelay.toFixed(1)} ms apart)`);
                }
            }
        });

        // ---- rest bonus (there and back, so the pointer stays near the middle)
        await section('rest', async () => {
            console.log('\n== rest: bursts of k reports after 1.5 s still (model = no bonus)');
            await goTo({ x: 207, y: 448 });
            const s = Math.min(12, cal.maxStep);
            const samples: Record<number, Array<{ k: number; alongPt: number }>> = { 1: [], [-1]: [] };
            for (const k of [1, 2, 4, 8, 1, 2, 4, 8]) {
                for (const sign of [1, -1]) {
                    await delay(1500);
                    const r = await burst(sign * s, 0, k, link.reportIntervalMs);
                    if (!r) continue;
                    const c = compareReports(cal, sign * s, 0, k, r.moved);
                    const predictedPt = Math.hypot(c.predicted.x, c.predicted.y) * k;
                    const alongPt = c.ratio * predictedPt;
                    samples[sign]!.push({ k, alongPt });
                    results.rest!.push({ s: sign * s, k, alongPt, predictedPt, bonusPt: alongPt - predictedPt, ratio: c.ratio });
                    console.log(`  (${sign * s}, 0) x ${k} after rest: moved ${alongPt.toFixed(2)} pt, model ${predictedPt.toFixed(2)} pt (extra ${(alongPt - predictedPt).toFixed(2)} pt)`);
                }
            }
            for (const sign of [1, -1]) {
                const list = samples[sign]!;
                if (new Set(list.map((x) => x.k)).size < 2) continue;
                const fit = fitStartLoss(list);
                results.rest!.push({ s: sign * s, fit });
                console.log(`  fit (${sign * s}, 0): ${fit.perReportPt.toFixed(2)} pt per report, ${(-fit.lossPt).toFixed(2)} pt extra per burst`);
            }
        });

        // ---- summary
        const after = await link.ping();
        counters = { before, after };
        const ratio = (part: string, filter: (row: Record<string, unknown>) => boolean = () => true) =>
            summarize((results[part] as Array<Record<string, unknown>>).filter((row) => typeof row.ratio === 'number' && filter(row)).map((row) => row.ratio as number));
        const line = (label: string, s: ReturnType<typeof summarize>) =>
            console.log(`${label.padEnd(26)} ${s.n ? `mean ${s.mean.toFixed(3)}  min ${s.min.toFixed(3)}  max ${s.max.toFixed(3)}  (n ${s.n})` : 'no data'}`);
        console.log('\n== summary (ratio = measured / model)');
        for (const gapMs of [17, 25, 35, 50]) line(`pacing ${gapMs} ms`, ratio('pacing', (r) => r.gapMs === gapMs));
        for (const s of [8, 16, 22]) line(`pacing s=${s}`, ratio('pacing', (r) => r.s === s));
        line('angles 45 deg', ratio('angles', (r) => Math.abs(r.dx as number) === Math.abs(r.dy as number)));
        line('angles mixed', ratio('angles', (r) => Math.abs(r.dx as number) !== Math.abs(r.dy as number)));
        line('planner moves', ratio('moves'));
        line('rest bursts', ratio('rest'));
        console.log(`ESP32 counters: drops ${before.drops} -> ${after.drops}, notify retries ${before.notifyRetries} -> ${after.notifyRetries}; took ${((performance.now() - startedAt) / 1000).toFixed(0)} s`);

        const corrections = gainCorrections(cal, results.moves as never, results.rest as never);
        results.corrections = [corrections];
        console.log(`\nproposed: planGain ${corrections.planGain?.toFixed(3) ?? '— (need >= 4 planner moves)'}, restBonusPt ${corrections.restBonusPt?.toFixed(2) ?? '— (need >= 2 single-report rest bursts)'}`);
        if (write) {
            const target = devices.find((device) => device.udid === udid)!;
            const updated = { ...cal, ...(target.bleCalibration ?? {}) };
            if (corrections.planGain !== undefined) updated.planGain = Math.round(corrections.planGain * 1000) / 1000;
            if (corrections.restBonusPt !== undefined) updated.restBonusPt = Math.round(corrections.restBonusPt * 100) / 100;
            target.bleCalibration = updated;
            await saveRegisteredDevices(devices, devicesPath);
            console.log(`written to ${devicesPath}: ${JSON.stringify(updated)}`);
        }
    } catch (error) {
        aborted = error instanceof Error ? error.message : String(error);
        throw error;
    } finally {
        await capture.close();
        await link.close({ release: false }).catch(() => undefined); // moves only: never send a button report
        await writeFile(out, `${JSON.stringify({ udid, seed, calibration: cal, reportIntervalMs: link.reportIntervalMs, counters, skipped, ...(aborted ? { aborted } : {}), results }, null, 2)}\n`);
        console.log(`saved ${out}${aborted ? ' (partial: the run stopped early)' : ''}`);
    }
}

/** Points one report of vector length `units` moves under the calibration (for sizing bursts). */
class PointerLost extends Error {}

function reportLength(cal: ReturnType<typeof resolveCalibration>, units: number): number {
    return Math.max(1, cal.gainPerUnit * units - cal.offsetPt);
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
});
