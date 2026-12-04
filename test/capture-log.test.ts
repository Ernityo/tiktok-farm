import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import sharp from 'sharp';

import {
    CAPTURE_INDEX, EARLY_CAPTURES, captureCaller, captureLogFor, startCaptureLog, stopCaptureLog, withCaptureLog, type CaptureEntry,
} from '../src/devices/eyes/capture-log.js';
import type { Eyes } from '../src/devices/phone.js';
import { loadRun } from '../src/agent/report.js';

const tempDir = () => mkdtemp(path.join(os.tmpdir(), 'pf-capture-log-'));
const image = (shade: number) => sharp({ create: { width: 20, height: 40, channels: 3, background: { r: shade, g: shade, b: shade } } });
const jpeg = (shade: number) => image(shade).jpeg().toBuffer();
const png = (shade: number) => image(shade).png().toBuffer();

function eyesReturning(frames: Buffer[], lossless?: Buffer): Eyes {
    let index = 0;
    return {
        frame: async () => frames[Math.min(index++, frames.length - 1)]!,
        lossless: async () => lossless ?? frames[0]!,
        close: async () => undefined,
    };
}

async function entries(directory: string): Promise<CaptureEntry[]> {
    const raw = await readFile(path.join(directory, CAPTURE_INDEX), 'utf8');
    return raw.trim().split('\n').map((line) => JSON.parse(line) as CaptureEntry);
}

test('every capture lands in the run folder with when, after which video and the code that asked', async () => {
    const directory = await tempDir();
    const frames = [await jpeg(10), await jpeg(200)];
    const eyes = withCaptureLog(eyesReturning(frames), 'cap-udid-1', true);
    const log = startCaptureLog('cap-udid-1', directory);
    log.setVideo(0);
    async function readAccountName() { return eyes.frame(); }
    assert.deepEqual(await readAccountName(), frames[0], 'the caller gets the image unchanged');
    log.setVideo(3);
    await eyes.frame();
    await stopCaptureLog('cap-udid-1');

    const lines = await entries(directory);
    assert.equal(lines.length, 2);
    assert.equal(lines[0]!.n, 1);
    assert.equal(lines[0]!.afterVideo, 0);
    assert.equal(lines[1]!.afterVideo, 3);
    assert.equal(lines[0]!.kind, 'frame');
    assert.equal(lines[0]!.format, 'jpeg');
    assert.match(lines[0]!.where[0]!, /capture-log\.test\.ts:\d+ readAccountName/);
    const files = (await readdir(directory)).filter((file) => file.startsWith('cap-')).sort();
    assert.deepEqual(files, ['cap-000001.jpg', 'cap-000002.jpg']);
    assert.deepEqual(await readFile(path.join(directory, 'cap-000001.jpg')), frames[0], 'a stream frame is kept as captured');
    assert.equal(captureLogFor('cap-udid-1'), undefined);
});

test('a repeat of the previous image is not written again, and a PNG is kept as JPEG', async () => {
    const directory = await tempDir();
    const same = await jpeg(50);
    const lossless = await png(120);
    const eyes = withCaptureLog(eyesReturning([same, same], lossless), 'cap-udid-2', true);
    startCaptureLog('cap-udid-2', directory);
    await eyes.frame();
    await eyes.frame();
    await eyes.lossless();
    await stopCaptureLog('cap-udid-2');

    const lines = await entries(directory);
    assert.equal(lines[1]!.sameAs, 1);
    assert.equal(lines[1]!.file, 'cap-000001.jpg');
    assert.equal(lines[2]!.kind, 'lossless');
    assert.equal(lines[2]!.format, 'png');
    const stored = await readFile(path.join(directory, lines[2]!.file));
    assert.equal((await sharp(stored).metadata()).format, 'jpeg');
    assert.deepEqual((await readdir(directory)).filter((file) => file.startsWith('cap-')).sort(), ['cap-000001.jpg', 'cap-000003.jpg']);
});

test('captures before the log starts are held (the last few) and written first, marked beforeStart', async () => {
    const directory = await tempDir();
    const frames = await Promise.all(Array.from({ length: EARLY_CAPTURES + 5 }, (_, index) => jpeg(index * 4)));
    const eyes = withCaptureLog(eyesReturning(frames), 'cap-udid-3', true);
    for (let index = 0; index < frames.length; index += 1) await eyes.frame();
    startCaptureLog('cap-udid-3', directory);
    await eyes.frame();
    await stopCaptureLog('cap-udid-3');

    const lines = await entries(directory);
    assert.equal(lines.length, EARLY_CAPTURES + 1);
    assert.ok(lines.slice(0, EARLY_CAPTURES).every((line) => line.beforeStart));
    assert.equal(lines.at(-1)!.beforeStart, undefined);
    assert.deepEqual(await readFile(path.join(directory, lines[0]!.file)), frames[5], 'the oldest held ones were dropped');
});

test('after stop nothing more is written, and off returns the eyes as they are', async () => {
    const directory = await tempDir();
    const inner = eyesReturning([await jpeg(1)]);
    assert.equal(withCaptureLog(inner, 'cap-udid-4', false), inner);
    const eyes = withCaptureLog(inner, 'cap-udid-4', true);
    startCaptureLog('cap-udid-4', directory);
    await eyes.frame();
    await stopCaptureLog('cap-udid-4');
    await eyes.frame();
    assert.equal((await entries(directory)).length, 1);
});

test('a failed capture records nothing and still fails', async () => {
    const directory = await tempDir();
    const eyes = withCaptureLog({ ...eyesReturning([await jpeg(1)]), frame: async () => { throw new Error('no screen'); } }, 'cap-udid-5', true);
    startCaptureLog('cap-udid-5', directory);
    await assert.rejects(() => eyes.frame(), /no screen/);
    await stopCaptureLog('cap-udid-5');
    assert.deepEqual((await readdir(directory)), []);
});

test('captureCaller names the code past the eyes, with paths from src/', () => {
    const stack = [
        'Error',
        '    at Object.frame (/repo/src/devices/eyes/capture-log.ts:190:27)',
        '    at Object.frame (/repo/src/devices/eyes/with-last-frame.ts:30:38)',
        '    at Object.screenshot (/repo/src/agent/session.ts:734:40)',
        '    at verifyAccount (file:///repo/src/tiktok/account.ts:136:59)',
        '    at async AgentSession.checkAccount (/repo/src/agent/session.ts:1200:9)',
        '    at node:internal/process/task_queues:95:5',
    ].join('\n');
    assert.deepEqual(captureCaller(stack), [
        'agent/session.ts:734 screenshot',
        'tiktok/account.ts:136 verifyAccount',
        'agent/session.ts:1200 AgentSession.checkAccount',
    ]);
});

test('the run report loads the captures only when asked', async () => {
    const directory = await tempDir();
    const eyes = withCaptureLog(eyesReturning([await jpeg(9)]), 'cap-udid-6', true);
    startCaptureLog('cap-udid-6', directory);
    await eyes.frame();
    await stopCaptureLog('cap-udid-6');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(path.join(directory, 'session.json'), JSON.stringify({ app: 'tiktok' }));
    assert.equal((await loadRun(directory))?.captures, undefined);
    const run = await loadRun(directory, undefined, { captures: true });
    assert.equal(run?.captures?.length, 1);
    assert.equal(run?.captures?.[0]?.file, 'cap-000001.jpg');
});
