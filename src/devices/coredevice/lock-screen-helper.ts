// The lock screen helper of a phone whose hands cannot work the lock screen
// (BLE: a mouse presses no side button and reads no lock state). It is the
// CoreDevice HID helper the CoreDevice phones use (hid_helper.py: buttons,
// lock state, touches), opened over the USB cable only for an unlock, a lock
// or a lock-state question, and closed completely afterwards.
// See "Step 5 notes" in docs/hands-eyes-brain-plan.md for what it leaves on screen.

import { CoreDeviceHands } from '../hands/coredevice-hands.js';
import type { Hands } from '../phone.js';
import { startCoreDeviceHidLink } from './hid-link.js';

export interface LockScreenHelper {
    hands: Hands;
    /** Stops the helper and waits until its process is gone. */
    close(): Promise<void>;
}

export async function openLockScreenHelper(udid: string): Promise<LockScreenHelper> {
    const link = await startCoreDeviceHidLink({ udid });
    return { hands: new CoreDeviceHands({ udid, link }), close: () => link.stop() };
}
