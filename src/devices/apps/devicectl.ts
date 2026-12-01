// App launch / activate / terminate / state over CoreDevice (`xcrun devicectl`), no WebDriverAgent.
// The only devicectl code: the CoreDevice HID phone and the BLE phone both open and close apps here
// (hands/coredevice-hands.ts, ble/ble-hands.ts). Commands are built by pure functions (tested) and run
// by an injectable runner (execFile, no shell).
//
// devicectl's --json-output shapes are not documented, so the parsers walk the JSON looking for the fields
// they need (bundleIdentifier + url for apps, processIdentifier + executable for processes).

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AppState, RemoteDeviceError } from '../phone.js';

export interface DevicectlCommand {
    command: 'xcrun';
    args: string[];
}

/** Runs one devicectl command; `stdout` is its JSON document (the real runner reads it from a file). */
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

/**
 * Installed apps filtered to one bundle id, as JSON (gives the app's bundle URL on the phone).
 * --include-default-apps: Settings, Safari and the other built-in apps are listed too.
 */
export function appInfoCommand(udid: string, bundleId: string): DevicectlCommand {
    checkBundleId(bundleId);
    return {
        command: 'xcrun',
        args: ['devicectl', 'device', 'info', 'apps', '--device', udid, '--include-default-apps', '--bundle-id', bundleId, '--json-output', '-'],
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

/** Pids of the processes whose executable sits directly in the app bundle at `appUrl` (not its extensions). */
export function pidsForApp(listing: unknown, appUrl: string): number[] {
    const bundle = normalizePath(appUrl).replace(/\/?$/, '/');
    const pids: number[] = [];
    walk(listing, (object) => {
        const pid = object.processIdentifier;
        if (typeof pid !== 'number' || typeof object.executable !== 'string') return;
        const executable = normalizePath(object.executable);
        if (executable.startsWith(bundle) && !executable.slice(bundle.length).includes('/')) pids.push(pid);
    });
    return pids;
}

/** A file URL or path as a plain path without /private (iOS reports both /var and /private/var). */
function normalizePath(location: string): string {
    let value = location;
    if (value.startsWith('file://')) {
        try {
            value = decodeURIComponent(new URL(value).pathname);
        } catch {
            value = value.slice('file://'.length);
        }
    }
    return value.replace(/^\/private\//, '/');
}

/**
 * Checks a devicectl JSON document and returns its `result`. Throws with devicectl's own message when the
 * document has an `error`, says it failed, has no result, or the process failed (`failure`).
 */
export function devicectlResult(document: Record<string, unknown> | undefined, failure?: Error): Record<string, unknown> {
    const error = document?.error as { userInfo?: Record<string, { string?: string }> } | undefined;
    const outcome = (document?.info as { outcome?: string } | undefined)?.outcome;
    if (error || failure || outcome === 'failed' || !document?.result) {
        const info = error?.userInfo ?? {};
        const described = [info.NSLocalizedDescription?.string, info.NSLocalizedFailureReason?.string].filter(Boolean).join(' ');
        // Keep stderr too: "Failed to allocate RSD device" (withRsdRecovery) is only printed there.
        const stderr = failure?.message ?? '';
        const message = [described, stderr && !described.includes(stderr) ? stderr : ''].filter(Boolean).join(' | ') || 'devicectl returned no result';
        throw new RemoteDeviceError(`devicectl: ${message}`);
    }
    return document.result as Record<string, unknown>;
}

/**
 * The real runner: `xcrun <args> --json-output <tmp file> -q`, no shell. devicectl writes the JSON document
 * (with `error` on failure) even when it exits non-zero, so errors carry devicectl's own message.
 */
export function devicectlRunner({ timeoutMs = 60_000 }: { timeoutMs?: number } = {}): DevicectlRunner {
    return async (command) => {
        const directory = await mkdtemp(path.join(tmpdir(), 'devicectl-'));
        const output = path.join(directory, 'out.json');
        // The command builders ask for JSON on stdout ('--json-output', '-'); the file is safer (no other text mixed in).
        const args = command.args.filter((arg, index, all) => !(arg === '--json-output' && all[index + 1] === '-') && !(arg === '-' && all[index - 1] === '--json-output'));
        try {
            const failure = await new Promise<Error | undefined>((resolve) => {
                execFile(command.command, [...args, '--json-output', output, '-q'], { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 }, (error, _stdout, stderr) => {
                    resolve(error ? new Error(String(stderr).trim() || error.message) : undefined);
                });
            });
            let text = '';
            let document: Record<string, unknown> | undefined;
            try {
                text = await readFile(output, 'utf8');
                document = JSON.parse(text) as Record<string, unknown>;
            } catch {
                document = undefined;
            }
            try {
                devicectlResult(document, failure);
            } catch (error) {
                // The RSD failure may sit deeper in the document (an underlying error): keep it visible for withRsdRecovery.
                const message = error instanceof Error ? error.message : String(error);
                if (RSD_ALLOCATE_ERROR.test(text) && !RSD_ALLOCATE_ERROR.test(message)) throw new RemoteDeviceError(`${message} (Failed to allocate RSD device)`);
                throw error;
            }
            return { stdout: text };
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    };
}

/** The real runner with its default timeout (60 s). */
export const runDevicectl: DevicectlRunner = devicectlRunner();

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

/** Kills a running app by bundle id another way (DVT process control); resolves true when it was running. */
export type AppKiller = (udid: string, bundleId: string) => Promise<boolean>;

/** The DVT fallback: src/devices/dvt/dvt_kill.py through pymobiledevice3's Python (native tunnel, not CoreDeviceService). */
export const dvtKillApp: AppKiller = (udid, bundleId) => new Promise((resolve, reject) => {
    const python = process.env.PYMOBILEDEVICE3_PYTHON ?? path.join(homedir(), '.local/share/uv/tools/pymobiledevice3/bin/python');
    const script = fileURLToPath(new URL('../dvt/dvt_kill.py', import.meta.url));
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

/** How long terminateApp waits for the app's process to be gone after signalling it. */
export const TERMINATE_WAIT_MS = 3_000;

export interface DevicectlAppsOptions {
    /** Tests: a fake devicectl. Default: the real one, with RSD recovery. */
    run?: DevicectlRunner;
    /** Another way to kill the app when devicectl fails. Default: the DVT kill with the real devicectl, none with a custom `run`. */
    fallbackKill?: AppKiller;
    terminateTimeoutMs?: number;
    sleep?: (ms: number) => Promise<void>;
}

/** App lifecycle on one phone over CoreDevice: what WdaHands does over WDA session routes. */
export class DevicectlApps {
    private readonly run: DevicectlRunner;
    private readonly fallbackKill: AppKiller | undefined;
    private readonly terminateTimeoutMs: number;
    private readonly sleep: (ms: number) => Promise<void>;
    /**
     * The app this object last brought to the front (launch / activate / openUrl), until it is terminated or
     * leftFront() is called (Home, lock). devicectl can't tell foreground from background, so appState uses this.
     */
    private frontApp: string | undefined;

    constructor(readonly udid: string, options: DevicectlAppsOptions = {}) {
        this.run = options.run ?? withRsdRecovery(runDevicectl);
        this.fallbackKill = options.fallbackKill ?? (options.run ? undefined : dvtKillApp);
        this.terminateTimeoutMs = options.terminateTimeoutMs ?? TERMINATE_DEVICECTL_MS;
        this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    }

    /** Cold start: terminates a running copy first. */
    async launchApp(bundleId: string): Promise<void> {
        await this.run(launchAppCommand(this.udid, bundleId, { terminateExisting: true }));
        this.frontApp = bundleId;
    }

    /** Brings the app to the front, launching it if it isn't running. */
    async activateApp(bundleId: string): Promise<void> {
        await this.run(launchAppCommand(this.udid, bundleId));
        this.frontApp = bundleId;
    }

    /**
     * Opens a URL (deep link) in `bundleId` (brought to the front, not restarted). Without a bundle id an
     * http(s) URL opens in Safari; other schemes need the app's bundle id (devicectl can't ask iOS which app
     * handles them).
     */
    async openUrl(url: string, options: { bundleId?: string } = {}): Promise<void> {
        if (!url) throw new RemoteDeviceError('A URL is required');
        let bundleId = options.bundleId;
        if (!bundleId) {
            if (!/^https?:/i.test(url)) throw new RemoteDeviceError('Opening this URL over CoreDevice needs the bundle id of the app that handles it');
            bundleId = 'com.apple.mobilesafari';
        }
        await this.run(launchAppCommand(this.udid, bundleId, { url }));
        this.frontApp = bundleId;
    }

    /** The front app left the front some other way (Home or the lock button was pressed). */
    leftFront(): void {
        this.frontApp = undefined;
    }

    /** Pids of the app's main process(es); undefined when the app is not installed. */
    async appPids(bundleId: string): Promise<number[] | undefined> {
        const apps = JSON.parse((await this.run(appInfoCommand(this.udid, bundleId))).stdout) as unknown;
        const appUrl = appUrlFromListing(apps, bundleId);
        if (!appUrl) return undefined;
        const processes = JSON.parse((await this.run(processesCommand(this.udid))).stdout) as unknown;
        return pidsForApp(processes, appUrl);
    }

    /** Pids of the app's main process(es) ([] when not running or not installed). */
    async runningPids(bundleId: string): Promise<number[]> {
        return (await this.appPids(bundleId)) ?? [];
    }

    /**
     * What devicectl can tell: unknown (not installed), notRunning, or running. It can't see foreground vs
     * background, so a running app is runningForeground when this object brought it to the front last and
     * nothing (leftFront, terminate) has moved it since, else runningBackground. An app the user or a tap
     * opened reads as background.
     */
    async appState(bundleId: string): Promise<AppState> {
        const pids = await this.appPids(bundleId);
        if (pids === undefined) return AppState.unknown;
        if (!pids.length) return AppState.notRunning;
        return this.frontApp === bundleId ? AppState.runningForeground : AppState.runningBackground;
    }

    /**
     * Closes the app: SIGTERMs its process(es) and waits until they are gone. False when it wasn't running.
     * With a fallback kill, a devicectl error, a hang past terminateTimeoutMs or a process that stays is
     * answered by killing the app over DVT instead.
     */
    async terminateApp(bundleId: string): Promise<boolean> {
        checkBundleId(bundleId);
        if (this.frontApp === bundleId) this.frontApp = undefined;
        let abandoned = false;
        const viaDevicectl = async () => {
            const pids = await this.appPids(bundleId);
            if (!pids?.length) return false;
            for (const pid of pids) {
                try {
                    await this.run(terminateProcessCommand(this.udid, pid));
                } catch (error) {
                    // It may have exited on its own in between.
                    if (!/no such process/i.test(error instanceof Error ? error.message : String(error))) throw error;
                }
            }
            for (let waited = 0; waited < TERMINATE_WAIT_MS && !abandoned; waited += 250) {
                if (!(await this.appPids(bundleId))?.length) return true;
                await this.sleep(250);
            }
            throw new RemoteDeviceError(`${bundleId} is still running after terminating it`);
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
            abandoned = true;
            console.warn(`[devicectl] closing ${bundleId} failed (${error instanceof Error ? error.message.slice(0, 160) : String(error)}); killing it over DVT`);
            return this.fallbackKill(this.udid, bundleId);
        } finally {
            if (timer) clearTimeout(timer);
        }
    }
}
