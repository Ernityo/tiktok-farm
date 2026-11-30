// Manual hardware check for the pointer planner: homes once, then moves the AssistiveTouch pointer through a
// few planned moves and prints planned vs predicted positions, so you can watch the pointer on the phone.
// Moves only: it never presses or releases the button (no taps, no drags).
//
//   npm run ble:move-check -- /dev/cu.usbserial-0001 [--seed N]
//   BLE_SERIAL_PORT=/dev/cu.usbserial-0001 npm run ble:move-check
//
// Before running: unlock the phone and leave it on the Home screen (SpringBoard). The script homes the pointer
// into the top-left corner once at the start, and homing is SpringBoard-only (never inside an app).

import { setTimeout as delay } from 'node:timers/promises';

import type { Point } from '../humanize.js';
import {
    DEFAULT_BLE_CALIBRATION,
    executePointerPlan,
    planPointerMove,
    planSpringBoardHoming,
    type PointerPlan,
} from './pointer-planner.js';
import { openBleSerialLink } from './serial-link.js';
import { seededRandom } from '../../bench/feed-order.js';

/** Targets on an iPhone 11 Pro Max (414 x 896 pt), plus two short relative moves at the end. */
const TARGETS: Point[] = [
    { x: 207, y: 448 },
    { x: 90, y: 180 },
    { x: 330, y: 260 },
    { x: 300, y: 760 },
    { x: 110, y: 640 },
    { x: 207, y: 448 },
];
const SHORT_MOVES: Point[] = [
    { x: 3, y: 2 },
    { x: -1, y: 4 },
];

const fmt = (p: Point) => `(${p.x.toFixed(2)}, ${p.y.toFixed(2)})`;

function describe(label: string, plan: PointerPlan): void {
    const sample = plan.reports.slice(0, 6).map((r) => `${r.dx},${r.dy}`).join(' ');
    console.log(
        `${label}: target ${fmt(plan.to)} predicted ${fmt(plan.end)} error ${plan.errorPt.toFixed(2)} pt, ` +
            `${plan.reports.length} reports, ~${plan.durationMs.toFixed(0)} ms [${sample}${plan.reports.length > 6 ? ' ...' : ''}]`,
    );
}

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    const seedAt = args.indexOf('--seed');
    const seed = seedAt >= 0 ? Number.parseInt(args[seedAt + 1] ?? '', 10) : Date.now() % 1_000_000;
    const path = args.find((a, i) => !a.startsWith('--') && (seedAt < 0 || i !== seedAt + 1)) ?? process.env.BLE_SERIAL_PORT;
    const random = seededRandom(seed);
    const cal = DEFAULT_BLE_CALIBRATION;

    const link = await openBleSerialLink(path, { log: (m) => console.log(m) });
    try {
        const pong = await link.ping();
        if (!pong.ready) throw new Error('phone not ready (not connected or mouse not subscribed): check npm run ble:ping');
        console.log(`serial ok on ${path}, report interval ${link.reportIntervalMs.toFixed(1)} ms, seed ${seed}`);
        console.log('The phone must be on the Home screen: the pointer homes into the top-left corner first.');
        for (let s = 5; s > 0; s -= 1) {
            console.log(`starting in ${s} s (Ctrl+C to stop)`);
            await delay(1000);
        }

        const home = planSpringBoardHoming(cal, { random, reportIntervalMs: link.reportIntervalMs });
        let pos = await executePointerPlan(link, home, { onSpringBoard: true });
        console.log(`homed: pointer should rest at ${fmt(pos)} (top-left corner)`);
        await delay(1200);

        const targets = [...TARGETS];
        for (const [i, target] of targets.entries()) {
            const plan = planPointerMove(pos, target, cal, { random, reportIntervalMs: link.reportIntervalMs });
            describe(`move ${i + 1}`, plan);
            pos = await executePointerPlan(link, plan);
            await delay(1500);
        }
        for (const [i, offset] of SHORT_MOVES.entries()) {
            const plan = planPointerMove(pos, { x: pos.x + offset.x, y: pos.y + offset.y }, cal, {
                random,
                reportIntervalMs: link.reportIntervalMs,
            });
            describe(`short ${i + 1} (${offset.x}, ${offset.y})`, plan);
            pos = await executePointerPlan(link, plan);
            await delay(1500);
        }
        const health = await link.checkHealth();
        console.log(
            `done. predicted pointer ${fmt(pos)}; link dropped=${health.dropped} congested=${health.congested} ` +
                `faults=${link.faults.length} corrupt=${link.corrupt}`,
        );
    } finally {
        await link.close({ release: false }); // moves only: never send a button report
    }
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
});
