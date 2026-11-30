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
// 3. Diagonal sweeps (s, s) and (s, -s) inside the linear range.
// 4. Fits offsetPt / linear range / minStep (calibration-fit.ts), picks the 'vector' or 'axis' diagonal model
//    with the lower residual, maxStep = end of the linear range - 2.
// 5. Unless --no-home: homes into the top-left corner twice (SpringBoard, this is the one place it is allowed)
//    and reads homeX / homeY off the frame.
// --dry-run prints the result without writing devices.json.

import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { DvtScreenCapture } from '../dvt-capture.js';
import type { Point } from '../humanize.js';
import { loadRegisteredDevices, saveRegisteredDevices } from '../registry.js';
import { buildCalibration, fitAxis, fitGainModel, type AxisSample, type DiagonalSample } from './calibration-fit.js';
import { arg, pointerStyleFromArgs } from './cli-args.js';
import { CursorTracker, type PointerBorder, type PointerDetection } from './cursor-tracker.js';
import {
    DEFAULT_BLE_CALIBRATION, executePointerPlan, planPointerMove, planSpringBoardHoming, SPRINGBOARD_HOMING_REPORTS,
} from './pointer-planner.js';
import { openBleSerialLink, type BleSerialLink } from './serial-link.js';

const AXIS_SIZES = [4, 5, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30];
const DIAGONAL_SIZES = [4, 6, 8, 11, 14];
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

        const locate = async (label: string): Promise<PointerDetection> => {
            await delay(SETTLE_MS);
            for (let attempt = 0; attempt < 4; attempt += 1) {
                const observation = await tracker.observe(await capture.grab());
                if (observation.detection && observation.detection.confidence >= 0.7) return observation.detection;
                // iOS sometimes keeps an idle pointer hidden after the first nudge: nudge again (net +2 pt) and wait.
                if (attempt >= 1) {
                    await link.move(6, 6);
                    await delay(link.reportIntervalMs);
                    await link.move(-4, -4);
                    await delay(800);
                }
            }
            throw new Error(`${label}: pointer not found (check --radius/--border, the DDI mount, and that the pointer is over the Home screen)`);
        };

        // 1. Find the pointer, then put it in the middle of the screen.
        await link.move(6, 6);
        await link.move(-4, -4);
        let at: Point = await locate('start');
        tracker.predict(at);
        const centre = { x: 207, y: 448 };
        const toCentre = planPointerMove(at, centre, DEFAULT_BLE_CALIBRATION, { reportIntervalMs: link.reportIntervalMs });
        await executePointerPlan(link, toCentre, { allowUnknownPosition: true });
        at = await locate('centre');
        console.log(`pointer at (${at.x.toFixed(1)}, ${at.y.toFixed(1)})`);

        const sweep = async (dx: number, dy: number, count: number): Promise<Point> => {
            for (let i = 0; i < count; i += 1) await link.move(dx, dy);
            const next = await locate(`sweep (${dx}, ${dy}) x ${count}`);
            const moved = { x: next.x - at.x, y: next.y - at.y };
            at = next;
            return moved;
        };

        // 2. Axis sweeps (there and back on each axis).
        const axis: AxisSample[] = [];
        for (const s of AXIS_SIZES) {
            const count = Math.max(3, Math.round(SWEEP_PT / Math.max(1, s - 2)));
            for (const [dx, dy] of [[s, 0], [-s, 0], [0, s], [0, -s]] as const) {
                const moved = await sweep(dx, dy, count);
                const along = dx !== 0 ? moved.x * Math.sign(dx) : moved.y * Math.sign(dy);
                axis.push({ s, count, movedPt: along });
                console.log(`axis (${dx}, ${dy}) x ${count}: ${(along / count).toFixed(2)} pt per report`);
            }
        }
        const axisFit = fitAxis(axis);
        console.log(`linear ${axisFit.minStep}..${axisFit.linearMax} units, offset ${axisFit.offsetPt.toFixed(2)} pt, slope ${axisFit.slope.toFixed(3)}, rms ${axisFit.rmsPt.toFixed(2)} pt`);
        if (Math.abs(axisFit.slope - 1) > 0.03) {
            console.warn(`WARNING: ${axisFit.slope.toFixed(3)} pt per unit instead of 1: the planner's s - offset model will be off on this phone`);
        }

        // 3. Diagonal sweeps inside the linear range.
        const diagonal: DiagonalSample[] = [];
        for (const s of DIAGONAL_SIZES.filter((d) => Math.hypot(d, d) <= axisFit.maxStep)) {
            const count = Math.max(3, Math.round(SWEEP_PT / Math.max(1, s * 1.41 - 2)));
            for (const [dx, dy] of [[s, s], [-s, -s], [s, -s], [-s, s]] as const) {
                const moved = await sweep(dx, dy, count);
                diagonal.push({ dx, dy, count, moved });
                console.log(`diagonal (${dx}, ${dy}) x ${count}: (${(moved.x / count).toFixed(2)}, ${(moved.y / count).toFixed(2)}) pt per report`);
            }
        }
        const gain = fitGainModel(axisFit.offsetPt, diagonal, axisFit);
        console.log(`diagonal model: vector rms ${gain.rmsPt.vector.toFixed(2)} pt, axis rms ${gain.rmsPt.axis.toFixed(2)} pt -> ${gain.gainModel}`);

        // 4. Home corner (Home screen only).
        let homePoint = { x: entry?.bleCalibration?.homeX ?? DEFAULT_BLE_CALIBRATION.homeX, y: entry?.bleCalibration?.homeY ?? DEFAULT_BLE_CALIBRATION.homeY };
        if (home) {
            const seen: Point[] = [];
            for (let round = 0; round < 2; round += 1) {
                await homeOnce(link);
                const p = await locate(`home ${round + 1}`);
                seen.push(p);
                // Leave the corner before the next round so it really slides in again.
                for (let i = 0; i < 6; i += 1) await link.move(14, 12);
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
        entry.bleCalibration = calibration;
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
