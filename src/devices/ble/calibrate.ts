// npm run ble:calibrate: measure a BLE phone's pointer calibration (offsetPt, maxStep, minStep, gain model,
// homeX / homeY) on the Home screen and write it into devices.json as bleCalibration (+ blePointer when the
// pointer style flags are given). Moves only, no press at all: the pointer is located in CoreDevice frames.
//
//   npm run ble:calibrate -- --udid <UDID> [--port /dev/cu.usbserial-0001] [--devices devices.json]
//                            [--radius 36.7 --border 175,34,14 --border-width 7.7] [--no-home] [--dry-run]
//   (env: IOS_UDID, BLE_SERIAL_PORT)
//
// Before running: unlock the phone, leave it on the Home screen (not in an app, no folder open), mount the
// Developer Disk Image if it rebooted (pymobiledevice3 mounter auto-mount --udid <UDID>).
//
// What it does (about 2 minutes):
// 1. Wakes the pointer with a tiny nudge and finds it (full-frame search), then glides to the screen centre.
// 2. Axis sweeps: for each report size s, `count` identical reports along +x, frame, the same back along -x,
//    frame (and the same on y). Per-report displacement = measured distance / count. One frame per sweep.
// 3. Diagonal sweeps (s, s) and (s, -s) with both components >= minStep, inside the linear range.
// 4. Fits slope + offset over the stable range, minStep = smallest size whose four directions agree (sizes under
//    ~8 units are erratic on hardware; that is reported, not fatal), maxStep = top of the linear range (<= 24);
//    fails only if 8..20 units are not linear (calibration-fit.ts). Picks the 'vector' or 'axis' diagonal model
//    with the lower residual.
// 5. Unless --no-home: homes into the top-left corner twice (SpringBoard, this is the one place it is allowed)
//    and reads homeX / homeY off the frame.
// --dry-run prints the result without writing devices.json.

import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { DvtScreenCapture } from '../dvt-capture.js';
import type { Point } from '../humanize.js';
import { loadRegisteredDevices, saveRegisteredDevices } from '../registry.js';
import { buildCalibration, diagonalSizes, fitAxis, fitGainModel, type AxisSample, type DiagonalSample } from './calibration-fit.js';
import { arg, pointerStyleFromArgs } from './cli-args.js';
import { CursorTracker, type PointerBorder, type PointerDetection } from './cursor-tracker.js';
import {
    DEFAULT_BLE_CALIBRATION, executePointerPlan, planPointerMove, planSpringBoardHoming, SPRINGBOARD_HOMING_REPORTS,
} from './pointer-planner.js';
import { BleLinkError, openBleSerialLink, type BleSerialLink } from './serial-link.js';

const AXIS_SIZES = [4, 5, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30];
/** Distance one sweep covers, points (enough for sub-0.05 pt per-report precision with an exact detector). */
const SWEEP_PT = 110;
const SETTLE_MS = 400;

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    const udid = arg(args, '--udid') ?? process.env.IOS_UDID;
    const port = arg(args, '--port') ?? process.env.BLE_SERIAL_PORT;
    const devicesPath = path.resolve(arg(args, '--devices') ?? process.env.DEVICES_CONFIG_PATH ?? 'devices.json');
    const dryRun = args.includes('--dry-run');
    const home = !args.includes('--no-home');
    if (!udid) throw new Error('no device: pass --udid <UDID> or set IOS_UDID');
    const style = pointerStyleFromArgs(args);

    const devices = await loadRegisteredDevices(devicesPath);
    const entry = devices.find((device) => device.udid === udid);
    if (!entry && !dryRun) throw new Error(`${udid} is not in ${devicesPath}: add it first (docs/ble-backend.md), or use --dry-run`);
    const pointer = style ?? entry?.blePointer;
    const border: PointerBorder | undefined = pointer?.border;

    console.log(`starting CoreDevice capture on ${udid} ...`);
    const capture = await DvtScreenCapture.start({ udid, service: 'coredevice' });
    const link = await openBleSerialLink(port, { log: (m) => console.log(m) });
    const tracker = new CursorTracker({ link, ...(pointer ? { radiusPt: pointer.radiusPt } : {}), ...(border ? { border } : {}) });
    try {
        const pong = await link.ping();
        if (!pong.ready) throw new Error('phone not ready (not connected or mouse not subscribed): check npm run ble:ping');
        console.log('The phone must be on the Home screen. Moves only, no taps.');
        for (let s = 5; s > 0; s -= 1) {
            console.log(`starting in ${s} s (Ctrl+C to stop)`);
            await delay(1000);
        }

        // Wake nudge with reports >= 8 units (smaller ones are erratic): net ~+2 pt diagonal.
        const nudge = async () => {
            await link.move(10, 10);
            await delay(link.reportIntervalMs);
            await link.move(-8, -8);
        };
        /** Find the pointer; `nudged` says a wake nudge moved it in between (a sweep measured then is discarded). */
        const locate = async (label: string): Promise<PointerDetection & { nudged: boolean }> => {
            await delay(SETTLE_MS);
            let nudged = false;
            for (let attempt = 0; attempt < 4; attempt += 1) {
                const observation = await tracker.observe(await capture.grab());
                if (observation.detection && observation.detection.confidence >= 0.7) return { ...observation.detection, nudged };
                // iOS sometimes keeps an idle pointer hidden after the first nudge: nudge again and wait.
                if (attempt >= 1) {
                    await nudge();
                    nudged = true;
                    await delay(800);
                }
            }
            throw new Error(`${label}: pointer not found (check --radius/--border, the DDI mount, and that the pointer is over the Home screen)`);
        };

        // 1. Find the pointer, then put it in the middle of the screen.
        await nudge();
        let at: Point = await locate('start');
        tracker.predict(at);
        const centre = { x: 207, y: 448 };
        const toCentre = planPointerMove(at, centre, DEFAULT_BLE_CALIBRATION, { reportIntervalMs: link.reportIntervalMs });
        await executePointerPlan(link, toCentre, { allowUnknownPosition: true });
        at = await locate('centre');
        console.log(`pointer at (${at.x.toFixed(1)}, ${at.y.toFixed(1)})`);

        /** Moved distance, or null when a wake nudge had to run before the pointer was seen (sample discarded). */
        const sweep = async (dx: number, dy: number, count: number): Promise<Point | null> => {
            try {
                for (let i = 0; i < count; i += 1) await link.move(dx, dy);
            } catch (error) {
                // A BLE hiccup (lost #ok, congestion) after the link recovered: some reports may or may not have
                // landed, so re-find the pointer and discard this sample instead of aborting the whole run.
                if (!(error instanceof BleLinkError)) throw error;
                console.log(`sweep (${dx}, ${dy}) x ${count}: link hiccup (${error.message}); sample discarded`);
                await nudge();
                at = await locate(`after hiccup (${dx}, ${dy})`);
                return null;
            }
            const next = await locate(`sweep (${dx}, ${dy}) x ${count}`);
            const moved = { x: next.x - at.x, y: next.y - at.y };
            at = next;
            if (next.nudged) {
                console.log(`sweep (${dx}, ${dy}) x ${count}: pointer was hidden, woke it; sample discarded`);
                return null;
            }
            return moved;
        };

        // 2. Axis sweeps (there and back on each axis).
        const axis: AxisSample[] = [];
        for (const s of AXIS_SIZES) {
            const count = Math.max(3, Math.round(SWEEP_PT / Math.max(1, s - 2)));
            for (const [dx, dy] of [[s, 0], [-s, 0], [0, s], [0, -s]] as const) {
                const moved = await sweep(dx, dy, count);
                if (!moved) continue;
                const along = dx !== 0 ? moved.x * Math.sign(dx) : moved.y * Math.sign(dy);
                axis.push({ s, count, movedPt: along, axis: dx !== 0 ? 'x' : 'y' });
                console.log(`axis (${dx}, ${dy}) x ${count}: ${(along / count).toFixed(2)} pt per report`);
            }
        }
        const axisFit = fitAxis(axis);
        for (const row of axisFit.table) {
            const dirs = Object.entries(row.directions).map(([k, v]) => `${k} ${v.toFixed(2)}`).join(' ');
            console.log(`  ${String(row.s).padStart(2)}u: ${row.perReportPt.toFixed(2)} pt (${dirs}; spread ${row.spreadPt.toFixed(2)}, off line ${row.residualPt.toFixed(2)})${row.linear ? '' : row.reliable ? '' : '  erratic'}${row.linear ? '' : '  outside the linear range'}`);
        }
        console.log(`linear ${axisFit.minStep}..${axisFit.linearMax} units: ${axisFit.slope.toFixed(3)} pt/unit, offset ${axisFit.offsetPt.toFixed(2)} pt, rms ${axisFit.rmsPt.toFixed(2)} pt; maxStep ${axisFit.maxStep}, minStep ${axisFit.minStep}`);

        // 3. Diagonal sweeps inside the linear range.
        const diagonal: DiagonalSample[] = [];
        for (const s of diagonalSizes(axisFit)) {
            const count = Math.max(3, Math.round(SWEEP_PT / Math.max(1, axisFit.slope * s * Math.SQRT2 - axisFit.offsetPt)));
            for (const [dx, dy] of [[s, s], [-s, -s], [s, -s], [-s, s]] as const) {
                const moved = await sweep(dx, dy, count);
                if (!moved) continue;
                diagonal.push({ dx, dy, count, moved });
                console.log(`diagonal (${dx}, ${dy}) x ${count}: (${(moved.x / count).toFixed(2)}, ${(moved.y / count).toFixed(2)}) pt per report`);
            }
        }
        const gain = fitGainModel(axisFit, diagonal, axisFit);
        console.log(`diagonal model: vector rms ${gain.rmsPt.vector.toFixed(2)} pt, axis rms ${gain.rmsPt.axis.toFixed(2)} pt -> ${gain.gainModel}`);

        // 4. Home corner (Home screen only).
        let homePoint = { x: entry?.bleCalibration?.homeX ?? DEFAULT_BLE_CALIBRATION.homeX, y: entry?.bleCalibration?.homeY ?? DEFAULT_BLE_CALIBRATION.homeY };
        if (home) {
            const seen: Point[] = [];
            for (let round = 0; round < 2; round += 1) {
                await homeOnce(link);
                // In the corner the ring is mostly off screen and can't be found, so step out by a known
                // single-axis amount (fitted axis model, the most precise one) and subtract it.
                const S = 20, NX = 4, NY = 6;
                for (let i = 0; i < NX; i += 1) await link.move(S, 0);
                for (let i = 0; i < NY; i += 1) await link.move(0, S);
                const step = axisFit.slope * S - axisFit.offsetPt;
                const p = await locate(`home ${round + 1}`);
                seen.push({ x: p.x - NX * step, y: p.y - NY * step });
            }
            homePoint = { x: (seen[0]!.x + seen[1]!.x) / 2, y: (seen[0]!.y + seen[1]!.y) / 2 };
            console.log(`home corner (${homePoint.x.toFixed(2)}, ${homePoint.y.toFixed(2)}) (two rounds ${Math.hypot(seen[0]!.x - seen[1]!.x, seen[0]!.y - seen[1]!.y).toFixed(2)} pt apart)`);
        }

        const calibration = buildCalibration(axisFit, gain, homePoint);
        console.log('\nbleCalibration:', JSON.stringify(calibration));
        if (style) console.log('blePointer:', JSON.stringify(style));
        if (dryRun || !entry) {
            console.log(`dry run: ${devicesPath} not changed`);
            return;
        }
        // Keep the gain-probe corrections (planGain, restBonusPt) a previous ble:gain-probe --write measured.
        const previous = entry.bleCalibration;
        entry.bleCalibration = {
            ...calibration,
            ...(previous?.planGain !== undefined ? { planGain: previous.planGain } : {}),
            ...(previous?.restBonusPt !== undefined ? { restBonusPt: previous.restBonusPt } : {}),
        };
        if (style) entry.blePointer = style;
        await saveRegisteredDevices(devices, devicesPath);
        console.log(`written to ${devicesPath} (${entry.name || udid})`);
    } finally {
        capture.close();
        await link.close({ release: false }); // moves only: never send a button report
    }
}

async function homeOnce(link: BleSerialLink): Promise<void> {
    const plan = planSpringBoardHoming(DEFAULT_BLE_CALIBRATION, { reportIntervalMs: link.reportIntervalMs });
    if (plan.reports.length !== SPRINGBOARD_HOMING_REPORTS.length) throw new Error('unexpected homing plan');
    await executePointerPlan(link, plan, { onSpringBoard: true });
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
});
