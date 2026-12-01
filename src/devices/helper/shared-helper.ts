// One device helper per phone and Node process (helper/device-helper-link.ts).
//
// Everything in this process that needs the helper of a phone takes a lease on
// it: the eyes (screenshots), the CoreDevice hands (touches, buttons, lock
// state), the BLE phone's pointer eyes and lock screen helper, and the DVT
// kill of an app. They all talk to the same process over the same tunnel, one
// command at a time. The process starts with the first command and stops when
// the last lease is given back.
//
// Other Node processes (the dashboard, a worker child, the MCP server) each
// start their own.

import { RestartingHelperLink, type DeviceHelperHandle } from './device-helper-link.js';

export interface HelperLease {
    /** The shared link. Do not close it: give the lease back. */
    readonly link: DeviceHelperHandle;
    /** Gives the lease back (once). The last one stops the helper and waits until its process is gone. */
    release(): Promise<void>;
}

interface Shared {
    link: DeviceHelperHandle;
    leases: number;
}

const shared = new Map<string, Shared>();

/**
 * Takes a lease on the helper of `udid`. `create` builds the link when this is the first lease
 * (tests pass a fake); later leases get the link that is there.
 */
export function leaseDeviceHelper(udid: string, create: () => DeviceHelperHandle = () => new RestartingHelperLink({ udid })): HelperLease {
    let entry = shared.get(udid);
    if (!entry) {
        entry = { link: create(), leases: 0 };
        shared.set(udid, entry);
    }
    const held = entry;
    held.leases += 1;
    let released: Promise<void> | undefined;
    return {
        link: held.link,
        release: () => released ??= (async () => {
            held.leases -= 1;
            if (held.leases > 0) return;
            if (shared.get(udid) === held) shared.delete(udid);
            await held.link.stop();
        })(),
    };
}

/** How many leases this process holds on the helper of `udid` (0 when there is none). */
export function deviceHelperLeases(udid: string): number {
    return shared.get(udid)?.leases ?? 0;
}
