// A fake Farm Bench for dry runs of npm run bench:e2e without a phone
// (test/bench-e2e-apps.test.ts). It plays the replay app's part: it takes the
// pushed scenario, shows its images as the farm's captures, turns the farm's
// pointer actions into gestures with the same rules as
// bench-app/FarmBench/ReplayController.swift (tap / swipe kinds, button
// matches, `next` links, swipe order), records typing into the comment box,
// and writes a replay results file. Nothing here touches a phone.

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { resolveDeviceCoordinates } from '@git-agni/phone-farm-core';

import type { AppContext } from '../src/agent/session.js';
import type { RegisteredDevice } from '../src/devices/registry.js';
import type { PointerAction } from '../src/devices/humanize.js';
import type { ReplayGesture, ReplayResults, ReplaySample } from '../src/bench/replay-results.js';
import { SCENARIO_FILE, type CommandRunner, type DevicectlCommand, type Scenario, type ScenarioScreen } from '../src/bench/scenario.js';
import { coordinateProfile } from '../src/tiktok/runtime-settings.js';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)));

/**
 * Makes every timer fire at once while Date.now() jumps ahead by the time it
 * would have waited, so a session's watches and pauses take no real time but
 * every duration it measures stays as planned. Returns the undo.
 */
export function installFastClock(): () => void {
    const realSetTimeout = globalThis.setTimeout;
    const realNow = Date.now;
    let offset = 0;
    const now = () => realNow() + offset;
    globalThis.setTimeout = ((handler: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
        const due = now() + Math.max(0, Number(ms) || 0);
        return realSetTimeout(() => {
            if (now() < due) offset += due - now();
            handler(...args);
        }, 0);
    }) as typeof setTimeout;
    Date.now = now;
    return () => {
        globalThis.setTimeout = realSetTimeout;
        Date.now = realNow;
    };
}

interface Box { x: number; y: number; width: number; height: number }
const rect = (box: readonly number[]): Box => ({ x: box[0]!, y: box[1]!, width: box[2]!, height: box[3]! });
const inside = (point: { x: number; y: number }, box: Box) => point.x >= box.x && point.x <= box.x + box.width && point.y >= box.y && point.y <= box.y + box.height;
const toEdge = (point: { x: number; y: number }, box: Box) => Math.hypot(
    Math.max(box.x - point.x, 0, point.x - (box.x + box.width)),
    Math.max(box.y - point.y, 0, point.y - (box.y + box.height)),
);

/** A touch as the fake phone saw it: when (Mac ms) and where the finger was. */
interface Stroke { downAt: number; points: Array<{ t: number; x: number; y: number }> }

export class FakeFarmBench {
    scenario?: Scenario;
    private folder = '';
    private images = new Map<string, Buffer>();
    private current = '';
    private startedAt = 0;
    private results?: ReplayResults;
    /** Text in the comment box of the screen showing, '' when none; reset on every screen change. */
    private boxText = '';
    private keyboardOpen = false;

    constructor(private readonly options: { drawings?: ReplayResults['drawings'] } = {}) {}

    /** A fake devicectl: push, launch, list and pull work on this fake phone. */
    readonly devicectl: CommandRunner = async (command: DevicectlCommand) => {
        const args = command.args.join(' ');
        const value = (flag: string) => command.args[command.args.indexOf(flag) + 1]!;
        if (args.includes('info details')) {
            return { stdout: JSON.stringify({ result: { deviceProperties: { osVersionNumber: '18.1.1' }, hardwareProperties: { marketingName: 'iPhone XR' } } }) };
        }
        if (args.includes('copy to')) {
            await this.load(value('--source'));
            return { stdout: '' };
        }
        if (args.includes('process launch')) {
            this.launch(value('-replayDrawings') as ReplayResults['drawings']);
            return { stdout: '' };
        }
        if (args.includes('info files')) {
            return { stdout: JSON.stringify({ result: { files: this.results ? [{ relativePath: 'results-20261130-120000.json' }] : [] } }) };
        }
        if (args.includes('copy from')) {
            await writeFile(value('--destination'), JSON.stringify(this.finish()));
            return { stdout: '' };
        }
        return { stdout: '' };
    };

    private async load(folder: string): Promise<void> {
        this.folder = folder;
        this.scenario = JSON.parse(await readFile(path.join(folder, SCENARIO_FILE), 'utf8')) as Scenario;
        for (const screen of this.scenario.screens) this.images.set(screen.id, await readFile(path.join(folder, screen.image)));
    }

    private launch(drawings: ReplayResults['drawings']): void {
        const scenario = this.scenario!;
        // The phone writes startedAt to the whole second.
        this.startedAt = Math.floor(Date.now() / 1000) * 1000;
        const iso = (at: number) => new Date(at).toISOString().replace(/\.\d{3}Z$/, 'Z');
        this.results = {
            version: 1, phoneUDID: 'fake', scenario: { name: scenario.name, createdAt: scenario.createdAt, verifiedOnly: scenario.verifiedOnly },
            startedAt: iso(this.startedAt), startedUptime: 50_000, updatedAt: iso(this.startedAt), finished: false,
            screen: { width: 414, height: 896, scale: 2, nativeScale: 2 },
            drawings: this.options.drawings ?? drawings, secureLayer: true, boxes: false, autostart: true,
            visits: [], gestures: [], typing: [],
            environment: ['screenCaptured', 'assistiveTouch', 'voiceOver', 'switchControl', 'hardwareKeyboard']
                .map((name) => ({ atMs: 1, name, value: false as boolean | number | string }))
                .concat([{ atMs: 1, name: 'mice', value: 0 }]),
            counts: { taps: 0, hits: 0, misses: 0, swipes: 0, screensShown: 0, accessibilityReads: 0, hoverEvents: 0, keyPresses: 0 },
        };
        this.show(scenario.start, 'start');
    }

    private finish(): ReplayResults {
        const results = this.results!;
        const iso = new Date(Date.now()).toISOString().replace(/\.\d{3}Z$/, 'Z');
        return { ...results, finished: true, endReason: 'human-exit', endedAt: iso, updatedAt: iso };
    }

    private ms(at: number): number {
        return Math.round((at - this.startedAt) * 10) / 10;
    }

    private screen(id = this.current): ScenarioScreen {
        return this.scenario!.screens.find((entry) => entry.id === id)!;
    }

    /** The screen showing now (tests). */
    get showing(): string {
        return this.current;
    }

    private show(id: string, reason: string, from?: string, gesture?: number): void {
        this.current = id;
        this.boxText = '';
        this.keyboardOpen = false;
        const results = this.results!;
        results.visits.push({
            index: results.visits.length, screenId: id, atMs: this.ms(Date.now()), reason,
            ...(from ? { fromScreenId: from } : {}), ...(gesture !== undefined ? { gestureIndex: gesture } : {}), frames: [],
        });
        results.counts.screensShown += 1;
    }

    /** Like ReplayController.reaction: what the real app would do after this gesture. */
    private react(kind: ReplayGesture['kind'], at: { x: number; y: number }, screen: ScenarioScreen): { name: string; target?: string } | undefined {
        const order = this.scenario!.order;
        const position = order.indexOf(screen.id);
        const following = position >= 0 && position + 1 < order.length ? order[position + 1] : undefined;
        const previous = position > 0 ? order[position - 1] : undefined;
        const control = this.controlAt(at, screen);
        switch (kind) {
            case 'tap':
                if (control && screen.next[control]) return { name: control, target: screen.next[control] };
                if (screen.textInput && inside(at, rect(screen.textInput.box))) return undefined;
                if (screen.tapPast) return { name: 'tapPast', ...((screen.next.back ?? following) ? { target: screen.next.back ?? following } : {}) };
                return undefined;
            case 'swipe_up': {
                const target = screen.next.swipeUp ?? following;
                return target ? { name: 'swipeUp', target } : { name: 'end' };
            }
            case 'swipe_down': {
                const target = screen.next.swipeDown ?? previous;
                return target ? { name: 'swipeDown', target } : { name: 'end' };
            }
            case 'swipe_side':
                return screen.next.back ? { name: 'back', target: screen.next.back } : undefined;
            default:
                return undefined;
        }
    }

    private controlAt(point: { x: number; y: number }, screen: ScenarioScreen): string | undefined {
        return Object.entries(screen.controls)
            .filter(([, control]) => inside(point, rect(control.box)))
            .sort(([, a], [, b]) => a.box[2] * a.box[3] - b.box[2] * b.box[3])[0]?.[0];
    }

    private match(point: { x: number; y: number }, screen: ScenarioScreen): ReplayGesture['match'] {
        const centre = (box: Box) => Math.hypot(point.x - (box.x + box.width / 2), point.y - (box.y + box.height / 2));
        const hit = this.controlAt(point, screen);
        if (hit) return { control: hit, hit: true, missDistancePt: 0, centreDistancePt: centre(rect(screen.controls[hit]!.box)) };
        const nearest = Object.entries(screen.controls).map(([name, control]) => ({ name, box: rect(control.box) }))
            .sort((a, b) => toEdge(point, a.box) - toEdge(point, b.box))[0];
        if (!nearest) return undefined;
        return { control: nearest.name, hit: false, missDistancePt: toEdge(point, nearest.box), centreDistancePt: centre(nearest.box) };
    }

    /** One finger stroke → a recorded gesture, and the screen change it causes. */
    private emit(stroke: Stroke): void {
        const results = this.results!;
        const first = stroke.points[0]!;
        const last = stroke.points.at(-1)!;
        const durationMs = last.t - first.t;
        const travel = Math.max(...stroke.points.map((point) => Math.hypot(point.x - first.x, point.y - first.y)));
        let kind: ReplayGesture['kind'];
        if (travel >= 60) {
            const dx = last.x - first.x, dy = last.y - first.y;
            kind = Math.abs(dy) >= Math.abs(dx) ? (dy < 0 ? 'swipe_up' : 'swipe_down') : 'swipe_side';
        } else if (travel < 30 && durationMs <= 350) {
            kind = 'tap';
        } else if (travel < 30 && durationMs >= 500) {
            kind = 'long_press';
        } else {
            kind = 'other';
        }
        const screen = this.screen();
        const startedAtMs = this.ms(stroke.downAt);
        const samples: ReplaySample[] = stroke.points.map((point, index) => {
            const tMs = Math.round((point.t - first.t) * 10) / 10;
            const phase = index === 0 ? 'began' : index === stroke.points.length - 1 ? 'ended' : 'moved';
            const timestamp = 50_000 + (startedAtMs + tMs) / 1000;
            const values = { tMs, timestamp, x: point.x, y: point.y, preciseX: point.x, preciseY: point.y, radius: 24.19, radiusTolerance: 0 };
            return {
                finger: 0, phase, ...values, maximumPossibleForce: 0, altitudeAngle: Math.PI / 2, azimuthAngle: 0, type: 'direct', tapCount: 1,
                coalesced: [values], predicted: [],
            };
        });
        const index = results.gestures.length;
        const match = kind === 'tap' ? this.match(last, screen) : undefined;
        const action = this.react(kind, last, screen);
        results.gestures.push({
            index, kind, screenId: screen.id, startedAtMs, durationMs: Math.round(durationMs * 10) / 10, fingers: 1,
            start: { x: first.x, y: first.y }, end: { x: last.x, y: last.y }, samples,
            ...(match ? { match } : {}), ...(action ? { action } : {}),
        });
        if (kind === 'tap') {
            results.counts.taps += 1;
            if (match) results.counts[match.hit ? 'hits' : 'misses'] += 1;
            if (screen.textInput && inside(last, rect(screen.textInput.box)) && !action?.target) {
                this.keyboardOpen = true;
                results.environment.push({ atMs: this.ms(last.t), name: 'keyboardOpened', value: screen.id });
            }
        } else if (kind.startsWith('swipe_')) {
            results.counts.swipes += 1;
        }
        if (action?.target) this.show(action.target, action.name, screen.id, index);
    }

    /** Plays pointer actions like WDA would: takes as long as they last, then records them. */
    async perform(actions: readonly PointerAction[]): Promise<void> {
        const started = Date.now();
        let t = started;
        let at = { x: 0, y: 0 };
        let stroke: Stroke | undefined;
        const strokes: Stroke[] = [];
        for (const action of actions) {
            if (action.type === 'pause') {
                t += action.duration;
                if (stroke) stroke.points.push({ t, ...at });
            } else if (action.type === 'pointerMove') {
                const from = at;
                const steps = stroke ? Math.max(1, Math.round(action.duration / (1000 / 120))) : 0;
                for (let step = 1; step <= steps; step++) {
                    const share = step / steps;
                    stroke!.points.push({ t: t + action.duration * share, x: from.x + (action.x - from.x) * share, y: from.y + (action.y - from.y) * share });
                }
                t += action.duration;
                at = { x: action.x, y: action.y };
            } else if (action.type === 'pointerDown') {
                stroke = { downAt: t, points: [{ t, ...at }] };
            } else if (action.type === 'pointerUp' && stroke) {
                if (stroke.points.length === 1) {
                    t += 1000 / 120 * 9;
                    stroke.points.push({ t, ...at });
                }
                strokes.push(stroke);
                stroke = undefined;
            }
        }
        await sleep(t - started);
        for (const done of strokes) this.emit(done);
    }

    /** The farm's typing (WdaRemoteControl.typeText): a tap on the box opens the keyboard, then each letter. */
    async typeText(_udid: string, text: string, options: { field?: { x: number; y: number } } = {}) {
        const started = Date.now();
        if (!this.keyboardOpen) {
            if (!options.field) throw new Error('The keyboard is not open; give the text field\'s point to tap');
            await this.perform([
                { type: 'pointerMove', duration: 0, x: options.field.x, y: options.field.y },
                { type: 'pointerDown', button: 0 }, { type: 'pause', duration: 80 }, { type: 'pointerUp', button: 0 },
            ]);
            if (!this.keyboardOpen) throw new Error('The keyboard did not open after tapping the text field');
            await sleep(600);
        }
        for (const letter of Array.from(text)) {
            await sleep(140);
            const location = this.boxText.length;
            this.boxText += letter;
            this.results!.typing.push({ screenId: this.current, atMs: this.ms(Date.now()), text: this.boxText, location, length: 0, replacement: letter });
        }
        return { text, keystrokes: text.length, typos: 0, durationMs: Date.now() - started, wpm: 40 };
    }

    /** BenchSessionOptions.connect: the farm's app context on this fake phone. */
    readonly connect = async (device: RegisteredDevice): Promise<AppContext> => {
        const remote = {
            close: () => undefined,
            setSessionSettings: async () => undefined,
            typeText: (udid: string, text: string, options?: { field?: { x: number; y: number } }) => this.typeText(udid, text, options),
            getScreenshot: async () => this.images.get(this.current)!,
        };
        return {
            app: { sessionId: 'fake', remote, close: async () => undefined, isAlive: async () => true },
            remoteControl: remote,
            touch: { udid: device.udid, perform: (actions: readonly PointerAction[]) => this.perform(actions) },
            device,
            coordinates: resolveDeviceCoordinates(coordinateProfile(device), device.coordinates),
            scale: 2,
            window: { width: 414, height: 896 },
            screenshot: async () => this.images.get(this.current)!,
        } as unknown as AppContext;
    };

    /** The scenario folder that was pushed (tests). */
    get pushedFolder(): string {
        return this.folder;
    }
}
