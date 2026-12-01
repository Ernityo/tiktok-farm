// The typing skill: types a text on the on-screen keyboard like a person, on
// any phone. Brain code built on eyes and hands: the keyboard is read off
// lossless screenshots and matched against reference keyboards
// (screen-keyboard.ts), then every key is tapped with a human rhythm
// (typing-engine.ts). One that matches no reference throws before anything is
// typed on it.
//
// What differs between phones goes through Hands only:
// - `performTapSequence` (WDA, CoreDevice): a word's taps in one go.
// - the hint `press: 'key'` on `perform` (BLE: key tolerance, no rest glide).
// - `exclusive` (BLE: the pointer is held for the whole text).
// - `occlusion()` (BLE: keys under the drawn pointer are not compared).

import { validatePoint } from '../gestures.js';
import type { Point } from '../humanize.js';
import { RemoteDeviceError, type Eyes, type Hands, type ScreenInfo } from '../phone.js';
import { ScreenKeyboard } from './screen-keyboard.js';
import { MAX_TYPING_LENGTH, typeOnKeyboard, type TypingReport } from './typing-engine.js';

export { MAX_TYPING_LENGTH, type TypingReport } from './typing-engine.js';

export interface TypeTextOptions {
    /** The phone's screen: points and the points → pixels scale. */
    screen: ScreenInfo;
    /** The text field to tap when the keyboard is not open yet (points). */
    field?: Point;
    wpm?: number;
    typoRate?: number;
}

export async function typeText(eyes: Pick<Eyes, 'lossless'>, hands: Hands, text: string, options: TypeTextOptions): Promise<TypingReport> {
    if (typeof text !== 'string' || !text.length) throw new RemoteDeviceError('Enter some text to type');
    if (Array.from(text).length > MAX_TYPING_LENGTH) {
        throw new RemoteDeviceError(`Text is too long to type (max ${MAX_TYPING_LENGTH} characters)`);
    }
    const { field, screen } = options;
    if (field && !validatePoint(field.x, field.y, screen.screenSize)) {
        throw new RemoteDeviceError('Text field coordinates are outside the device screen');
    }
    const type = async (held: Hands): Promise<TypingReport> => {
        try {
            const keyboard = new ScreenKeyboard({
                // Lossless PNG: keys must match PNG references without JPEG artefacts.
                screenshot: () => eyes.lossless(),
                scale: screen.scale,
                perform: (actions) => held.perform(actions, { press: 'key' }),
                ...(held.performTapSequence ? { performSequence: (actions) => held.performTapSequence!(actions) } : {}),
                // Asked right after each screenshot: keys under the hands' pointer are not compared.
                occluded: () => held.occlusion(),
            });
            await keyboard.open(field);
            return await typeOnKeyboard(keyboard, text, { wpm: options.wpm, typoRate: options.typoRate });
        } catch (error) {
            if (error instanceof RemoteDeviceError) throw error;
            throw new RemoteDeviceError(error instanceof Error ? error.message : String(error), { cause: error });
        }
    };
    return hands.exclusive ? hands.exclusive(type) : type(hands);
}
