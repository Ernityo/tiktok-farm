// npm run ble:tap-check: the Track 2 accuracy check (docs/control-hardening-and-ble-plan.md: 20+ consecutive taps
// across all quadrants within <= 2 pt, zero in-app edge-homes), run through the BLE hands (ble-hands.ts) exactly as flows
// use them. DRY RUN BY DEFAULT: the pointer glides to each target, the verify/correct step runs, and a check
// frame measures where it ended up. Nothing is pressed unless --press is given.
//
//   npm run ble:tap-check -- --udid <UDID> [--port /dev/cu.usbserial-0001] [--devices devices.json]
//                            [--radius 36.7 --border 175,34,14 --border-width 7.7] [--seed N]
//                            [--targets "x,y;x,y;..."] [--correct-above 1.5] [--home] [--press]
//   (env: IOS_UDID, BLE_SERIAL_PORT)
//
// Calibration and pointer style come from the phone's devices.json entry (bleCalibration / blePointer);
// the flags override the style. Before running: unlock the phone, Home screen, DDI mounted.
// --home: if the pointer can't be found at the start, home once into the top-left corner (Home screen only).
// --press: really click at every target. Only on a screen where a tap does nothing harmful (an empty Home
// screen page, or Farm Bench's canvas): on a normal Home screen it WILL open apps.

import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';

import { seededRandom } from '../../bench/feed-order.js';
import type { Point } from '../humanize.js';
import { openBlePhone } from '../open-phone.js';
import { loadRegisteredDevices, type RegisteredDevice } from '../registry.js';
import { arg, defaultTapTargets, parseTargets, pointerStyleFromArgs } from './cli-args.js';

const fmt = (p: Point | null | undefined) => (p ? `(${p.x.toFixed(1)}, ${p.y.toFixed(1)})` : '—');

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    const udid = arg(args, '--udid') ?? process.env.IOS_UDID;
    if (!udid) throw new Error('no device: pass --udid <UDID> or set IOS_UDID');
    const devicesPath = path.resolve(arg(args, '--devices') ?? process.env.DEVICES_CONFIG_PATH ?? 'devices.json');
    const entry = (await loadRegisteredDevices(devicesPath)).find((device) => device.udid === udid);
    const press = args.includes('--press');
    const seedArg = arg(args, '--seed');
    const seed = seedArg ? Number.parseInt(seedArg, 10) : Date.now() % 1_000_000;
    const correctAbove = Number.parseFloat(arg(args, '--correct-above') ?? '1.5');
    const pointer = pointerStyleFromArgs(args) ?? entry?.blePointer;
    const port = arg(args, '--port') ?? entry?.bleSerialPort ?? process.env.BLE_SERIAL_PORT;

    // The phone's entry, or a bare BLE one for a phone that is not in devices.json.
    const device: RegisteredDevice = entry ?? { name: udid, udid, hands: 'ble', pluginData: {} };
    const phone = await openBlePhone(device, {
        ble: {
            serialPort: port,
            pointer,
            random: seededRandom(seed),
            idleCloseMs: 0,
            // Measure every target: a frame before every press, correct anything over --correct-above.
            policy: { verifyEveryPress: true, correctionThresholdPt: correctAbove },
        },
    });
    const remote = phone.hands;
    try {
        const { screenSize } = phone.screen;
        const targetsArg = arg(args, '--targets');
        const targets = targetsArg ? parseTargets(targetsArg) : defaultTapTargets(screenSize.width, screenSize.height);
        console.log(`${udid}: ${screenSize.width} x ${screenSize.height} pt, port ${port}, seed ${seed}, ${targets.length} targets, calibration ${entry?.bleCalibration ? 'from devices.json' : 'default (11 Pro Max)'}, pointer ${JSON.stringify(pointer ?? 'stock')}`);
        console.log(press ? 'PRESS MODE: every target is clicked. Make sure taps there are harmless.' : 'Dry run: moves and frames only, no press (add --press to click).');
        for (let s = 5; s > 0; s -= 1) {
            console.log(`starting in ${s} s (Ctrl+C to stop)`);
            await delay(1000);
        }

        await remote.relocate({ onSpringBoard: args.includes('--home') });
        const homingsAtStart = remote.stats.homings;
        const rows: Array<{ target: Point; predicted: Point | null; detected: Point | null; driftPt: number | null; final: Point | null; errorPt: number | null; corrected: boolean }> = [];
        const verifyProblems: Array<string | undefined> = [];
        for (const [i, target] of targets.entries()) {
            let predicted: Point | null;
            if (press) {
                await remote.tap(target);
                predicted = remote.lastVerify?.predicted ?? null;
            } else {
                predicted = (await remote.aimAt(target)).predicted;
            }
            const verify = remote.lastVerify;
            // The pointer does not move during a click: the check frame shows where the press landed. Let it settle
            // first so the frame is not taken before iOS redraws it.
            await delay(400);
            const { observation } = await remote.captureWithPointer();
            const final = observation?.detection ? { x: observation.detection.x, y: observation.detection.y } : null;
            const errorPt = final ? Math.hypot(final.x - target.x, final.y - target.y) : null;
            const detected = verify?.detected ?? null;
            const driftPt = detected && verify?.predicted ? Math.hypot(detected.x - verify.predicted.x, detected.y - verify.predicted.y) : null;
            rows.push({ target, predicted, detected, driftPt, final, errorPt, corrected: verify?.corrected ?? false });
            verifyProblems.push(verify?.problem);
            console.log(`#${String(i + 1).padStart(2)} target ${fmt(target)} predicted ${fmt(predicted)} detected ${fmt(detected)}`
                + ` drift ${driftPt === null ? '—' : driftPt.toFixed(1)} pt${verify?.corrected ? ' corrected' : ''}`
                + ` -> ${press ? 'pressed at' : 'rests at'} ${fmt(final)} error ${errorPt === null ? 'NOT FOUND' : `${errorPt.toFixed(2)} pt`}${errorPt !== null && errorPt <= 2 ? '' : '  <-- MISS'}`);
            for (const [n, attempt] of (verify?.attempts ?? []).entries()) {
                const planned = attempt.planned ? `planned (${attempt.planned.dx.toFixed(1)}, ${attempt.planned.dy.toFixed(1)}) pt in ${attempt.reports} reports` : 'not planned';
                const seen = attempt.observed ? `seen at ${fmt(attempt.observed)}, moved ${attempt.movedPt!.toFixed(1)} pt` : 'not seen after it';
                console.log(`      correction ${n + 1}: miss ${attempt.fromPt.toFixed(1)} pt, ${planned}, ${seen}${attempt.error ? ` [${attempt.error}]` : ''}`);
            }
            if (verify?.problem) console.log(`      PROBLEM: ${verify.problem}`);
            if (verify?.final && final && Math.hypot(verify.final.x - final.x, verify.final.y - final.y) > 1) {
                console.log(`      NOTE: the check frame differs from the last correction frame by ${Math.hypot(verify.final.x - final.x, verify.final.y - final.y).toFixed(1)} pt (stale frame or late pointer redraw?)`);
            }
        }
        const errors = rows.map((r) => r.errorPt);
        let streak = 0;
        let best = 0;
        for (const e of errors) {
            streak = e !== null && e <= 2 ? streak + 1 : 0;
            best = Math.max(best, streak);
        }
        const found = errors.filter((e): e is number => e !== null);
        const s = remote.stats;
        console.log('');
        console.log(`within 2 pt: ${found.filter((e) => e <= 2).length}/${rows.length}, longest streak ${best}, max error ${found.length ? Math.max(...found).toFixed(2) : '—'} pt, mean ${found.length ? (found.reduce((a, b) => a + b, 0) / found.length).toFixed(2) : '—'} pt`);
        const problems = rows.filter((_, i) => verifyProblems[i]).length;
        if (problems) console.log(`${problems} target(s) where the corrections stopped short (see PROBLEM lines)`);
        console.log(`max dead-reckoning drift ${Math.max(0, ...rows.map((r) => r.driftPt ?? 0)).toFixed(1)} pt, corrections ${s.corrections}, frames ${s.grabs}, wake nudges ${s.nudges}, stroke retries ${s.retries}, homings ${s.homings}`);
        const pass = best >= 20 && s.homings === homingsAtStart;
        console.log(pass ? 'PASS: 20+ consecutive targets within 2 pt, no edge-homing during the run' : 'FAIL: fewer than 20 consecutive targets within 2 pt (or an unexpected homing)');
        if (!pass) process.exitCode = 2;
    } finally {
        await phone.close();
    }
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
});
