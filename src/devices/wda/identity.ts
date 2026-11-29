import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';

/**
 * How tiktok-farm knows that the WDA answering on a phone's Mac port is the
 * one it launched on that phone, and not another project's WDA that happens
 * to sit on the same port.
 *
 * 1. Launch marker. Every time the supervisor (wda/start.ts) launches WDA it
 *    passes a fresh `UPGRADE_TIMESTAMP=tiktok-farm:<udid>:<random>` to
 *    xcodebuild. WDA's own scheme hands that variable to the runner, and WDA
 *    echoes it back in `GET /status` as `value.build.upgradedAt`. A WDA we did
 *    not launch for this phone cannot know the marker. No WDA rebuild needed.
 * 2. Port owner. The supervisor binds the Mac ports itself (the USB forward
 *    lives in its own process), so any other process listening on them, seen
 *    with `lsof`, is a clash. This is also the only check the MJPEG port can
 *    get: the video stream carries no identity.
 */

/** Set `WDA_IDENTITY_CHECK=off` to fall back to "anything answering /status is ready". */
export function identityCheckEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return !/^(off|0|false|no)$/i.test(env.WDA_IDENTITY_CHECK ?? '');
}

export function createLaunchMarker(udid: string, random: () => string = randomUUID): string {
    return `tiktok-farm:${udid}:${random()}`;
}

/** The launch marker a WDA `/status` body carries, if any. */
export function statusLaunchMarker(body: unknown): string | undefined {
    if (!body || typeof body !== 'object') return;
    const value = (body as { value?: unknown }).value;
    if (!value || typeof value !== 'object') return;
    const build = (value as { build?: unknown }).build;
    if (!build || typeof build !== 'object') return;
    const marker = (build as { upgradedAt?: unknown }).upgradedAt;
    return typeof marker === 'string' && marker ? marker : undefined;
}

export type WdaIdentity =
    | { kind: 'verified' }
    /** Nothing usable answered: refused, timed out, non-2xx or not JSON. */
    | { kind: 'unreachable' }
    /**
     * This phone's WDA from an earlier launch (same `tiktok-farm:<udid>:`
     * prefix, other nonce): seen for a moment while xcodebuild replaces it.
     */
    | { kind: 'stale'; marker: string }
    /** A WDA answered, but not one launched for this phone. */
    | { kind: 'foreign'; marker?: string };

/** Compares a `/status` answer with the marker the supervisor launched WDA with. */
export function classifyWdaStatus(ok: boolean, body: unknown, expectedMarker: string): WdaIdentity {
    if (!ok || !body || typeof body !== 'object') return { kind: 'unreachable' };
    const marker = statusLaunchMarker(body);
    if (marker === expectedMarker) return { kind: 'verified' };
    if (!marker) return { kind: 'foreign' };
    const devicePrefix = expectedMarker.slice(0, expectedMarker.lastIndexOf(':') + 1);
    if (devicePrefix.startsWith('tiktok-farm:') && marker.startsWith(devicePrefix)) return { kind: 'stale', marker };
    return { kind: 'foreign', marker };
}

/** `GET <wdaUrl>/status` as { ok, body }; body is undefined when it isn't JSON. Never throws. */
export async function fetchWdaStatus(
    wdaUrl: string,
    fetchImpl: typeof fetch = fetch,
    timeoutMs = 2_000,
): Promise<{ ok: boolean; body: unknown }> {
    try {
        const response = await fetchImpl(`${wdaUrl.replace(/\/$/, '')}/status`, { signal: AbortSignal.timeout(timeoutMs) });
        if (!response.ok) return { ok: false, body: undefined };
        try {
            return { ok: true, body: await response.json() };
        } catch {
            return { ok: true, body: undefined };
        }
    } catch {
        return { ok: false, body: undefined };
    }
}

export interface PortListener {
    pid: number;
    command: string;
}

/** Parses `lsof -F pc` output: a `p<pid>` line followed by a `c<command>` line per process. */
export function parseLsofListeners(output: string): PortListener[] {
    const listeners: PortListener[] = [];
    let current: PortListener | undefined;
    for (const line of output.split(/\r?\n/)) {
        if (line.startsWith('p')) {
            const pid = Number.parseInt(line.slice(1), 10);
            current = Number.isSafeInteger(pid) && pid > 0 ? { pid, command: '' } : undefined;
            if (current && !listeners.some(({ pid: seen }) => seen === pid)) listeners.push(current);
        } else if (line.startsWith('c') && current) {
            current.command = line.slice(1);
        }
    }
    return listeners;
}

export type LsofRunner = (args: string[]) => Promise<{ code: number; stdout: string }>;

// macOS keeps lsof in /usr/sbin, which a service's PATH may lack.
const LSOF = existsSync('/usr/sbin/lsof') ? '/usr/sbin/lsof' : 'lsof';

const runLsof: LsofRunner = (args) => new Promise((resolve, reject) => {
    execFile(LSOF, args, { timeout: 5_000 }, (error, stdout) => {
        if (!error) return resolve({ code: 0, stdout });
        const code = (error as NodeJS.ErrnoException & { code?: unknown }).code;
        // lsof exits 1 when nothing matches; anything else (ENOENT, timeout) is "can't tell".
        if (typeof code === 'number') return resolve({ code, stdout });
        reject(error);
    });
});

/**
 * The processes listening on a TCP port (any address, IPv4 or IPv6), or
 * undefined when that can't be found out (lsof missing or failing). Only the
 * current user's processes are visible without root.
 */
export async function listPortListeners(port: number, run: LsofRunner = runLsof): Promise<PortListener[] | undefined> {
    try {
        const { code, stdout } = await run(['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-F', 'pc']);
        if (code === 0) return parseLsofListeners(stdout);
        if (code === 1 && !stdout.trim()) return [];
        return;
    } catch {
        return;
    }
}

export interface PortCheck {
    port: number;
    /** devices.json field to change, named in the message. */
    setting: 'wdaLocalPort' | 'mjpegLocalPort';
    /** undefined: couldn't tell (not treated as a clash). */
    listeners: PortListener[] | undefined;
}

function describeListeners(listeners: PortListener[]): string {
    return listeners.map(({ pid, command }) => `pid ${pid}${command ? `, ${command}` : ''}`).join('; ');
}

/**
 * Why a port isn't ours, or undefined when it is (or can't be told). `ownPid`
 * is the supervisor that holds the USB forward; an empty port is fine too
 * (that is what the supervisor wants to see before it binds).
 */
export function portOwnershipProblem(check: PortCheck, ownPid: number): string | undefined {
    if (!check.listeners) return;
    const others = check.listeners.filter(({ pid }) => pid !== ownPid);
    if (!others.length) return;
    return `Port ${check.port} is used by another process (${describeListeners(others)}); `
        + `quit it or change ${check.setting} in devices.json`;
}

export type WdaVerdict =
    | { state: 'ready'; message: string }
    | { state: 'error'; message: string }
    /** Not answering yet: the caller keeps its own "starting"/timeout logic. */
    | { state: 'waiting' };

/**
 * Whether the supervisor may report `ready` for its phone. Port clashes win
 * over everything (they also explain a foreign WDA); a foreign WDA is never
 * ready; an unknown port owner (lsof unavailable) doesn't block a verified WDA.
 */
export function wdaIdentityVerdict(input: {
    udid: string;
    wdaPort: number;
    identity: WdaIdentity;
    ports: PortCheck[];
    ownPid: number;
}): WdaVerdict {
    const clash = input.ports.map((check) => portOwnershipProblem(check, input.ownPid)).find(Boolean);
    if (clash) return { state: 'error', message: clash };
    if (input.identity.kind === 'foreign') {
        return {
            state: 'error',
            message: `Port ${input.wdaPort} answers with a WDA that this service did not launch on ${input.udid} `
                + `(${input.identity.marker ? `launch marker ${input.identity.marker}` : 'no launch marker'}); `
                + 'another WDA may be forwarded to this port. Quit it or change wdaLocalPort in devices.json',
        };
    }
    if (input.identity.kind === 'unreachable' || input.identity.kind === 'stale') return { state: 'waiting' };
    return { state: 'ready', message: 'WDA is ready' };
}
