// The lock screen helper of a phone whose hands cannot work the lock screen
// (BLE: a mouse presses no side button and reads no lock state). It is the
// phone's device helper (helper/device_helper.py), the process its eyes
// already use, lent as CoreDevice hands: buttons, lock state, touches. Those
// three services are opened on the phone only for an unlock, a lock or a
// lock-state question, and closed again before close() returns. When nothing
// else of the phone uses the helper, its process stops too.
// See "Step 5 notes" and "Step 3 notes" in docs/hands-eyes-brain-plan.md for
// what it leaves on screen.

import { CoreDeviceHands } from '../hands/coredevice-hands.js';
import type { Hands } from '../phone.js';
import type { HelperChannel } from './device-helper-link.js';
import { leaseDeviceHelper, type HelperLease } from './shared-helper.js';

export interface LockScreenHelper {
    hands: Hands;
    /** Closes the touch, button and lock-state services on the phone and gives the helper back. */
    close(): Promise<void>;
}

/** What the lock screen hands may open on the phone, and must close again. */
export const LOCK_SCREEN_CHANNELS: readonly HelperChannel[] = ['touch', 'buttons', 'lockstate'];

export async function openLockScreenHelper(
    udid: string,
    lease: (udid: string) => HelperLease = (target) => leaseDeviceHelper(target),
): Promise<LockScreenHelper> {
    const held = lease(udid);
    return {
        hands: new CoreDeviceHands({ udid, link: held.link }),
        close: async () => {
            let left: HelperChannel[] = [];
            try {
                left = (await held.link.release(LOCK_SCREEN_CHANNELS)).filter((channel) => LOCK_SCREEN_CHANNELS.includes(channel));
            } catch {
                // The command only fails when the helper process died or was given up on after a timeout:
                // its services on the phone closed with it.
            } finally {
                await held.release();
            }
            if (left.length) throw new Error(`The lock screen helper could not close ${left.join(', ')} on ${udid}`);
        },
    };
}
