// One RemoteAction (a tap, a swipe, a button, lock, unlock, typing) on any
// phone. Brain code built on a Phone: the plugin-facing remote
// (phone-pool.ts) and the task executor use it. Taps and swipes are planned
// by gestures.ts and played by the hands.

import { planTouchGesture, validateAction } from '../gestures.js';
import type { Phone, RemoteAction } from '../phone.js';

export async function performAction(
    phone: Pick<Phone, 'hands' | 'screen' | 'typeText' | 'unlock' | 'lock'>,
    action: RemoteAction,
): Promise<void> {
    const { hands } = phone;
    switch (action.type) {
        case 'type': {
            const field = action.x !== undefined && action.y !== undefined ? { x: action.x, y: action.y } : undefined;
            await phone.typeText(action.text, { field, wpm: action.wpm, typoRate: action.typoRate });
            return;
        }
        case 'home':
            await hands.goHome();
            return;
        case 'unlock':
            await phone.unlock();
            return;
        case 'lock':
            await phone.lock();
            return;
        case 'wake':
            // A Home press lights a locked phone's screen and stays on the lock screen. Unlocked: nothing to do.
            if (!(await hands.isLocked())) return;
            await hands.button('home');
            return;
        case 'volumeUp':
        case 'volumeDown':
            await hands.button(action.type);
            return;
        default: {
            validateAction(action, phone.screen.screenSize);
            await hands.perform(planTouchGesture(action, phone.screen.screenSize).actions);
        }
    }
}
