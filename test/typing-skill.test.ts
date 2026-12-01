// The typing skill (src/devices/skills/typing.ts) with fake eyes and hands: what differs between phones
// reaches typing through Hands only (tap sequences, the key hint, exclusive, occlusion).

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import type { PointerAction } from '../src/devices/humanize.js';
import { RemoteDeviceError, type Eyes, type Hands, type PerformHint, type ScreenInfo } from '../src/devices/phone.js';
import { typeText } from '../src/devices/skills/typing.js';

const SCREEN: ScreenInfo = { screenSize: { width: 414, height: 896 }, scale: 2 };

async function keyboardEyes(): Promise<Pick<Eyes, 'lossless'> & { looks: number }> {
    const keyboard = await readFile(new URL('./fixtures/keyboard/instagram-comment-lower.jpg', import.meta.url));
    const eyes = { looks: 0, lossless: async () => { eyes.looks += 1; return keyboard; } };
    return eyes;
}

const presses = (actions: readonly PointerAction[]) => actions.filter((action) => action.type === 'pointerDown').length;

test('typeText on plain hands: every key through perform with the key hint', async () => {
    const eyes = await keyboardEyes();
    const hints: Array<PerformHint | undefined> = [];
    let keys = 0;
    const hands = {
        occlusion: () => [],
        perform: async (actions: readonly PointerAction[], hint?: PerformHint) => { hints.push(hint); keys += presses(actions); },
    } as unknown as Hands;
    const report = await typeText(eyes, hands, 'sel', { screen: SCREEN, typoRate: 0, wpm: 120 });
    assert.equal(report.keystrokes, 3);
    assert.equal(keys, 3);
    assert.ok(hints.length > 0 && hints.every((hint) => hint?.press === 'key'));
    assert.ok(eyes.looks >= 1, 'the keyboard is read off lossless images');
});

test('typeText uses tap sequences when the hands have them', async () => {
    const eyes = await keyboardEyes();
    let sequenced = 0;
    let single = 0;
    const hands = {
        occlusion: () => [],
        perform: async (actions: readonly PointerAction[]) => { single += presses(actions); },
        performTapSequence: async (actions: readonly PointerAction[]) => { sequenced += presses(actions); return true; },
    } as unknown as Hands;
    const report = await typeText(eyes, hands, 'sel', { screen: SCREEN, typoRate: 0, wpm: 120 });
    assert.equal(report.keystrokes, 3);
    assert.equal(sequenced + single, 3);
    assert.ok(sequenced > 0);
});

test('typeText holds exclusive hands for the whole text and types with the hands it is given', async () => {
    const eyes = await keyboardEyes();
    const events: string[] = [];
    let asked = 0;
    const held = {
        occlusion: () => { asked += 1; return [{ x: 5, y: 5, radiusPt: 4 }]; },
        perform: async (actions: readonly PointerAction[]) => { events.push(`key x${presses(actions)}`); },
    } as unknown as Hands;
    const hands = {
        occlusion: () => assert.fail('the outer hands are not used while held'),
        perform: async () => assert.fail('the outer hands are not used while held'),
        exclusive: async <T>(fn: (inner: Hands) => Promise<T>) => {
            events.push('hold');
            try { return await fn(held); } finally { events.push('release'); }
        },
    } as unknown as Hands;
    await typeText(eyes, hands, 'sel', { screen: SCREEN, typoRate: 0, wpm: 120 });
    assert.equal(events[0], 'hold');
    assert.equal(events.at(-1), 'release');
    assert.equal(events.filter((event) => event.startsWith('key')).length, 3);
    assert.ok(asked >= 1, 'the occlusion is asked after each keyboard image');
});

test('typeText refuses bad input before touching the phone, and wraps errors', async () => {
    const eyes = await keyboardEyes();
    const hands = { occlusion: () => [], perform: async () => { throw new Error('finger broke'); } } as unknown as Hands;
    await assert.rejects(typeText(eyes, hands, '', { screen: SCREEN }), /Enter some text/);
    await assert.rejects(typeText(eyes, hands, 'x'.repeat(1001), { screen: SCREEN }), /too long/);
    await assert.rejects(typeText(eyes, hands, 'a', { screen: SCREEN, field: { x: 500, y: 10 } }), /outside the device screen/);
    assert.equal(eyes.looks, 0);
    await assert.rejects(typeText(eyes, hands, 'sel', { screen: SCREEN, typoRate: 0 }), (error: unknown) => error instanceof RemoteDeviceError && /finger broke/.test(error.message));
});
