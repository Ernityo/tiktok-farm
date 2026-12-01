// Manual hardware check for the visual cursor tracker (step 2.4): makes a few planned pointer moves on the Home
// screen and, after each, grabs a CoreDevice frame (the only capture that draws the pointer), locates the
// pointer and prints predicted vs detected position and the correction a press would need. Saves annotated
// crops (red cross = predicted, green circle = detected) for inspection. Moves only: no press, no release.
//
//   npm run ble:cursor-check -- --udid <UDID> [--port /dev/cu.usbserial-0001] [--out <dir>] [--home]
//                                [--correct] [--seed N] [--border 255,59,48]
//                                [--radius <outer radius pt>] [--border-width <pt>]
//   (env: IOS_UDID, BLE_SERIAL_PORT)
//
// Before running: unlock the phone and leave it on the Home screen. Mount the Developer Disk Image if the phone
// rebooted (pymobiledevice3 mounter auto-mount --udid <UDID>). Without --home the start position comes from a
// full-frame search of the first frame. --home slams the pointer into the top-left corner ONCE at the start
// (SpringBoard only). --correct makes the small corrective move after each frame and checks again.

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import sharp from 'sharp';

import { seededRandom } from '../../bench/feed-order.js';
import { HelperEyes } from '../eyes/helper-eyes.js';
import type { Point } from '../humanize.js';
import { CursorTracker, type CursorObservation, type PointerBorder } from './cursor-tracker.js';
import { DEFAULT_BLE_CALIBRATION, executePointerPlan, planPointerMove, planSpringBoardHoming } from './pointer-planner.js';
import { openBleSerialLink } from './serial-link.js';

/** Home-screen targets on an iPhone 11 Pro Max (414 x 896 pt), spread over light and dark areas. */
const TARGETS: Point[] = [
    { x: 207, y: 448 },
    { x: 110, y: 300 },
    { x: 320, y: 520 },
    { x: 150, y: 700 },
    { x: 280, y: 180 },
];
/** Wait after a move so the pointer is at rest (and iOS has redrawn it) before the grab. */
const SETTLE_MS = 400;

const fmt = (p: Point | null | undefined) => (p ? `(${p.x.toFixed(1)}, ${p.y.toFixed(1)})` : '—');

function arg(args: string[], name: string): string | undefined {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
}

async function saveCrop(dir: string, name: string, frame: Buffer, obs: CursorObservation, target: Point | null): Promise<string> {
    const meta = await sharp(frame).metadata();
    const scale = (meta.width ?? 1242) / 414;
    const anchor = obs.detection ?? obs.predicted ?? target ?? { x: 207, y: 448 };
    const size = Math.round(90 * scale); // 90 pt square
    const left = Math.max(0, Math.min((meta.width ?? 0) - size, Math.round(anchor.x * scale - size / 2)));
    const top = Math.max(0, Math.min((meta.height ?? 0) - size, Math.round(anchor.y * scale - size / 2)));
    const local = (p: Point) => ({ x: p.x * scale - left, y: p.y * scale - top });
    const parts: string[] = [];
    if (target) {
        const t = local(target);
        parts.push(`<circle cx="${t.x}" cy="${t.y}" r="4" fill="none" stroke="#2f7cff" stroke-width="2"/>`);
    }
    if (obs.predicted) {
        const p = local(obs.predicted);
        parts.push(`<path d="M${p.x - 12} ${p.y}H${p.x + 12}M${p.x} ${p.y - 12}V${p.y + 12}" stroke="#ff2d2d" stroke-width="2"/>`);
    }
    if (obs.detection) {
        const d = local(obs.detection);
        parts.push(`<circle cx="${d.x}" cy="${d.y}" r="${obs.detection.radiusPt * scale}" fill="none" stroke="#18c964" stroke-width="2"/>`);
        parts.push(`<circle cx="${d.x}" cy="${d.y}" r="2" fill="#18c964"/>`);
    }
    const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">${parts.join('')}</svg>`);
    const file = path.join(dir, `${name}.png`);
    await sharp(frame).extract({ left, top, width: size, height: size }).composite([{ input: svg }]).png().toFile(file);
    return file;
}

function report(label: string, obs: CursorObservation, target: Point | null): void {
    const d = obs.detection;
    const found = d ? `${fmt(d)} conf ${d.confidence.toFixed(2)} r ${d.radiusPt.toFixed(1)} pt step ${(d.relStep * 100).toFixed(1)} % [${d.source}]` : 'NOT FOUND';
    const err = obs.errorPt === null ? '' : ` drift ${obs.errorPt.toFixed(1)} pt`;
    let line = `${label}: predicted ${fmt(obs.predicted)} detected ${found}${err}`;
    if (target && obs.position) {
        const dx = target.x - obs.position.x;
        const dy = target.y - obs.position.y;
        line += ` | correction to target ${fmt(target)}: (${dx.toFixed(1)}, ${dy.toFixed(1)}) = ${Math.hypot(dx, dy).toFixed(1)} pt`;
    }
    console.log(line);
}

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    const udid = arg(args, '--udid') ?? process.env.IOS_UDID;
    const port = arg(args, '--port') ?? process.env.BLE_SERIAL_PORT;
    const out = path.resolve(arg(args, '--out') ?? `cursor-check-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    const seedArg = arg(args, '--seed');
    const seed = seedArg ? Number.parseInt(seedArg, 10) : Date.now() % 1_000_000;
    const home = args.includes('--home');
    const correct = args.includes('--correct');
    const borderArg = arg(args, '--border');
    const radiusArg = arg(args, '--radius');
    const borderWidthArg = arg(args, '--border-width');
    const radiusPt = radiusArg ? Number.parseFloat(radiusArg) : undefined;
    if (!udid) throw new Error('no device: pass --udid <UDID> or set IOS_UDID');
    let border: PointerBorder | undefined;
    if (borderArg) {
        const rgb = borderArg.split(',').map((v) => Number.parseInt(v, 10));
        if (rgb.length !== 3 || rgb.some((v) => !Number.isFinite(v))) throw new Error('--border wants r,g,b (e.g. 255,59,48)');
        border = { color: [rgb[0]!, rgb[1]!, rgb[2]!], ...(borderWidthArg ? { widthPt: Number.parseFloat(borderWidthArg) } : {}) };
    }
    await mkdir(out, { recursive: true });
    const random = seededRandom(seed);
    const cal = DEFAULT_BLE_CALIBRATION;

    console.log(`starting CoreDevice capture on ${udid} ...`);
    const capture = new HelperEyes({ udid, service: 'coredevice' });
    // The first frame starts the helper and opens the capture service (it fails here when the Developer Disk Image is not mounted).
    const setupStarted = performance.now();
    await capture.frame();
    const setupMs = Math.round(performance.now() - setupStarted);
    const link = await openBleSerialLink(port, { log: (m) => console.log(m) });
    const tracker = new CursorTracker({ link, border, ...(radiusPt ? { radiusPt } : {}) });
    try {
        const pong = await link.ping();
        if (!pong.ready) throw new Error('phone not ready (not connected or mouse not subscribed): check npm run ble:ping');
        console.log(`serial ok on ${port}, first frame ${setupMs} ms, seed ${seed}, crops -> ${out}`);
        console.log('The phone must be on the Home screen. Moves only, no taps.');
        for (let s = 5; s > 0; s -= 1) {
            console.log(`starting in ${s} s (Ctrl+C to stop)`);
            await delay(1000);
        }

        if (home) {
            const plan = planSpringBoardHoming(cal, { random, reportIntervalMs: link.reportIntervalMs });
            tracker.predict(await executePointerPlan(link, plan, { onSpringBoard: true }));
            console.log(`homed once: pointer should rest at ${fmt(tracker.position)}`);
            await delay(SETTLE_MS);
        }

        // iOS hides an idle pointer (even with auto-hide off, e.g. after the link reconnects), so wake it with a
        // tiny out-and-back nudge (net ~+2 pt diagonal, both reports in the reliable >= 8 unit range) before the first frame.
        if (!home) {
            await link.move(10, 10);
            await delay(link.reportIntervalMs);
            await link.move(-8, -8);
            await delay(SETTLE_MS);
        }

        // Start: locate the pointer (full frame when not homed). A confident hit clears link.positionLost.
        let frame = await capture.frame();
        let obs = await tracker.observe(frame);
        report('start', obs, null);
        await saveCrop(out, '00-start', frame, obs, null);
        if (link.positionLost) {
            throw new Error('pointer not found on the first frame: move it over a light part of the screen, or run with --home');
        }

        for (const [i, target] of TARGETS.entries()) {
            const from = tracker.position!;
            const plan = planPointerMove(from, target, cal, { random, reportIntervalMs: link.reportIntervalMs });
            tracker.predict(await executePointerPlan(link, plan));
            await delay(SETTLE_MS);
            frame = await capture.frame();
            obs = await tracker.observe(frame);
            const label = `move ${i + 1}`;
            report(label, obs, target);
            await saveCrop(out, `${String(i + 1).padStart(2, '0')}-move`, frame, obs, target);
            if (correct) {
                const c = tracker.correctionTo(target, { calibration: cal, moveOptions: { random, reportIntervalMs: link.reportIntervalMs } });
                if (c.needed && c.plan) {
                    tracker.predict(await executePointerPlan(link, c.plan));
                    await delay(SETTLE_MS);
                    frame = await capture.frame();
                    obs = await tracker.observe(frame);
                    report(`${label} corrected`, obs, target);
                    await saveCrop(out, `${String(i + 1).padStart(2, '0')}-corrected`, frame, obs, target);
                } else {
                    console.log(`${label}: within ${c.errorPt.toFixed(1)} pt, no correction needed`);
                }
            }
        }
        const s = tracker.stats;
        console.log(`done: ${s.found}/${s.frames} frames with the pointer, ${s.resyncs} re-syncs, max drift ${s.maxErrorPt.toFixed(1)} pt. Crops in ${out}`);
        await writeFile(path.join(out, 'stats.json'), `${JSON.stringify({ seed, ...s }, null, 2)}\n`);
    } finally {
        await capture.close();
        await link.close({ release: false }); // moves only: never send a button report
    }
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
});
