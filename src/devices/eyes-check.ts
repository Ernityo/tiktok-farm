// Measures how long a phone's screen captures take, whatever drives the phone
// (WDA, CoreDevice or BLE): the fast frame (captureScreen) and the lossless
// PNG (getLosslessScreenshot), each on its own.
//
//   npm run eyes:check -- --udid <udid> [--count 50] [--only frame|lossless] [--json <file>]
//
// Read-only: it only takes screenshots (and reads the lock state). No tap, no
// swipe, no unlock, no app is opened. Measure with the screen on and showing
// what a run shows: a sleeping screen is a black image and grabs faster. Per method: 2 warm-up grabs (the first one opens helpers and tunnels;
// reported apart), then `count` grabs back to back.
//
// A WDA phone needs wda:service running (this never starts it). Its MJPEG
// stream is set to full resolution for the measurement, as the agent session
// does (connectApp), and put back at the end.
//
// The baseline numbers are in docs/hands-eyes-brain-baseline.md.

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';

import sharp from 'sharp';

import { coordinatesForProfile } from './coordinates.js';
import { backendOfDevice, phoneControlForDevice } from './phone-control-factory.js';
import type { ControlBackend, PhoneControl } from './phone-control.js';
import { loadRegisteredDevices, type RegisteredDevice } from './registry.js';
import { verifyWdaTarget } from './verify-wda.js';
import { WdaRemoteControl } from './wda-remote.js';

/** What is measured. The same two calls as the plan's `Eyes` interface (docs/hands-eyes-brain-plan.md). */
export interface EyesUnderTest {
    frame(): Promise<Buffer>;
    lossless(): Promise<Buffer>;
}

export type EyesMethod = keyof EyesUnderTest;
export const EYES_METHODS: readonly EyesMethod[] = ['frame', 'lossless'];

export const DEFAULT_COUNT = 50;
export const WARMUP_GRABS = 2;

export interface ImageInfo {
    /** 'jpg', 'png', or what the decoder calls it. */
    format: string;
    width: number;
    height: number;
}

export interface MethodReport {
    method: EyesMethod;
    /** Time of each warm-up grab, in order (ms). Not part of the statistics. */
    warmupMs: number[];
    /** Time of each measured grab, in order (ms). */
    samplesMs: number[];
    medianMs: number;
    p90Ms: number;
    worstMs: number;
    /** Format and pixel size of the first measured image. */
    image: ImageInfo;
    /** True when every measured image has the format and size of the first one. */
    sameImageEveryGrab: boolean;
    medianBytes: number;
    /** Smallest and largest measured image. Far apart: the screen changed during the run (it went to sleep, say). */
    minBytes: number;
    maxBytes: number;
}

export interface MeasureOptions {
    count?: number;
    warmup?: number;
    /** A clock in ms (tests). */
    now?: () => number;
    /** Reads an image's format and size (tests). */
    describe?: (image: Buffer) => Promise<ImageInfo>;
}

/** The value at `fraction` (0..1) of the sorted list, nearest rank: p90 of 50 values is the 45th. */
export function percentile(values: readonly number[], fraction: number): number {
    if (!values.length) throw new Error('percentile of no values');
    const sorted = [...values].sort((a, b) => a - b);
    const rank = Math.min(sorted.length, Math.max(1, Math.ceil(fraction * sorted.length)));
    return sorted[rank - 1]!;
}

/** Middle value; the mean of the two middle ones for an even count. */
export function medianOf(values: readonly number[]): number {
    if (!values.length) throw new Error('median of no values');
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

export async function describeImage(image: Buffer): Promise<ImageInfo> {
    const meta = await sharp(image).metadata();
    return { format: meta.format === 'jpeg' ? 'jpg' : String(meta.format), width: meta.width ?? 0, height: meta.height ?? 0 };
}

/** Warm-up grabs, then `count` grabs back to back, for one method. Only the grab itself is timed. */
export async function measureMethod(eyes: EyesUnderTest, method: EyesMethod, options: MeasureOptions = {}): Promise<MethodReport> {
    const count = options.count ?? DEFAULT_COUNT;
    const warmup = options.warmup ?? WARMUP_GRABS;
    if (!Number.isInteger(count) || count < 1) throw new Error('count must be a whole number, 1 or more');
    const now = options.now ?? (() => performance.now());
    const describe = options.describe ?? describeImage;
    const grab = async (): Promise<[Buffer, number]> => {
        const start = now();
        const image = await eyes[method]();
        return [image, round1(now() - start)];
    };

    const warmupMs: number[] = [];
    for (let index = 0; index < warmup; index += 1) warmupMs.push((await grab())[1]);

    const samplesMs: number[] = [];
    const images: Buffer[] = [];
    for (let index = 0; index < count; index += 1) {
        const [image, ms] = await grab();
        images.push(image);
        samplesMs.push(ms);
    }

    // Decoded after the timed loop, so it does not slow the grabs down.
    const infos = await Promise.all(images.map((image) => describe(image)));
    const first = infos[0]!;
    return {
        method,
        warmupMs,
        samplesMs,
        medianMs: round1(medianOf(samplesMs)),
        p90Ms: percentile(samplesMs, 0.9),
        worstMs: Math.max(...samplesMs),
        image: first,
        sameImageEveryGrab: infos.every((info) => info.format === first.format && info.width === first.width && info.height === first.height),
        medianBytes: Math.round(medianOf(images.map((image) => image.length))),
        minBytes: Math.min(...images.map((image) => image.length)),
        maxBytes: Math.max(...images.map((image) => image.length)),
    };
}

/** The methods one after the other (both by default: frame first, then lossless). */
export async function measureEyes(eyes: EyesUnderTest, options: MeasureOptions & { methods?: readonly EyesMethod[] } = {}): Promise<MethodReport[]> {
    const reports: MethodReport[] = [];
    for (const method of options.methods ?? EYES_METHODS) reports.push(await measureMethod(eyes, method, options));
    return reports;
}

function round1(value: number): number {
    return Math.round(value * 10) / 10;
}

/** The result as a Markdown table (the same one docs/hands-eyes-brain-baseline.md holds). */
export function formatReports(reports: readonly MethodReport[]): string {
    const lines = [
        '| Method | Grabs | Median (ms) | p90 (ms) | Worst (ms) | Format | Pixels | Median size (KB) | Size range (KB) | Warm-up grabs (ms) |',
        '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ];
    for (const report of reports) {
        lines.push(`| ${[
            report.method,
            report.samplesMs.length,
            Math.round(report.medianMs),
            Math.round(report.p90Ms),
            Math.round(report.worstMs),
            report.image.format + (report.sameImageEveryGrab ? '' : ' (changed between grabs)'),
            `${report.image.width}x${report.image.height}`,
            Math.round(report.medianBytes / 1024),
            `${Math.round(report.minBytes / 1024)}-${Math.round(report.maxBytes / 1024)}`,
            report.warmupMs.map((ms) => Math.round(ms)).join(', ') || 'none',
        ].join(' | ')} |`);
    }
    return lines.join('\n');
}

/** The two calls of a PhoneControl that later steps replace with `Eyes`. */
export function eyesOfControl(control: Pick<PhoneControl, 'captureScreen' | 'getLosslessScreenshot'>, udid: string): EyesUnderTest {
    return {
        frame: () => control.captureScreen(udid),
        lossless: () => control.getLosslessScreenshot(udid),
    };
}

/** WDA's MJPEG settings the measurement changes (the ones connectApp changes). */
const MJPEG_SETTING_KEYS = ['mjpegScalingFactor', 'mjpegServerScreenshotQuality', 'mjpegServerFramerate'] as const;

interface OpenedControl {
    control: PhoneControl;
    backend: ControlBackend;
    /** Undoes what opening changed on the phone side (WDA's MJPEG settings). */
    restore: () => Promise<void>;
}

/** The phone's control as the agent session builds it (connectApp in src/agent/session.ts), without unlocking or opening an app. */
async function openControl(device: RegisteredDevice): Promise<OpenedControl> {
    const backend = backendOfDevice(device);
    if (backend !== 'wda') {
        return { control: phoneControlForDevice(device, device.udid), backend, restore: async () => undefined };
    }
    const wdaUrl = process.env.WDA_URL ?? `http://127.0.0.1:${device.wdaLocalPort ?? Number(process.env.WDA_LOCAL_PORT ?? 8100)}`;
    // Before anything reaches the phone: the WDA on this port must be this phone's.
    await verifyWdaTarget(device.udid, wdaUrl);
    const control = phoneControlForDevice(device, device.udid, {
        wda: {
            wdaUrl,
            mjpegUrl: process.env.MJPEG_URL ?? `http://127.0.0.1:${device.mjpegLocalPort ?? Number(process.env.MJPEG_LOCAL_PORT ?? 9100)}`,
            passcodeKeypadLayout: coordinatesForProfile(device.coordinateProfile).passcodeKeypad,
            captureSource: device.captureSource,
        },
    });
    let restore = async (): Promise<void> => undefined;
    if (control instanceof WdaRemoteControl && control.captureSource !== 'dvt') {
        try {
            // Full-resolution stream frames, as in a session; otherwise captureScreen falls back to lossless.
            const before = await control.getSettings(device.udid);
            const kept = Object.fromEntries(MJPEG_SETTING_KEYS.filter((key) => before[key] !== undefined).map((key) => [key, before[key]]));
            await control.updateSettings(device.udid, {
                mjpegScalingFactor: 100,
                mjpegServerScreenshotQuality: Number(process.env.AGENT_FRAME_QUALITY ?? 80),
                mjpegServerFramerate: 30,
            });
            if (Object.keys(kept).length) restore = () => control.updateSettings(device.udid, kept).catch(() => undefined);
        } catch (error) {
            control.close();
            throw error;
        }
    }
    return { control, backend, restore };
}

/** 'yes', 'no', or 'unknown' when the backend cannot tell (it is only read, never changed). */
async function lockState(control: PhoneControl, udid: string): Promise<'yes' | 'no' | 'unknown'> {
    try {
        return await control.isLocked(udid) ? 'yes' : 'no';
    } catch {
        return 'unknown';
    }
}

async function main(): Promise<void> {
    const { values } = parseArgs({
        options: {
            udid: { type: 'string' },
            count: { type: 'string', default: String(DEFAULT_COUNT) },
            json: { type: 'string' },
            only: { type: 'string' },
        },
    });
    if (values.only !== undefined && !EYES_METHODS.includes(values.only as EyesMethod)) throw new Error('--only must be frame or lossless');
    const methods = values.only ? [values.only as EyesMethod] : EYES_METHODS;
    if (!values.udid) throw new Error('Pass --udid <udid>');
    const count = Number(values.count);
    const device = (await loadRegisteredDevices()).find((entry) => entry.udid === values.udid);
    if (!device) throw new Error(`Device ${values.udid} is not registered in devices.json`);

    const { control, backend, restore } = await openControl(device);
    try {
        console.log(`[eyes:check] ${device.name} (${device.udid}), backend ${backend}: ${WARMUP_GRABS} warm-up + ${count} grabs per method`);
        // A sleeping screen is a black image: quick to grab and tiny, so not a fair number.
        const lockedAtStart = await lockState(control, device.udid);
        console.log(`[eyes:check] phone locked at start: ${lockedAtStart}`);
        const reports: MethodReport[] = [];
        for (const method of methods) {
            console.log(`[eyes:check] measuring ${method}...`);
            reports.push(await measureMethod(eyesOfControl(control, device.udid), method, { count }));
        }
        const lockedAtEnd = await lockState(control, device.udid);
        console.log(`[eyes:check] phone locked at end: ${lockedAtEnd}`);
        console.log(`\n${formatReports(reports)}\n`);
        if (values.json) {
            const file = path.resolve(values.json);
            await mkdir(path.dirname(file), { recursive: true });
            await writeFile(file, `${JSON.stringify({ measuredAt: new Date().toISOString(), udid: device.udid, name: device.name, backend, count, warmup: WARMUP_GRABS, lockedAtStart, lockedAtEnd, reports }, null, 2)}\n`);
            console.log(`[eyes:check] wrote ${file}`);
        }
    } finally {
        await restore();
        control.close();
    }
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
    main().then(() => process.exit(0), (error: unknown) => {
        console.error(`[eyes:check] ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
    });
}
