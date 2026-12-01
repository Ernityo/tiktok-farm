// The MCP tools that work on a phone without an app session: typing and
// unlock. They take the phone from a PhonePool (one open Phone per udid) and
// use only its skills, so they work the same on every phone.

import type { PhonePool } from '../devices/phone-pool.js';
import type { RegisteredDevice } from '../devices/registry.js';
import type { TypingReport } from '../devices/skills/typing.js';

export type ToolOutcome = { ok: true; text: string } | { ok: false; text: string };

const nameOf = (device: Pick<RegisteredDevice, 'name' | 'udid'>) => device.name.trim() || device.udid;

/** type_text: types on the on-screen keyboard of the phone, tapping `field` first when given. */
export async function typeOnPhone(
    phones: Pick<PhonePool, 'phone'>, device: Pick<RegisteredDevice, 'udid'>, text: string,
    options: { field?: { x: number; y: number }; wpm?: number; typoRate?: number } = {},
): Promise<TypingReport> {
    const phone = await phones.phone(device.udid);
    return phone.typeText(text, options);
}

/** The text type_text answers with. */
export function typingText(report: TypingReport): string {
    const seconds = (report.durationMs / 1000).toFixed(1);
    return `Typed ${JSON.stringify(report.text)} in ${seconds}s (${report.keystrokes} taps, ${report.typos} corrected slip${report.typos === 1 ? '' : 's'}, ~${report.wpm} WPM including keyboard reads)`;
}

/**
 * unlock_phone: wakes and unlocks the phone with its saved passcode. Nothing is done when it is
 * unlocked. Whether a phone can be unlocked is asked of its hands (`can.unlock`), never of its backend.
 */
export async function unlockPhoneTool(
    phones: Pick<PhonePool, 'phone'>, device: Pick<RegisteredDevice, 'name' | 'udid'>, now: () => number = Date.now,
): Promise<ToolOutcome> {
    const phone = await phones.phone(device.udid);
    if (!phone.hands.can.unlock) {
        return { ok: false, text: `${nameOf(device)} cannot be unlocked from here (its hands cannot work the lock screen): unlock it by hand` };
    }
    const started = now();
    // The skill checks the lock state itself, enters the passcode once, and throws when the phone stays locked.
    const report = await phone.unlock();
    if (!report.wasLocked) return { ok: true, text: `${nameOf(device)} is already unlocked` };
    return { ok: true, text: `Unlocked ${nameOf(device)} in ${((now() - started) / 1000).toFixed(1)}s` };
}
