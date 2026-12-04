// The hands of a BLE phone (src/devices/ble/ble-hands.ts) on a fake serial link and a fake pointer tracker,
// reached through a Phone from openBlePhone: taps, swipes, the verify/press policy, link errors, typing, apps.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { seededRandom } from '../src/bench/feed-order.js';
import { curvature } from '../src/bench/finger-reference.js';
import { DevicectlAppSession } from '../src/devices/apps/devicectl-app-session.js';
import type { DevicectlCommand } from '../src/devices/apps/devicectl.js';
import {
    BleRemoteError, quantizeDragReport, screenInfoFromPixels, splitStrokes,
    type BleLink, type PointerTracker,
} from '../src/devices/ble/ble-hands.js';
import { planTouchGesture } from '../src/devices/gestures.js';
import { openBlePhone, type OpenPhoneOptions } from '../src/devices/open-phone.js';
import { AppState, type Eyes } from '../src/devices/phone.js';
import { performAction } from '../src/devices/skills/actions.js';
import type { CursorObservation, PressCorrection, VerifyOptions } from '../src/devices/ble/cursor-tracker.js';
import {
    DEFAULT_BLE_CALIBRATION, planPointerMove, reportDisplacement, resolveCalibration,
} from '../src/devices/ble/pointer-planner.js';
import { BleLinkDownError, BleLinkError, BlePressUncertainError } from '../src/devices/ble/serial-link.js';
import type { Point } from '../src/devices/humanize.js';
import type { RegisteredDevice } from '../src/devices/registry.js';

const UDID = 'ble-phone';
const SCREEN = { screenSize: { width: 414, height: 896 }, scale: 3 };
const DEVICE: RegisteredDevice = { name: '11 Pro Max', udid: UDID, hands: 'ble', bleSerialPort: '/dev/null', pluginData: {} };

/** One shared, ordered log: link reports ("m dx dy", "down", "up", "check"), frames ("grab"), sleeps ("z<ms>"). */
class FakeLink implements BleLink {
    reportIntervalMs = 17;
    positionLost = true;
    buttonState: 'up' | 'down' = 'up';
    healthy = true;
    /** Throw this from the next move (once). */
    nextMoveError: Error | undefined;
    downError: Error | undefined;
    downCalls = 0;
    constructor(readonly log: string[]) {}
    markPositionKnown(): void { this.positionLost = false; }
    async move(dx: number, dy: number): Promise<void> {
        const error = this.nextMoveError;
        if (error) {
            this.nextMoveError = undefined;
            this.positionLost = true;
            throw error;
        }
        this.log.push(`m ${dx} ${dy}`);
    }
    async buttonDown(): Promise<void> {
        this.downCalls += 1;
        if (this.downError) throw this.downError;
        this.log.push('down');
        this.buttonState = 'down';
    }
    async buttonUp(): Promise<void> {
        this.log.push('up');
        this.buttonState = 'up';
    }
    async preClickCheck(): Promise<boolean> {
        this.log.push('check');
        return this.healthy;
    }
    async runGesture<T>(fn: () => Promise<T>, tries = 4): Promise<T> {
        for (let attempt = 1; ; attempt += 1) {
            try {
                return await fn();
            } catch (error) {
                if (!(error instanceof BleLinkError) || attempt >= tries) throw error;
            }
        }
    }
    async close(): Promise<void> { this.log.push('close'); }
}

/**
 * Behaves like the real CursorTracker built by BleHands: not bound to the link (never touches
 * link.positionLost), lost only while it has no estimate. Simulates the real pointer: it starts at `start`,
 * and every predicted move moves it by `scale` x the predicted delta (scale < 1 = iOS moves less than the model).
 * observe() shows the real pointer (unless `visible` is false) and re-syncs the estimate to it.
 */
class FakeTracker implements PointerTracker {
    estimate: Point | null = null;
    truth = { x: 200, y: 400 };
    scale = 1;
    visible = true;
    get position(): Point | null { return this.estimate ? { ...this.estimate } : null; }
    get lost(): boolean { return this.estimate === null; }
    predict(p: Point): void {
        if (this.estimate) this.truth = { x: this.truth.x + (p.x - this.estimate.x) * this.scale, y: this.truth.y + (p.y - this.estimate.y) * this.scale };
        this.estimate = { ...p };
    }
    reset(): void { this.estimate = null; }
    async observe(): Promise<CursorObservation> {
        const predicted = this.position;
        if (!this.visible) return { predicted, detection: null, errorPt: null, resynced: false, recovered: false, position: predicted };
        const seen = { ...this.truth };
        this.estimate = seen;
        return {
            predicted,
            detection: { ...seen, confidence: 1, radiusPt: 36.7, relStep: 0, agreement: 1 } as CursorObservation['detection'],
            errorPt: predicted ? Math.hypot(seen.x - predicted.x, seen.y - predicted.y) : null,
            resynced: true, recovered: false, position: seen,
        };
    }
    correctionTo(target: Point, options: VerifyOptions = {}): PressCorrection {
        const from = this.position!;
        const errorPt = Math.hypot(target.x - from.x, target.y - from.y);
        const needed = errorPt > (options.tolerancePt ?? 2);
        return {
            from, to: target, dx: target.x - from.x, dy: target.y - from.y, errorPt, needed, verified: true,
            ...(needed && options.calibration ? { plan: planPointerMove(from, target, options.calibration, options.moveOptions) } : {}),
        };
    }
}

/** A BLE Phone from openBlePhone: fake link, tracker, eyes and clock. No lock screen helper. */
async function rig(overrides: NonNullable<OpenPhoneOptions['ble']> = {}) {
    const log: string[] = [];
    let opened = 0;
    let link = new FakeLink(log);
    const tracker = new FakeTracker();
    let clock = 0;
    const capture = (name: string): Eyes => {
        const grab = async () => { log.push(name); return Buffer.from('frame'); };
        return { frame: grab, lossless: grab, close: async () => undefined };
    };
    const phone = await openBlePhone(DEVICE, {
        env: {},
        lastFrames: null,
        ble: {
            screen: SCREEN,
            idleCloseMs: 0,
            lockScreenHelper: null,
            openLink: async () => {
                opened += 1;
                if (opened > 1) link = new FakeLink(log);
                return link;
            },
            pointerEyes: capture('grab'),
            eyes: capture('clean'),
            tracker,
            random: seededRandom(7),
            sleep: async (ms) => { clock += ms; log.push(`z${Math.round(ms)}`); },
            now: () => clock,
            log: () => undefined,
            ...overrides,
            // Most tests check exact report sequences: no rest glide unless a test asks for it.
            policy: { restOffRightShare: 0, ...overrides.policy },
        },
    });
    return { phone, hands: phone.hands, log, tracker, link: () => link, opened: () => opened };
}

const moves = (log: readonly string[]) => log.filter((e) => e.startsWith('m '));
const sleeps = (log: readonly string[]) => log.filter((e) => e.startsWith('z')).map((e) => Number(e.slice(1)));

test('first tap: wake nudge + frame to relocate, glide, frame (due), correction, settle, health check, press, release', async () => {
    const { hands, log, tracker } = await rig();
    tracker.scale = 0.98; // iOS moves 2 % less than the model: ~6 pt short on this glide
    await hands.tap({ x: 300, y: 700 });

    const grabs = log.flatMap((e, i) => (e === 'grab' ? [i] : []));
    assert.equal(grabs.length, 3, 'one frame to relocate after the link opened, one before the press, one after the correction');
    assert.deepEqual(log.slice(0, 2).map((e) => e.split(' ').slice(1).map((n) => Math.abs(Number(n)))), [[10, 10], [8, 8]], 'wake nudge first, legs >= minStep 8');
    const down = log.indexOf('down');
    const check = log.indexOf('check');
    const firstGlide = log.findIndex((e, i) => i > grabs[0]! && e.startsWith('m '));
    const correction = log.findIndex((e, i) => i > grabs[1]! && e.startsWith('m '));
    assert.ok(firstGlide > grabs[0]! && firstGlide < grabs[1]!, 'glide between the two frames');
    assert.ok(correction > grabs[1]! && correction < grabs[2]! && grabs[2]! < check, 'corrective move after the verify frame, re-observed, before the press');
    assert.ok(check < down && down < log.indexOf('up'));
    const settle = Number(log[down - 2]!.slice(1));
    assert.ok(log[down - 1] === 'check' && settle >= 80 && settle <= 140, `settle 80-140 ms before the press (got ${log[down - 2]})`);
    const after = sleeps(log.slice(log.indexOf('up') + 1));
    assert.ok(after[0]! >= 60 && after[0]! <= 100, 'settle 60-100 ms after the release');
    assert.equal(hands.stats.corrections, 1);
    assert.ok(Math.hypot(tracker.position!.x - 300, tracker.position!.y - 700) <= 0.6, 'lands on the target after the correction');
    assert.equal(moves(log.slice(down)).length, 0, 'no movement while pressed (a tap, not a drag)');

    // A short hop right after a sync: uncertainty stays under the 6 pt tap tolerance, no frame.
    log.length = 0;
    await hands.tap({ x: 312, y: 690 });
    assert.equal(log.filter((e) => e === 'grab').length, 0, 'no frame for a short follow-up tap');
    assert.deepEqual(log.filter((e) => e === 'down' || e === 'up'), ['down', 'up']);
});

test('frames are due after maxMovesWithoutSync moves and when verifyEveryPress is set', async () => {
    const { hands, log } = await rig({ policy: { maxMovesWithoutSync: 2, pressTolerancePt: 1000 } });
    for (const x of [100, 110, 120, 130]) await hands.tap({ x, y: 300 });
    assert.equal(log.filter((e) => e === 'grab').length, 1 + 2, 'relocate + every 2nd tap');

    const strict = await rig({ policy: { verifyEveryPress: true } });
    for (const x of [100, 101]) await strict.hands.tap({ x, y: 300 });
    assert.equal(strict.log.filter((e) => e === 'grab').length, 1 + 2);
});

test('swipe: glide to the start, press, drag on the report clock in linear-range reports, release while moving', async () => {
    const { hands, log, tracker } = await rig();
    await hands.swipe({ x: 207, y: 700 }, { x: 207, y: 250 }, 300);
    const down = log.indexOf('down');
    const up = log.indexOf('up');
    assert.ok(down > 0 && up > down);
    const drag = moves(log.slice(down, up)).map((e) => e.split(' ').slice(1).map(Number) as [number, number]);
    const cal = resolveCalibration(DEFAULT_BLE_CALIBRATION);
    let y = 0;
    for (const [dx, dy] of drag) {
        assert.ok(Math.hypot(dx, dy) <= cal.maxStep + 1e-9, `report (${dx}, ${dy}) stays in the linear range`);
        y += reportDisplacement(cal, dx, dy).y;
    }
    assert.ok(Math.abs(y + 450) < 3, `dragged ${y.toFixed(1)} pt of -450`);
    assert.ok(drag.length >= 21, 'a 450 pt drag at <= 21.2 pt per report takes >= 21 reports');
    for (const [dx, dy] of drag) {
        assert.ok(Math.hypot(dx, dy) >= cal.minStep, `report (${dx}, ${dy}) is shorter than minStep`);
    }
    for (let i = 2; i < drag.length; i += 1) {
        const [a, b, c] = [drag[i - 2]!, drag[i - 1]!, drag[i]!];
        assert.ok(!(a[0] === b[0] && b[0] === c[0] && a[1] === b[1] && b[1] === c[1]), 'never 3 identical reports in a row');
    }
    assert.equal(log[up + 1]?.startsWith('z'), true);
    assert.equal(moves(log.slice(up)).length, 0, 'nothing after the release');
    assert.ok(Math.abs(tracker.position!.y - 250) < 3);
});

test('double tap: two presses at one spot, no movement in between, inside the double-tap window', async () => {
    const { hands, log } = await rig();
    await hands.doubleTap({ x: 207, y: 448 });
    const first = log.indexOf('down');
    const tail = log.slice(first);
    assert.deepEqual(tail.filter((e) => !e.startsWith('z')), ['down', 'up', 'down', 'up']);
    const gap = sleeps(tail.slice(tail.indexOf('up'), tail.lastIndexOf('down')));
    assert.equal(gap.length, 1);
    assert.ok(gap[0]! >= 90 && gap[0]! <= 150, `gap ${gap[0]} ms`);
    const holds = [sleeps(tail.slice(0, tail.indexOf('up')))[0]!, sleeps(tail.slice(tail.lastIndexOf('down'), tail.lastIndexOf('up')))[0]!];
    assert.ok(holds.every((h) => h >= 50 && h <= 90));
});

test('long press holds without moving', async () => {
    const { hands, log } = await rig();
    await hands.longPress({ x: 150, y: 500 }, { holdMs: 800 });
    const down = log.indexOf('down');
    assert.deepEqual(log.slice(down, down + 3), ['down', 'z800', 'up']);
});

test('a recovered link hiccup re-runs the stroke after finding the pointer again; one press only', async () => {
    const { hands, log, link } = await rig();
    await hands.tap({ x: 100, y: 100 });
    log.length = 0;
    link().nextMoveError = new BleLinkError('echo mismatch');
    await hands.tap({ x: 300, y: 600 });
    assert.equal(hands.stats.retries, 1);
    assert.ok(log.includes('grab'), 'relocated visually (position lost after the fault)');
    assert.deepEqual(log.filter((e) => e === 'down' || e === 'up'), ['down', 'up']);
    assert.ok(!moves(log).some((m) => m.includes('-127')), 'never homes inside apps');
});

test('link errors: press-uncertain is not retried, link-down drops the link and the next call reopens it', async () => {
    const a = await rig();
    await a.hands.tap({ x: 100, y: 100 });
    a.link().downError = new BlePressUncertainError('rebooted during press');
    const before = a.link().downCalls;
    const error = await a.hands.tap({ x: 120, y: 100 }).then(() => undefined, (caught: unknown) => caught);
    assert.ok(error instanceof BleRemoteError && error.kind === 'press-uncertain', String(error));
    assert.ok(error.cause instanceof BlePressUncertainError);
    assert.equal(a.link().downCalls - before, 1, 'not retried');

    const b = await rig();
    await b.hands.tap({ x: 100, y: 100 });
    b.link().nextMoveError = new BleLinkDownError('did not come back');
    await assert.rejects(b.hands.tap({ x: 300, y: 700 }), (caught: unknown) => caught instanceof BleRemoteError && caught.kind === 'link-down');
    assert.ok(b.log.includes('close'));
    await b.hands.tap({ x: 300, y: 700 });
    assert.equal(b.opened(), 2, 'reopened on the next call');

    const c = await rig();
    // One RemoteAction on the Phone (skills/actions.ts): what the plugin remote and the dashboard send.
    await assert.rejects(performAction(c.phone, { type: 'home' }), (caught: unknown) => caught instanceof BleRemoteError && caught.kind === 'unsupported');
    await assert.rejects(c.hands.isLocked(), /needs the lock screen helper/);
    await assert.rejects(performAction(c.phone, { type: 'tap', x: 500, y: 1 }), /outside the device screen/);
    assert.ok(!c.log.includes('down'), 'nothing was pressed');
    await performAction(c.phone, { type: 'tap', x: 100, y: 200 });
    assert.deepEqual(c.log.filter((e) => e === 'down' || e === 'up'), ['down', 'up'], 'a tap action is one mouse press');
});

test('a pointer that cannot be found: no blind press when the position is lost, homing only when told it is SpringBoard', async () => {
    const { hands, log, tracker } = await rig();
    tracker.visible = false;
    await assert.rejects(hands.tap({ x: 100, y: 100 }), (caught: unknown) => caught instanceof BleRemoteError && caught.kind === 'cursor-lost');
    assert.ok(!log.includes('down'));
    assert.ok(!moves(log).some((m) => m.includes('-127')), 'no homing without onSpringBoard');
    assert.equal(log.filter((e) => e === 'grab').length, 3, 'woken and looked for wakeAttempts (3) times');
    const step = DEFAULT_BLE_CALIBRATION.maxStep;
    const glides = moves(log).filter((m) => /^m -?\d+ -?\d+$/.test(m) && m.split(' ').slice(1).every((v) => Math.abs(Number(v)) === step));
    assert.equal(glides.length, 6, 'glided inward (3 maxStep reports) before the 2nd and 3rd looks, so a corner pointer comes into view');

    log.length = 0;
    const at = await hands.relocate({ onSpringBoard: true });
    assert.equal(moves(log).filter((m) => m === 'm -127 0' || m === 'm 0 -127').length, 20, 'homed once (SpringBoard)');
    assert.deepEqual(at, { x: DEFAULT_BLE_CALIBRATION.homeX, y: DEFAULT_BLE_CALIBRATION.homeY });
    assert.equal(hands.stats.homings, 1);
});

test('typing goes through the screen keyboard: keys read off DVT frames, each key a mouse press', async () => {
    const keyboard = await readFile(new URL('./fixtures/keyboard/instagram-comment-lower.jpg', import.meta.url));
    const { phone, log } = await rig({
        screen: { screenSize: { width: 414, height: 896 }, scale: 2 },
        eyes: { frame: async () => { log.push('clean'); return keyboard; }, lossless: async () => { log.push('clean'); return keyboard; }, close: async () => undefined },
    });
    const report = await phone.typeText('sel', { typoRate: 0, wpm: 120 });
    assert.equal(report.keystrokes, 3);
    assert.equal(log.filter((e) => e === 'down').length, 3);
    assert.ok(log.filter((e) => e === 'clean').length >= 2, 'keyboard read off clean (DVT) frames');
    await assert.rejects(phone.typeText(''), /Enter some text/);
});

test('splitStrokes, drag quantization and screen size from pixels', () => {
    const tap = planTouchGesture({ type: 'tap', x: 10, y: 20 }, { width: 414, height: 896 }).actions;
    assert.deepEqual(splitStrokes([...tap, ...tap]).map((s) => [s.lead.length, s.down?.length]), [[1, 3], [1, 3]]);
    assert.deepEqual(splitStrokes([{ type: 'pointerDown', button: 0 }]).at(-1)!.down!.at(-1), { type: 'pointerUp', button: 0 });
    const cal = resolveCalibration(DEFAULT_BLE_CALIBRATION);
    assert.equal(quantizeDragReport(cal, { x: 0.5, y: 0.5 }, 22), null, 'below the smallest linear report');
    const fast = quantizeDragReport(cal, { x: 0, y: -60 }, 22)!;
    assert.deepEqual(fast, { dx: 0, dy: -22 }, 'capped at maxStep');
    assert.equal(quantizeDragReport(cal, { x: 3, y: 3 }, 22), null, 'under one minStep report');
    assert.deepEqual(quantizeDragReport(cal, { x: 1.2, y: 15 }, 22), { dx: 1, dy: 16 }, 'a small sideways want is sent as it is');
    assert.deepEqual(quantizeDragReport(cal, { x: 4, y: 15 }, 22), { dx: 4, dy: 16 });
    const axis = { ...cal, gainModel: 'axis' as const };
    assert.deepEqual(quantizeDragReport(axis, { x: 1.2, y: 15 }, 22), { dx: 0, dy: 16 }, 'axis model: a small sideways want is carried, not sent');
    assert.deepEqual(quantizeDragReport(axis, { x: 4, y: 15 }, 22), { dx: 8, dy: 16 }, 'axis model: half a minStep sideways becomes a minStep component');
    assert.deepEqual(quantizeDragReport(cal, { x: 12, y: 18 }, 22), { dx: 12, dy: 18 }, '(12, 19) would be 22.5 units: the major axis shrinks to fit maxStep');
    assert.deepEqual(screenInfoFromPixels(1242, 2688), SCREEN);
    assert.deepEqual(screenInfoFromPixels(828, 1792), { screenSize: { width: 414, height: 896 }, scale: 2 });
});

test('app sessions over devicectl: cold launch or attach, close terminates only a launched app', async () => {
    const commands: DevicectlCommand[] = [];
    let running = false;
    const { hands } = await rig({
        devicectl: async (command) => {
            commands.push(command);
            // `device info apps` / `device info processes`: TikTok is installed; it runs after a launch, until terminated.
            if (command.args.includes('apps')) {
                return { stdout: JSON.stringify({ result: { apps: [{ bundleIdentifier: 'com.zhiliaoapp.musically', url: 'file:///private/var/containers/Bundle/Application/X/TikTok.app/' }] } }) };
            }
            if (command.args.includes('processes')) {
                const runningProcesses = running ? [{ processIdentifier: 42, executable: 'file:///private/var/containers/Bundle/Application/X/TikTok.app/TikTok' }] : [];
                return { stdout: JSON.stringify({ result: { runningProcesses } }) };
            }
            running = command.args.includes('launch');
            return { stdout: '{}' };
        },
    });

    const launched = await hands.openApp('com.zhiliaoapp.musically', { launch: true });
    assert.ok(launched instanceof DevicectlAppSession);
    assert.equal(launched.udid, UDID);
    assert.equal(await launched.isAlive(), true);
    assert.ok(commands[0]!.args.includes('--terminate-existing'), 'cold launch terminates a running copy first');
    assert.ok(commands[0]!.args.includes('com.zhiliaoapp.musically'));
    assert.equal(await hands.appState('com.zhiliaoapp.musically'), AppState.runningForeground);

    await launched.activate();
    const activate = commands.filter((c) => c.args.includes('launch')).at(-1)!;
    assert.ok(!activate.args.includes('--terminate-existing'), 'activate brings it to the front');

    const n = commands.length;
    await launched.close();
    assert.equal(await launched.isAlive(), false);
    assert.ok(commands.slice(n).some((c) => c.args.includes('terminate')), 'launch: true closes the app at the end');
    const m = commands.length;
    await launched.close();
    assert.equal(commands.length, m, 'close runs once');

    commands.length = 0;
    const attached = await hands.openApp('com.zhiliaoapp.musically', { launch: false });
    assert.ok(!commands[0]!.args.includes('--terminate-existing'), 'attach does not relaunch');
    await attached.close();
    assert.equal(commands.length, 1, 'attach leaves the app open at the end');
});

test('aimAt (ble:tap-check dry run) glides, verifies and corrects but never presses', async () => {
    const { hands, log, tracker } = await rig({ policy: { verifyEveryPress: true, correctionThresholdPt: 1.5 } });
    tracker.scale = 0.97;
    const result = await hands.aimAt({ x: 100, y: 800 });
    assert.ok(!log.includes('down') && !log.includes('up') && !log.includes('check'), 'no button report, no pre-click check');
    assert.equal(hands.lastVerify?.corrected, true);
    assert.ok(hands.lastVerify!.missPt > 1.5, `miss ${hands.lastVerify!.missPt}`);
    assert.equal(hands.lastVerify!.withinTolerance, true);
    assert.equal(hands.lastVerify!.problem, undefined);
    assert.deepEqual(result.verify, hands.lastVerify);
    assert.ok(Math.hypot(tracker.position!.x - 100, tracker.position!.y - 800) <= 0.6);
});

test('regression: a tracker that never touches the link still clears positionLost through BleHands', async () => {
    const { hands, link } = await rig();
    assert.equal(link().positionLost, true, 'a freshly opened link does not know where the pointer is');
    await hands.relocate();
    assert.equal(link().positionLost, false, 'the visual re-sync told the link');
    await hands.tap({ x: 150, y: 300 });
    link().positionLost = true; // e.g. a report dropped
    await hands.captureWithPointer();
    assert.equal(link().positionLost, false, 'a frame taken between gestures re-syncs the link too');
});

test('corrections loop until a fresh frame shows the pointer within tolerance, at most maxCorrections', async () => {
    // iOS moves 15 % short: each correction closes most of the gap, two are needed.
    const a = await rig({ policy: { verifyEveryPress: true } });
    a.tracker.scale = 0.85;
    await a.hands.aimAt({ x: 300, y: 700 });
    const record = a.hands.lastVerify!;
    assert.ok(record.corrections >= 2 && record.corrections <= 3, `${record.corrections} corrections`);
    assert.equal(record.withinTolerance, true);
    assert.ok(record.finalMissPt! <= 2);
    assert.equal(record.attempts.length, record.corrections);
    assert.ok(record.attempts.every((attempt) => attempt.observed !== null && attempt.movedPt! > 0));

    // A pointer that does not move at all: three corrections, each seen not to move, then an honest problem.
    const b = await rig({ policy: { verifyEveryPress: true } });
    await b.hands.relocate();
    b.tracker.scale = 0;
    await b.hands.aimAt({ x: 260, y: 520 });
    const stuck = b.hands.lastVerify!;
    assert.equal(stuck.corrections, 3);
    assert.equal(stuck.withinTolerance, false);
    assert.ok(stuck.attempts.every((attempt) => attempt.movedPt === 0));
    assert.match(stuck.problem ?? '', /still .* pt off after 3 corrections/);
    assert.deepEqual(stuck.final, { x: 200, y: 400 });
});

test('a tap or swipe released on the right rail glides back toward the middle; typing keys and mid-screen taps do not', async () => {
    const { hands, log, tracker } = await rig({ policy: { restOffRightShare: 0.72 } });
    await hands.tap({ x: 383, y: 451 }); // TikTok's heart
    const up = log.lastIndexOf('up');
    assert.ok(moves(log.slice(up)).length > 0, 'moves after the release');
    assert.ok(tracker.position!.x >= 414 * 0.42 - 1 && tracker.position!.x <= 414 * 0.62 + 1, `rests mid-screen (x ${tracker.position!.x.toFixed(1)})`);
    assert.ok(Math.abs(tracker.position!.y - 451) <= 41, 'about the same height');
    assert.equal(hands.stats.rests, 1);

    log.length = 0;
    await hands.tap({ x: 200, y: 600 });
    assert.equal(moves(log.slice(log.lastIndexOf('up'))).length, 0, 'mid-screen tap: no rest glide');

    log.length = 0;
    await hands.perform([
        { type: 'pointerMove', duration: 0, x: 230, y: 640 },
        { type: 'pointerDown', button: 0 },
        { type: 'pointerMove', duration: 150, x: 270, y: 500 },
        { type: 'pointerUp', button: 0 },
    ]);
    assert.equal(hands.stats.rests, 1, 'a swipe ending at x 270 (left of 72 %) does not rest');
    await hands.perform([
        { type: 'pointerMove', duration: 0, x: 300, y: 640 },
        { type: 'pointerDown', button: 0 },
        { type: 'pointerMove', duration: 150, x: 360, y: 500 },
        { type: 'pointerUp', button: 0 },
    ]);
    assert.equal(hands.stats.rests, 2, 'a swipe ending on the rail rests');
});

test('drag reports are built from the end: full-size reports at the release, the remainder at the start', async () => {
    const { hands } = await rig();
    const cal = resolveCalibration(DEFAULT_BLE_CALIBRATION);
    // An accelerating flick: slow start, fast end (like the right-thumb profile), 230 pt up in 170 ms.
    const frames = [0, 0.25, 0.5, 0.75, 1].map((u) => ({ x: 280 + 40 * u, y: 590 - 230 * u * u, t: 170 * u }));
    const plan = hands.planDragReports(frames, 15);
    const sizes = plan.reports.map((r) => Math.hypot(r.dx, r.dy));
    assert.ok(sizes.every((s) => s <= cal.maxStep + 1e-9), 'linear range only');
    assert.ok(sizes.at(-1)! >= cal.maxStep - 3 && sizes.at(-2)! >= cal.maxStep - 3, `ends on full-size reports (${sizes.map((s) => s.toFixed(0)).join(' ')})`);
    assert.ok(Math.hypot(plan.end.x - 320, plan.end.y - 360) < 3, `lands at the end (${plan.end.x.toFixed(1)}, ${plan.end.y.toFixed(1)})`);
    assert.equal(plan.gapsMs.length, plan.reports.length);
    assert.equal(plan.gapsMs.at(-1), 0);
    assert.ok(plan.gapsMs.slice(0, -1).every((g) => g >= 15));
});

test('a flick faster than the reports keeps its planned bow (the pointer follows the path, not the clock)', async () => {
    const { hands } = await rig();
    const cal = resolveCalibration(DEFAULT_BLE_CALIBRATION);
    // A right-thumb-like flick: 70 ms touch-down, then ~225 pt up and right in ~100 ms, bowed up-left (0.08).
    const start = { x: 231, y: 590 };
    const end = { x: 296, y: 370 };
    const control = { x: 231 + 65 * 0.5 - 220 * 0.16, y: 590 - 220 * 0.5 - 65 * 0.16 };
    const frames = [{ ...start, t: 0 }, { ...start, t: 70 }];
    for (let i = 1; i <= 10; i += 1) {
        const u = i / 10;
        const p = (1 - u) * (1 - u), q = 2 * (1 - u) * u, r = u * u;
        frames.push({ x: p * start.x + q * control.x + r * end.x, y: p * start.y + q * control.y + r * end.y, t: 70 + 10 * i });
    }
    const plan = hands.planDragReports(frames, 15);
    const points = [start];
    for (const report of plan.reports) {
        const d = reportDisplacement(cal, report.dx, report.dy);
        const last = points.at(-1)!;
        points.push({ x: last.x + d.x, y: last.y + d.y });
    }
    const planned = curvature(frames);
    const sent = curvature(points);
    assert.ok(Math.abs(sent - planned) < 0.015, `bow ${sent.toFixed(3)} sent for ${planned.toFixed(3)} planned`);
    assert.ok(Math.hypot(plan.end.x - end.x, plan.end.y - end.y) < 3, `lands at the end (${plan.end.x.toFixed(1)}, ${plan.end.y.toFixed(1)})`);
});
