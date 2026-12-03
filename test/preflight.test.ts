import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import sharp from 'sharp';

import {
    benchChecks, cacheProblem, deviceFingerprint, waitForWda, wdaProblemIsTransient, wdaSigningCheck, deviceSizeChecks, ensurePreflight, frameChecks, measureFrame, PreflightFailedError,
    PREFLIGHT_THRESHOLDS, readPreflightCache, recordSessionEnd, runPreflight, screenSizeCheck,
    type FrameSample, type PreflightDeps,
} from '../src/agent/preflight.js';
import type { E2eResult } from '../src/bench/e2e.js';
import type { Check } from '../src/bench/scorecard.js';
import type { RegisteredDevice } from '../src/devices/registry.js';
import { fakePhone } from './fake-phone.js';

const XR: RegisteredDevice = { name: 'iPhone', udid: 'xr-udid', coordinateProfile: 'iphonexr', pluginData: {} };
const XR_SCREEN = { screenSize: { width: 414, height: 896 }, scale: 2 };
const status = (checks: ReadonlyArray<{ id: string; status: string }>, id: string) => checks.find((check) => check.id === id)?.status;

// ---------------------------------------------------------------------------
// Device size

test('the device size must be set in devices.json', () => {
    const { coordinateProfile: _profile, ...noProfile } = XR;
    const checks = deviceSizeChecks(noProfile, 'iPhone11,8');
    assert.equal(status(checks, 'size-set'), 'fail');
    assert.match(checks[0]!.detail, /no coordinateProfile/);
});

test('the profile must fit the phone model', () => {
    assert.equal(status(deviceSizeChecks(XR, 'iPhone11,8'), 'size-model'), 'pass');
    assert.equal(status(deviceSizeChecks(XR, 'iPhone14,6'), 'size-model'), 'fail'); // an SE3 called an XR
    assert.equal(status(deviceSizeChecks(XR, 'iPhone12,5'), 'size-model'), 'warn'); // 11 Pro Max: no profile lists it
    assert.equal(status(deviceSizeChecks(XR, undefined), 'size-model'), 'fail');
    assert.equal(status(deviceSizeChecks({ ...XR, coordinateProfile: 'nope' as 'iphonexr' }, 'iPhone11,8'), 'size-set'), 'fail');
});

test('the real screen must match the profile', () => {
    assert.equal(screenSizeCheck(XR, XR_SCREEN).status, 'pass');
    assert.equal(screenSizeCheck(XR, { screenSize: { width: 414, height: 896 }, scale: 3 }).status, 'pass'); // 11 Pro Max
    assert.equal(screenSizeCheck(XR, { screenSize: { width: 375, height: 667 }, scale: 2 }).status, 'fail');
});

// ---------------------------------------------------------------------------
// Frames

const sample = (overrides: Partial<FrameSample> = {}): FrameSample => ({ ms: 200, width: 828, height: 1792, mean: 120, spread: 60, ...overrides });

test('frames: time, size and black screen', () => {
    const ok = frameChecks([sample(), sample()], XR_SCREEN);
    assert.deepEqual(ok.map((check) => check.status), ['pass', 'pass', 'pass']);
    assert.equal(status(frameChecks([sample(), sample({ ms: PREFLIGHT_THRESHOLDS.maxFrameMs + 1 })], XR_SCREEN), 'frame-time'), 'fail');
    assert.equal(status(frameChecks([sample({ width: 750, height: 1334 })], XR_SCREEN), 'frame-size'), 'fail');
    assert.equal(status(frameChecks([sample({ width: 207, height: 448 })], XR_SCREEN), 'frame-size'), 'fail'); // right shape, too small
    assert.equal(status(frameChecks([sample({ mean: 0.5, spread: 0.2 })], XR_SCREEN), 'frame-black'), 'fail');
    assert.equal(status(frameChecks([], XR_SCREEN), 'frames'), 'fail');
});

test('measureFrame reads 16-bit PNGs (DVT, CoreDevice) on the 0-255 scale', async () => {
    const black16 = await sharp({ create: { width: 828, height: 1792, channels: 3, background: { r: 0, g: 0, b: 0 } } })
        .toColourspace('rgb16').png().toBuffer();
    const grey16 = await sharp({ create: { width: 828, height: 1792, channels: 3, background: { r: 128, g: 128, b: 128 } } })
        .toColourspace('rgb16').png().toBuffer();
    const black = await measureFrame(async () => black16);
    const grey = await measureFrame(async () => grey16);
    assert.ok(black.mean < PREFLIGHT_THRESHOLDS.blackMean, `black mean ${black.mean}`);
    assert.ok(grey.mean > 100 && grey.mean < 160, `grey mean ${grey.mean}`);
    assert.equal(status(frameChecks([black], XR_SCREEN), 'frame-black'), 'fail');
});

// ---------------------------------------------------------------------------
// Farm Bench

function check(id: string, section: Check['section'], checkStatus: Check['status']): Check {
    return { id, section, label: id, value: 'v', expected: 'e', status: checkStatus };
}

function benchResult(options: { checks?: Check[]; failures?: string[]; missing?: boolean; regressions?: string[] } = {}) {
    return {
        runDir: '/tmp/.bench-runs/preflight/run-1',
        failures: options.failures ?? [],
        scorecard: { checks: options.checks ?? [check('tap-hit', 'actions', 'pass')] },
        comparison: {
            missing: options.missing ?? false, rows: [],
            regressions: (options.regressions ?? []).map((id) => ({ kind: 'metric' as const, id, detail: `${id}: 1 → 0.5` })),
        },
    } as unknown as E2eResult;
}

test('bench: realism fails only warn, everything else blocks', () => {
    const realism = benchChecks(benchResult({ checks: [check('radius-range', 'realism', 'fail'), check('tap-hit', 'actions', 'pass')] }), 'ble');
    assert.equal(realism.some((entry) => entry.status === 'fail'), false);
    assert.equal(status(realism, 'bench-radius-range'), 'warn');
    assert.equal(status(realism, 'bench'), 'pass');

    assert.equal(status(benchChecks(benchResult({ checks: [check('swipe-page', 'actions', 'fail')] }), 'wda'), 'bench-swipe-page'), 'fail');
    assert.equal(status(benchChecks(benchResult({ failures: ['Farm session error: boom'] }), 'wda'), 'bench-session'), 'fail');
    assert.equal(status(benchChecks(benchResult({ regressions: ['captureP90Ms'] }), 'wda'), 'bench-regression-captureP90Ms'), 'fail');
    const missing = benchChecks(benchResult({ missing: true }), 'coredevice');
    assert.equal(status(missing, 'bench-baseline'), 'fail');
    assert.match(missing.find((entry) => entry.id === 'bench-baseline')!.detail, /--backend coredevice --update-baseline/);
});

// ---------------------------------------------------------------------------
// Cache

test('cache: good until 30 min after the later of the pass and the last session end', () => {
    const fingerprint = 'abc';
    const passedAt = '2026-12-02T10:00:00.000Z';
    const at = (iso: string) => Date.parse(iso);
    assert.equal(cacheProblem(undefined, fingerprint, at(passedAt)), 'no earlier pass');
    const cache = { udid: 'u', fingerprint, passedAt };
    assert.equal(cacheProblem(cache, fingerprint, at('2026-12-02T10:29:00.000Z')), undefined);
    assert.match(cacheProblem(cache, fingerprint, at('2026-12-02T10:31:00.000Z'))!, /> 30 min/);
    // A 60-minute session that ended at 11:05: good until 11:35.
    const afterSession = { ...cache, lastSessionEndAt: '2026-12-02T11:05:00.000Z' };
    assert.equal(cacheProblem(afterSession, fingerprint, at('2026-12-02T11:34:00.000Z')), undefined);
    assert.ok(cacheProblem(afterSession, fingerprint, at('2026-12-02T11:36:00.000Z')));
    assert.match(cacheProblem(cache, 'other', at(passedAt))!, /changed/);
});

test('fingerprint: setup and code count, accounts and niches do not', () => {
    const base = deviceFingerprint(XR, 'sha1');
    assert.equal(deviceFingerprint({ ...XR, pluginData: { 'com.git-agni.tiktok': { niche: 'x' } } }, 'sha1'), base);
    assert.notEqual(deviceFingerprint({ ...XR, hands: 'coredevice' }, 'sha1'), base);
    assert.notEqual(deviceFingerprint({ ...XR, coordinateProfile: 'iphonese3' }, 'sha1'), base);
    assert.notEqual(deviceFingerprint(XR, 'sha2'), base);
});

// ---------------------------------------------------------------------------
// runPreflight

async function frameImage(): Promise<Buffer> {
    return sharp({ create: { width: 828, height: 1792, channels: 3, background: { r: 40, g: 120, b: 200 } } })
        .composite([{ input: { create: { width: 200, height: 200, channels: 3, background: { r: 250, g: 250, b: 250 } } }, left: 100, top: 100 }])
        .jpeg().toBuffer();
}

async function harness(overrides: Partial<PreflightDeps> = {}) {
    const directory = await mkdtemp(path.join(tmpdir(), 'preflight-'));
    const image = await frameImage();
    let clock = Date.parse('2026-12-02T10:00:00.000Z');
    const calls: string[] = [];
    const lines: string[] = [];
    const deps: PreflightDeps = {
        productType: async () => { calls.push('devicectl'); return 'iPhone11,8'; },
        wdaNotReady: async () => { calls.push('wda'); return undefined; },
        wdaSigningProfile: async () => ({ expiresAt: '2026-12-09T12:00:00.000Z', devices: [XR.udid] }),
        restartCoreDevice: async () => { calls.push('restart-coredevice'); },
        sleep: async (ms) => { clock += ms; },
        openPhone: async (device) => { calls.push('open'); return fakePhone({ device, frame: () => image }); },
        unlock: async (phone) => { calls.push('unlock'); await phone.unlock(); },
        modelCheck: async () => { calls.push('model'); return 900; },
        runBench: async () => { calls.push('bench'); return benchResult(); },
        gitSha: async () => 'sha1',
        now: () => new Date(clock),
        log: (line) => lines.push(line),
        cacheDirectory: directory,
        ...overrides,
    };
    return {
        deps, calls, lines, directory,
        advance(minutes: number) { clock += minutes * 60_000; },
        cleanup: () => rm(directory, { recursive: true, force: true }),
    };
}

test('runPreflight: full the first time, quick inside the window, full again after an error', async () => {
    const h = await harness();
    try {
        const first = await runPreflight(XR, {}, h.deps);
        assert.equal(first.pass, true, JSON.stringify(first.checks));
        assert.equal(first.level, 'full');
        assert.deepEqual(h.calls, ['devicectl', 'model', 'wda', 'open', 'unlock', 'bench']);
        assert.ok(await readPreflightCache(XR.udid, h.directory));

        // IG right after: only the quick checks.
        h.calls.length = 0;
        h.advance(5);
        const second = await runPreflight(XR, {}, h.deps);
        assert.equal(second.level, 'quick');
        assert.equal(second.pass, true);
        assert.deepEqual(h.calls, ['devicectl', 'wda', 'open', 'unlock']);

        // A session ends cleanly 25 min later; 20 min after that, 45 min after the pass, it still counts.
        h.advance(25);
        await recordSessionEnd(XR.udid, 'ok', { now: h.deps.now(), directory: h.directory });
        h.advance(20);
        assert.equal((await runPreflight(XR, {}, h.deps)).level, 'quick');

        // A session ends with an error: the next one runs everything.
        await recordSessionEnd(XR.udid, 'error', { directory: h.directory });
        assert.equal(await readPreflightCache(XR.udid, h.directory), undefined);
        assert.equal((await runPreflight(XR, {}, h.deps)).level, 'full');

        // --force ignores a fresh pass.
        assert.equal((await runPreflight(XR, { force: true }, h.deps)).level, 'full');
    } finally {
        await h.cleanup();
    }
});

test('runPreflight: a failed check stops before the phone work and keeps no cache', async () => {
    const h = await harness({ modelCheck: async () => { throw new Error('OpenRouter 401: bad key'); } });
    try {
        const report = await runPreflight(XR, {}, h.deps);
        assert.equal(report.pass, false);
        assert.equal(status(report.checks, 'model'), 'fail');
        assert.equal(h.calls.includes('open'), false);
        assert.equal(h.calls.includes('bench'), false);
        assert.equal(await readPreflightCache(XR.udid, h.directory), undefined);
    } finally {
        await h.cleanup();
    }
});

test('runPreflight: a missing device size blocks even with a fresh pass', async () => {
    const h = await harness();
    try {
        assert.equal((await runPreflight(XR, {}, h.deps)).pass, true);
        const { coordinateProfile: _profile, ...noProfile } = XR;
        const report = await runPreflight(noProfile, {}, h.deps);
        assert.equal(report.pass, false);
        assert.equal(status(report.checks, 'size-set'), 'fail');
    } finally {
        await h.cleanup();
    }
});

test('runPreflight: a black screen and an RSD error are reported with their reason', async () => {
    const black = await sharp({ create: { width: 828, height: 1792, channels: 3, background: { r: 0, g: 0, b: 0 } } }).png().toBuffer();
    const h = await harness({ openPhone: async (device) => fakePhone({ device, frame: () => black }) });
    try {
        const report = await runPreflight(XR, {}, h.deps);
        assert.equal(status(report.checks, 'frame-black'), 'fail');
        assert.equal(h.calls.includes('bench'), false);
    } finally {
        await h.cleanup();
    }
    const rsd = await harness({ productType: async () => { throw new Error('Failed to allocate RSD device'); } });
    try {
        const report = await runPreflight(XR, {}, rsd.deps);
        assert.match(report.checks.find((entry) => entry.id === 'devicectl')!.detail, /still failing after restarting CoreDeviceService: replug/);
        assert.ok(rsd.calls.includes('restart-coredevice'));
    } finally {
        await rsd.cleanup();
    }
});

test('ensurePreflight throws PreflightFailedError with the reasons and writes the report', async () => {
    const h = await harness({ runBench: async () => benchResult({ checks: [check('tap-hit', 'actions', 'fail')] }) });
    try {
        await assert.rejects(ensurePreflight(XR, {}, h.deps), (error: unknown) => {
            assert.ok(error instanceof PreflightFailedError);
            assert.match(error.message, /before any app opened/);
            assert.match(error.message, /Farm Bench: tap-hit/);
            return true;
        });
        const written = JSON.parse(await readFile(path.join(h.directory, `last-${XR.udid}.json`), 'utf8')) as { pass: boolean };
        assert.equal(written.pass, false);
    } finally {
        await h.cleanup();
    }
});

test('AGENT_PREFLIGHT=off skips it', async () => {
    const h = await harness();
    const before = process.env.AGENT_PREFLIGHT;
    process.env.AGENT_PREFLIGHT = 'off';
    try {
        assert.equal(await ensurePreflight(XR, {}, h.deps), undefined);
        assert.deepEqual(h.calls, []);
    } finally {
        if (before === undefined) delete process.env.AGENT_PREFLIGHT;
        else process.env.AGENT_PREFLIGHT = before;
        await h.cleanup();
    }
});

// ---------------------------------------------------------------------------
// What goes wrong on its own

test('WDA signing profile: expired or not for this phone blocks, close to expiry warns', () => {
    const now = Date.parse('2026-12-02T12:00:00.000Z');
    const profile = (expiresAt: string, devices: string[] | undefined = [XR.udid]) => ({ expiresAt, ...(devices ? { devices } : {}) });
    assert.equal(wdaSigningCheck(profile('2026-12-09T12:00:00.000Z'), XR.udid, now).status, 'pass');
    assert.equal(wdaSigningCheck(profile('2026-12-03T12:00:00.000Z'), XR.udid, now).status, 'warn');
    const expired = wdaSigningCheck(profile('2026-12-01T12:00:00.000Z'), XR.udid, now);
    assert.equal(expired.status, 'fail');
    assert.match(expired.detail, /npm run wda:prepare/);
    assert.equal(wdaSigningCheck(profile('2026-12-02T12:30:00.000Z'), XR.udid, now).status, 'fail');
    assert.equal(wdaSigningCheck(profile('2026-12-09T12:00:00.000Z', ['other']), XR.udid, now).status, 'fail');
    assert.equal(wdaSigningCheck(profile('2026-12-09T12:00:00.000Z', undefined), XR.udid, now).status, 'pass');
    assert.equal(wdaSigningCheck(undefined, XR.udid, now).status, 'warn');
});

test('waitForWda waits out a starting WDA, gives up after 2 min with the fix, and fails at once on the rest', async () => {
    assert.equal(wdaProblemIsTransient('WDA for x is not ready (connecting): Waiting for WDA to become ready'), true);
    assert.equal(wdaProblemIsTransient('WDA for x is not ready (error): WDA remained unavailable for 120 seconds; retrying in 30s'), true);
    assert.equal(wdaProblemIsTransient('WDA for x is not ready (error): the runner failed to build'), false);
    assert.equal(wdaProblemIsTransient('Can\'t confirm which phone the WDA at http://127.0.0.1:8310 belongs to: the WDA service is not answering'), false);

    let clock = 0;
    const deps = { sleep: async (ms: number) => { clock += ms; }, now: () => clock, log: () => undefined };
    let asks = 0;
    const ready = await waitForWda(async () => (++asks < 4 ? 'WDA for x is not ready (connecting): …' : undefined), deps);
    assert.equal(ready.status, 'pass');
    assert.match(ready.detail, /after 15 s/);

    clock = 0;
    const stuck = await waitForWda(async () => 'WDA for x is not ready (connecting): …', deps);
    assert.equal(stuck.status, 'fail');
    assert.match(stuck.detail, /Password:.*wda:prepare/);
    assert.ok(clock >= PREFLIGHT_THRESHOLDS.wdaWaitMs);

    clock = 0;
    const down = await waitForWda(async () => 'the WDA service is not answering. Start it with npm run wda:service', deps);
    assert.equal(down.status, 'fail');
    assert.equal(clock, 0);
});

test('runPreflight: an RSD error restarts CoreDeviceService once and goes on', async () => {
    let tries = 0;
    const h = await harness({
        productType: async () => {
            tries += 1;
            if (tries === 1) throw new Error('Failed to allocate RSD device');
            return 'iPhone11,8';
        },
    });
    try {
        const report = await runPreflight(XR, {}, h.deps);
        assert.equal(report.pass, true, JSON.stringify(report.checks));
        assert.ok(h.calls.includes('restart-coredevice'));
        assert.equal(tries, 2);
    } finally {
        await h.cleanup();
    }
});

test('runPreflight: an expired WDA profile blocks before the phone is touched', async () => {
    const h = await harness({ wdaSigningProfile: async () => ({ expiresAt: '2026-11-30T00:00:00.000Z', devices: [XR.udid] }) });
    try {
        const report = await runPreflight(XR, {}, h.deps);
        assert.equal(report.pass, false);
        assert.equal(status(report.checks, 'wda-profile'), 'fail');
        assert.equal(h.calls.includes('open'), false);
    } finally {
        await h.cleanup();
    }
});

test('runPreflight: CoreDevice and BLE phones skip the WDA checks', async () => {
    const h = await harness({ openPhone: async (device) => fakePhone({ device, frame: () => frameImage() }) });
    try {
        const report = await runPreflight({ ...XR, hands: 'coredevice' }, {}, h.deps);
        assert.equal(report.pass, true, JSON.stringify(report.checks));
        assert.equal(h.calls.includes('wda'), false);
        assert.equal(report.checks.some((entry) => entry.id.startsWith('wda-')), false);
    } finally {
        await h.cleanup();
    }
});

test('runPreflight: an unlocked but asleep screen is woken with Home, then checked again', async () => {
    const black = await sharp({ create: { width: 828, height: 1792, channels: 3, background: { r: 0, g: 0, b: 0 } } }).png().toBuffer();
    const lit = await frameImage();
    const h = await harness({
        openPhone: async (device) => {
            let awake = false;
            const phone = fakePhone({ device, frame: () => (awake ? lit : black) });
            const button = phone.hands.button.bind(phone.hands);
            phone.hands.button = async (name) => { await button(name); if (name === 'home') awake = true; };
            return phone;
        },
    });
    try {
        const report = await runPreflight(XR, {}, h.deps);
        assert.equal(status(report.checks, 'frame-black'), 'pass', JSON.stringify(report.checks));
        assert.ok(h.lines.some((line) => /pressing Home to wake/.test(line)));
    } finally {
        await h.cleanup();
    }
});

test('runPreflight: an RSD error during the Farm Bench run restarts CoreDeviceService and runs it again', async () => {
    let runs = 0;
    const h = await harness({
        runBench: async () => {
            runs += 1;
            if (runs === 1) throw new Error('devicectl device copy to failed: Failed to allocate RSD device');
            return benchResult();
        },
    });
    try {
        const report = await runPreflight(XR, {}, h.deps);
        assert.equal(report.pass, true, JSON.stringify(report.checks));
        assert.equal(runs, 2);
        assert.ok(h.calls.includes('restart-coredevice'));
    } finally {
        await h.cleanup();
    }
});

test('runPreflight: a Farm Bench run cut off by a CoreDeviceService restart runs again, without another restart', async () => {
    let runs = 0;
    const h = await harness({
        runBench: async () => {
            runs += 1;
            if (runs === 1) throw new Error('devicectl device copy to failed: ERROR: An error occurred while communicating with a remote process. (com.apple.dt.CoreDeviceError error 3 (0x03))');
            return benchResult();
        },
    });
    try {
        const report = await runPreflight(XR, {}, h.deps);
        assert.equal(report.pass, true, JSON.stringify(report.checks));
        assert.equal(runs, 2);
        assert.equal(h.calls.includes('restart-coredevice'), false);
    } finally {
        await h.cleanup();
    }
});

test('runPreflight: a Farm Bench launch whose process id devicectl could not read (error 10004) runs again', async () => {
    let runs = 0;
    const h = await harness({
        runBench: async () => {
            runs += 1;
            if (runs === 1) throw new Error('xcrun devicectl device process launch failed: ERROR: The process identifier of the launched application could not be determined. It may have already terminated. (com.apple.dt.CoreDeviceError error 10004 (0x2714))');
            return benchResult();
        },
    });
    try {
        const report = await runPreflight(XR, {}, h.deps);
        assert.equal(report.pass, true, JSON.stringify(report.checks));
        assert.equal(runs, 2);
    } finally {
        await h.cleanup();
    }
});
