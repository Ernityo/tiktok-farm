import type { DeviceConnectionStatus } from './connection-manager.js';
import { classifyWdaStatus, fetchWdaStatus, identityCheckEnabled } from './wda/identity.js';
import { requestWdaService, type WdaServiceRequester } from './wda-service-client.js';
import type { WdaServiceDevicesResponse } from './wda-service-protocol.js';

/**
 * The client half of the WDA identity check (wda/identity.ts has the
 * supervisor half). Before a session first touches a phone it asks
 * wda-service whether that phone's WDA is ready and verified, then reads the
 * WDA's /status at the URL it is about to use and checks it carries the same
 * launch marker. One service request and one /status per session.
 */

/** 503 when it reaches the dashboard API: the phone is there, its WDA is not usable yet. */
export class WdaIdentityError extends Error {
    readonly statusCode = 503;
}

export type ServiceAnswer =
    | { kind: 'status'; status: DeviceConnectionStatus | undefined }
    | { kind: 'unavailable'; error: string };

/** What wda-service says about `udid`: the verified launch marker, or why the phone can't be used. */
export function serviceVerdict(udid: string, wdaUrl: string, service: ServiceAnswer): { marker: string } | { problem: string } {
    if (service.kind === 'unavailable') {
        return {
            problem: `Can't confirm which phone the WDA at ${wdaUrl} belongs to: the WDA service is not answering `
                + `(${service.error}). Start it with npm run wda:service`,
        };
    }
    const status = service.status;
    if (!status) return { problem: `The WDA service does not supervise ${udid}; is it registered and enabled in devices.json?` };
    if (status.controlBackend && status.controlBackend !== 'wda') {
        return { problem: `${udid} has no WDA: it is driven over ${status.controlBackend === 'coredevice' ? 'CoreDevice' : status.controlBackend} ("controlBackend" in devices.json)` };
    }
    if (status.wda !== 'ready') return { problem: `WDA for ${udid} is not ready (${status.wda}): ${status.message}` };
    if (!status.wdaLaunchMarker) {
        return { problem: `The WDA service reports ${udid} ready without verifying it (a service started before the identity check, or WDA_IDENTITY_CHECK=off there); restart the WDA service` };
    }
    return { marker: status.wdaLaunchMarker };
}

/** Why the WDA answering at `wdaUrl` is not the one verified for `udid`, or undefined when it is. */
export function wdaTargetProblem(input: {
    udid: string;
    wdaUrl: string;
    marker: string;
    wdaStatus: { ok: boolean; body: unknown };
}): string | undefined {
    const { udid, wdaUrl } = input;
    const identity = classifyWdaStatus(input.wdaStatus.ok, input.wdaStatus.body, input.marker);
    if (identity.kind === 'unreachable') return `WDA at ${wdaUrl} is not answering`;
    if (identity.kind === 'stale') return `WDA on ${udid} is being restarted; try again in a moment`;
    if (identity.kind === 'foreign') {
        return `WDA at ${wdaUrl} is not the one running on ${udid} `
            + `(${identity.marker ? `launch marker ${identity.marker}` : 'no launch marker'}); `
            + 'another WDA may be forwarded to this port. Quit it or change wdaLocalPort in devices.json';
    }
    return;
}

export interface VerifyWdaOptions {
    requestService?: WdaServiceRequester;
    fetchImpl?: typeof fetch;
    env?: NodeJS.ProcessEnv;
}

async function askService(udid: string, requestService: WdaServiceRequester): Promise<ServiceAnswer> {
    try {
        const response = await requestService('/devices', { timeoutMs: 2_000 });
        if (response.statusCode < 200 || response.statusCode >= 300) {
            return { kind: 'unavailable', error: `status ${response.statusCode}` };
        }
        const body = JSON.parse(response.body) as WdaServiceDevicesResponse;
        return { kind: 'status', status: body.devices.find((entry) => entry.udid === udid) };
    } catch (error) {
        return { kind: 'unavailable', error: error instanceof Error ? error.message : String(error) };
    }
}

/** The problem with using `wdaUrl` for `udid` right now, or undefined when it is safe. */
export async function checkWdaTarget(udid: string, wdaUrl: string, options: VerifyWdaOptions = {}): Promise<string | undefined> {
    if (!identityCheckEnabled(options.env)) return;
    const verdict = serviceVerdict(udid, wdaUrl, await askService(udid, options.requestService ?? requestWdaService));
    if ('problem' in verdict) return verdict.problem;
    const wdaStatus = await fetchWdaStatus(wdaUrl, options.fetchImpl);
    return wdaTargetProblem({ udid, wdaUrl, marker: verdict.marker, wdaStatus });
}

/** Throws a WdaIdentityError unless `wdaUrl` is the verified WDA of `udid`. */
export async function verifyWdaTarget(udid: string, wdaUrl: string, options: VerifyWdaOptions = {}): Promise<void> {
    const problem = await checkWdaTarget(udid, wdaUrl, options);
    if (problem) throw new WdaIdentityError(problem);
}
