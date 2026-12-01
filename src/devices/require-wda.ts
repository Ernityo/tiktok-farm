// The refusal of the few tools that only work through WebDriverAgent
// (frame-check, the WDA media import of a TikTok post) on a phone that is
// driven another way.

import { controlBackendOf, type RegisteredDevice } from './registry.js';

export class UnsupportedControlBackendError extends Error {
    readonly statusCode = 501;
}

/** Throws unless the phone is driven through WDA. A phone that is not registered counts as WDA. */
export function requireWdaBackend(device: Pick<RegisteredDevice, 'hands' | 'controlBackend' | 'udid'> | undefined, what: string): void {
    const backend = device ? controlBackendOf(device) : 'wda';
    if (backend === 'wda') return;
    throw new UnsupportedControlBackendError(
        `${what} needs WebDriverAgent, but ${device?.udid ?? 'this phone'} is driven over ${backend === 'coredevice' ? 'CoreDevice' : backend.toUpperCase()} `
        + `("hands": "${backend}" in devices.json)`,
    );
}
