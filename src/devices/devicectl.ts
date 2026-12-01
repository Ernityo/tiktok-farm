// App launch / activate / terminate over CoreDevice (`xcrun devicectl`), no WebDriverAgent. BLE phones use
// this instead of WdaAppSession (docs/ble-backend.md). Commands are built by pure functions (tested) and run
// by an injectable runner (execFile, no shell).
//
// devicectl's --json-output shapes are not documented, so the parsers walk the JSON looking for the fields
// they need (bundleIdentifier + url for apps, processIdentifier + executable for processes).

import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface DevicectlCommand {
    command: 'xcrun';
    args: string[];
}

export type DevicectlRunner = (command: DevicectlCommand) => Promise<{ stdout: string }>;

const BUNDLE_ID = /^[A-Za-z0-9.-]+$/;

function checkBundleId(bundleId: string): void {
    if (!bundleId || !BUNDLE_ID.test(bundleId)) throw new Error(`Not a bundle id: ${JSON.stringify(bundleId)}`);
}

/**
 * Launch `bundleId`. `terminateExisting`: kill a running copy first (a cold start, like WDA's launchApp);
 * without it, a running app is brought to the front (activate). `url`: open it in the app (deep link).
 */
export function launchAppCommand(
    udid: string,
    bundleId: string,
    options: { terminateExisting?: boolean; url?: string } = {},
): DevicectlCommand {
    checkBundleId(bundleId);
    return {
        command: 'xcrun',
        args: [
            'devicectl', 'device', 'process', 'launch', '--device', udid,
            ...(options.terminateExisting ? ['--terminate-existing'] : []),
            ...(options.url !== undefined ? ['--payload-url', options.url] : []),
            bundleId,
        ],
    };
}

/** Installed apps filtered to one bundle id, as JSON on stdout (gives the app's bundle URL on the phone). */
export function appInfoCommand(udid: string, bundleId: string): DevicectlCommand {
    checkBundleId(bundleId);
    return {
        command: 'xcrun',
        args: ['devicectl', 'device', 'info', 'apps', '--device', udid, '--bundle-id', bundleId, '--json-output', '-'],
    };
}

/** Running processes, as JSON on stdout. */
export function processesCommand(udid: string): DevicectlCommand {
    return { command: 'xcrun', args: ['devicectl', 'device', 'info', 'processes', '--device', udid, '--json-output', '-'] };
}

/** Terminate one process by pid. */
export function terminateProcessCommand(udid: string, pid: number): DevicectlCommand {
    if (!Number.isInteger(pid) || pid <= 0) throw new Error(`Not a process id: ${pid}`);
    return { command: 'xcrun', args: ['devicectl', 'device', 'process', 'terminate', '--device', udid, '--pid', String(pid)] };
}

function walk(value: unknown, visit: (object: Record<string, unknown>) => void): void {
    if (Array.isArray(value)) value.forEach((item) => walk(item, visit));
    else if (value && typeof value === 'object') {
        visit(value as Record<string, unknown>);
        Object.values(value).forEach((item) => walk(item, visit));
    }
}

/** The app's bundle URL on the phone (file:///private/var/containers/Bundle/Application/<id>/X.app/), if listed. */
export function appUrlFromListing(listing: unknown, bundleId: string): string | undefined {
    let found: string | undefined;
    walk(listing, (object) => {
        if (found === undefined && object.bundleIdentifier === bundleId && typeof object.url === 'string') found = object.url;
    });
    return found;
}

/** Pids of the processes whose executable lives inside `appUrl`. */
export function pidsForApp(listing: unknown, appUrl: string): number[] {
    const prefix = normalizeUrl(appUrl);
    const pids: number[] = [];
    walk(listing, (object) => {
        const pid = object.processIdentifier;
        const executable = object.executable;
        if (typeof pid === 'number' && typeof executable === 'string' && normalizeUrl(executable).startsWith(prefix)) pids.push(pid);
    });
    return pids;
}

function normalizeUrl(url: string): string {
    // "/private/var" and "/var" are the same directory; listings use either.
    const path = url.replace(/^file:\/\//, '').replace(/^\/private\//, '/');
    return path.endsWith('/') || /\.app\//.test(path) ? path : `${path}/`;
}

/** Runs a devicectl command with execFile (no shell). */
export const runDevicectl: DevicectlRunner = (command) => new Promise((resolve, reject) => {
    execFile(command.command, command.args, { timeout: 60_000, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) reject(new Error(`${command.command} ${command.args.join(' ')} failed: ${(stderr || error.message).trim()}`));
        else resolve({ stdout });
    });
});

/** devicectl's "Failed to allocate RSD device": CoreDeviceService lost its tunnel to the phone (replugging doesn't help). */
export const RSD_ALLOCATE_ERROR = /Failed to allocate RSD device/i;

/** Restarts CoreDeviceService (launchd starts it again on the next devicectl call). */
const restartCoreDeviceService = (): Promise<void> => new Promise((resolve) => {
    execFile('pkill', ['CoreDeviceService'], () => setTimeout(resolve, 3000));
});

/**
 * Wraps a runner: on "Failed to allocate RSD device", restart CoreDeviceService and run the command once more.
 * Seen on the BLE phone after long sessions; without it, closing TikTok at the end of a run failed and left the
 * app open (2026-12-01).
 */
export function withRsdRecovery(run: DevicectlRunner, restart: () => Promise<void> = restartCoreDeviceService): DevicectlRunner {
    return async (command) => {
        try {
            return await run(command);
        } catch (error) {
            if (!RSD_ALLOCATE_ERROR.test(error instanceof Error ? error.message : String(error))) throw error;
            await restart();
            return run(command);
        }
    };
}

/** App lifecycle on one phone over CoreDevice: what WdaRemoteControl's launchApp/activateApp/terminateApp do over WDA. */
/** Kills a running app by bundle id another way (DVT process control); resolves true when it was running. */
export type AppKiller = (udid: string, bundleId: string) => Promise<boolean>;

/** The DVT fallback: src/devices/dvt/dvt_kill.py through pymobiledevice3's Python (native tunnel, not CoreDeviceService). */
export const dvtKillApp: AppKiller = (udid, bundleId) => new Promise((resolve, reject) => {
    const python = process.env.PYMOBILEDEVICE3_PYTHON ?? path.join(homedir(), '.local/share/uv/tools/pymobiledevice3/bin/python');
    const script = fileURLToPath(new URL('./dvt/dvt_kill.py', import.meta.url));
    execFile(python, ['-I', script, '--udid', udid, '--bundle', bundleId], { timeout: 45_000 }, (error, stdout, stderr) => {
        const line = stdout.trim().split('\n').at(-1) ?? '';
        try {
            const result = JSON.parse(line) as { pid?: number; running?: boolean };
            if (result.running) reject(new Error(`DVT kill: ${bundleId} is still running`));
            else resolve(Boolean(result.pid));
        } catch {
            reject(new Error(`DVT kill failed: ${(stderr || error?.message || line).trim().slice(-300)}`));
        }
    });
});

/** How long terminateApp gives devicectl before it falls back to the DVT kill. */
export const TERMINATE_DEVICECTL_MS = 25_000;

export class DevicectlApps {
    private readonly run: DevicectlRunner;
    private readonly fallbackKill: AppKiller | undefined;

    /** With the real devicectl (no `run` given) closing falls back to the DVT kill; with a custom runner only when
     * `fallbackKill` is passed (tests never reach the phone). */
    constructor(
        readonly udid: string,
        run?: DevicectlRunner,
        fallbackKill?: AppKiller,
        private readonly terminateTimeoutMs = TERMINATE_DEVICECTL_MS,
    ) {
        this.run = run ?? withRsdRecovery(runDevicectl);
        this.fallbackKill = fallbackKill ?? (run ? undefined : dvtKillApp);
    }

    /** Cold start: terminates a running copy first. */
    async launchApp(bundleId: string): Promise<void> {
        await this.run(launchAppCommand(this.udid, bundleId, { terminateExisting: true }));
    }

    /** Brings the app to the front, launching it if it isn't running. */
    async activateApp(bundleId: string): Promise<void> {
        await this.run(launchAppCommand(this.udid, bundleId));
    }

    /** Opens a URL (deep link) in the app. */
    async openUrl(bundleId: string, url: string): Promise<void> {
        await this.run(launchAppCommand(this.udid, bundleId, { url }));
    }

    /** Pids of the app's running processes ([] when not running or not installed). */
    async runningPids(bundleId: string): Promise<number[]> {
        const apps = JSON.parse((await this.run(appInfoCommand(this.udid, bundleId))).stdout) as unknown;
        const appUrl = appUrlFromListing(apps, bundleId);
        if (!appUrl) return [];
        const processes = JSON.parse((await this.run(processesCommand(this.udid))).stdout) as unknown;
        return pidsForApp(processes, appUrl);
    }

    /** Closes the app. False when it wasn't running (same contract as WdaRemoteControl.terminateApp). */
    async terminateApp(bundleId: string): Promise<boolean> {
        const viaDevicectl = async () => {
            const pids = await this.runningPids(bundleId);
            for (const pid of pids) await this.run(terminateProcessCommand(this.udid, pid));
            return pids.length > 0;
        };
        if (!this.fallbackKill) return viaDevicectl();
        // Closing the app must not hang on CoreDeviceService (seen: 60 s timeouts, then TikTok kept playing):
        // past terminateTimeoutMs or on any devicectl error, kill it over DVT instead.
        let timer: NodeJS.Timeout | undefined;
        try {
            return await Promise.race([
                viaDevicectl(),
                new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('devicectl timed out')), this.terminateTimeoutMs); }),
            ]);
        } catch (error) {
            console.warn(`[devicectl] closing ${bundleId} failed (${error instanceof Error ? error.message.slice(0, 160) : String(error)}); killing it over DVT`);
            return this.fallbackKill(this.udid, bundleId);
        } finally {
            if (timer) clearTimeout(timer);
        }
    }
}
