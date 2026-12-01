import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { discoverConnectedDeviceUdids } from './discovery.js';
import type { ControlBackend } from './phone-control.js';
import { activeDevices, controlBackendOf, loadRegisteredDevices, type RegisteredDevice } from './registry.js';

export type DeviceConnectionPhase = 'disconnected' | 'connecting' | 'unlock-required' | 'ready' | 'error';

export interface DeviceConnectionStatus {
    udid: string;
    physical: 'connected' | 'disconnected';
    wda: DeviceConnectionPhase;
    managed: boolean;
    message: string;
    retryCount: number;
    updatedAt: string;
    /**
     * Set only while `wda` is 'ready': the launch marker the supervisor
     * verified the WDA against (it is also in the WDA's own /status as
     * build.upgradedAt). Clients compare the two before their first touch;
     * see verify-wda.ts.
     */
    wdaLaunchMarker?: string;
    /**
     * Set when the phone is not driven through WDA ('coredevice' or 'ble'): no WDA is
     * launched for it, and `wda` then only says whether it can be driven
     * ('ready' while it is plugged in).
     */
    controlBackend?: ControlBackend;
}

/** The message a plugged-in CoreDevice phone shows instead of a WDA state. */
export const COREDEVICE_READY_MESSAGE = 'Connected over USB; driven through CoreDevice (no WDA)';

/** The message a plugged-in BLE phone shows instead of a WDA state. */
export const BLE_READY_MESSAGE = 'Connected over USB; driven by the BLE HID mouse (no WDA; unlock it by hand)';

/**
 * A phone that isn't on WDA: never launched, forwarded or health-checked
 * through WDA. CoreDevice phones are ready while plugged in (each control
 * process opens its own HID helper when it first touches the phone). BLE
 * phones too: USB carries their screen frames and app launches (devicectl),
 * the ESP32 mouse their touches.
 */
export function nonWdaConnectionPhase(backend: Exclude<ControlBackend, 'wda'>, attached: boolean): { wda: DeviceConnectionPhase; message: string } {
    if (!attached) return { wda: 'disconnected', message: 'Reconnect the USB cable' };
    return { wda: 'ready', message: backend === 'coredevice' ? COREDEVICE_READY_MESSAGE : BLE_READY_MESSAGE };
}

export interface DeviceConnections {
    start(): Promise<void>;
    close(): Promise<void>;
    status(udid: string): DeviceConnectionStatus | undefined;
    statuses(): DeviceConnectionStatus[];
    reconnect(udid: string): Promise<DeviceConnectionStatus | undefined>;
}

interface SupervisorMessage {
    state: DeviceConnectionPhase;
    message: string;
    marker?: string;
}

interface RuntimeState {
    device: RegisteredDevice;
    status: DeviceConnectionStatus;
    child?: ChildProcess;
    /** Ports the running child was launched with; a change relaunches WDA. */
    childPorts?: string;
    outputBuffer: string;
    retryAt: number;
    /** What the supervisor last said: only its `ready` counts as verified. */
    supervisor?: SupervisorMessage;
}

interface ManagerOptions {
    loadDevices?: () => Promise<RegisteredDevice[]>;
    connectedUdids?: () => Promise<string[]>;
    spawnSupervisor?: (device: RegisteredDevice) => ChildProcess;
    endpointReady?: (url: string) => Promise<boolean>;
    pollIntervalMs?: number;
    now?: () => number;
}

const supervisorPrefix = '[wda-state] ';

export function parseSupervisorMessage(line: string): SupervisorMessage | undefined {
    const marker = line.indexOf(supervisorPrefix);
    if (marker < 0) return;
    try {
        const value = JSON.parse(line.slice(marker + supervisorPrefix.length)) as Partial<SupervisorMessage>;
        if (!['disconnected', 'connecting', 'unlock-required', 'ready', 'error'].includes(value.state ?? '')) return;
        if (typeof value.message !== 'string') return;
        if (value.marker !== undefined && typeof value.marker !== 'string') return;
        return value as SupervisorMessage;
    } catch {
        return;
    }
}

async function defaultEndpointReady(url: string): Promise<boolean> {
    try {
        const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
        return response.ok;
    } catch {
        return false;
    }
}

function portSignature(device: RegisteredDevice): string {
    return [device.wdaLocalPort, device.mjpegLocalPort, device.wdaRemotePort, device.mjpegRemotePort].join(':');
}

function defaultSpawnSupervisor(device: RegisteredDevice): ChildProcess {
    const script = fileURLToPath(new URL('./wda/start.ts', import.meta.url));
    return spawn(process.execPath, ['--env-file-if-exists=.env', '--env-file-if-exists=.env.devices', '--import', 'tsx', script], {
        cwd: process.cwd(),
        env: {
            ...process.env,
            IOS_UDID: device.udid,
            WDA_LOCAL_PORT: String(device.wdaLocalPort ?? Number(process.env.WDA_LOCAL_PORT ?? 8100)),
            MJPEG_LOCAL_PORT: String(device.mjpegLocalPort ?? Number(process.env.MJPEG_LOCAL_PORT ?? 9100)),
            WDA_REMOTE_PORT: String(device.wdaRemotePort ?? Number(process.env.WDA_REMOTE_PORT ?? 8100)),
            MJPEG_REMOTE_PORT: String(device.mjpegRemotePort ?? Number(process.env.MJPEG_REMOTE_PORT ?? 9100)),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
}

export class DeviceConnectionManager implements DeviceConnections {
    private readonly loadDevices: () => Promise<RegisteredDevice[]>;
    private readonly connectedUdids: () => Promise<string[]>;
    private readonly spawnSupervisor: (device: RegisteredDevice) => ChildProcess;
    private readonly endpointReady: (url: string) => Promise<boolean>;
    private readonly pollIntervalMs: number;
    private readonly now: () => number;
    private readonly runtimes = new Map<string, RuntimeState>();
    private timer?: NodeJS.Timeout;
    private running = false;
    private closing = false;

    constructor(options: ManagerOptions = {}) {
        this.loadDevices = options.loadDevices ?? loadRegisteredDevices;
        this.connectedUdids = options.connectedUdids ?? discoverConnectedDeviceUdids;
        this.spawnSupervisor = options.spawnSupervisor ?? defaultSpawnSupervisor;
        this.endpointReady = options.endpointReady ?? defaultEndpointReady;
        this.pollIntervalMs = options.pollIntervalMs ?? 2_000;
        this.now = options.now ?? Date.now;
    }

    async start(): Promise<void> {
        if (this.timer) return;
        await this.reconcile();
        let lastReconcileError = '';
        this.timer = setInterval(() => void this.reconcile().catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            if (message === lastReconcileError) return;
            lastReconcileError = message;
            console.error(error);
        }), this.pollIntervalMs);
    }

    status(udid: string): DeviceConnectionStatus | undefined {
        const value = this.runtimes.get(udid)?.status;
        return value ? { ...value } : undefined;
    }

    statuses(): DeviceConnectionStatus[] {
        return Array.from(this.runtimes.values(), ({ status }) => ({ ...status }));
    }

    async reconcile(): Promise<void> {
        if (this.running || this.closing) return;
        this.running = true;
        try {
            const [allDevices, connected] = await Promise.all([this.loadDevices(), this.connectedUdids()]);
            // Disabled devices are supervised exactly like unregistered ones:
            // their WDA child is stopped and their runtime forgotten.
            // CoreDevice and BLE phones stay listed but never get a WDA.
            const devices = activeDevices(allDevices);
            const registered = new Set(devices.map(({ udid }) => udid));
            for (const [udid, runtime] of this.runtimes) {
                if (!registered.has(udid)) {
                    await this.stopChild(runtime);
                    this.runtimes.delete(udid);
                }
            }
            const attached = new Set(connected);
            await Promise.all(devices.map(async (device) => {
                const runtime = this.runtimes.get(device.udid) ?? this.createRuntime(device);
                runtime.device = device;
                const backend = controlBackendOf(device);
                if (backend !== 'wda') {
                    // No WDA for this phone: stop one left from before a backend switch.
                    if (runtime.child) await this.stopChild(runtime);
                    runtime.status.physical = attached.has(device.udid) ? 'connected' : 'disconnected';
                    runtime.status.controlBackend = backend;
                    const phase = nonWdaConnectionPhase(backend, attached.has(device.udid));
                    this.update(runtime, phase.wda, phase.message);
                    return;
                }
                delete runtime.status.controlBackend;
                if (runtime.child && runtime.childPorts !== portSignature(device)) {
                    await this.stopChild(runtime);
                    runtime.retryAt = 0;
                }
                runtime.status.physical = attached.has(device.udid) ? 'connected' : 'disconnected';
                if (!runtime.child && this.now() >= runtime.retryAt) this.startChild(runtime);
                const wdaPort = device.wdaLocalPort ?? Number(process.env.WDA_LOCAL_PORT ?? 8100);
                const answering = attached.has(device.udid)
                    && await this.endpointReady(`http://127.0.0.1:${wdaPort}/status`);
                // Something answering on the port is not enough: only the
                // supervisor knows whether it is the WDA it launched on this
                // phone (launch marker + port owner, wda/identity.ts).
                const verified = runtime.child !== undefined && runtime.supervisor?.state === 'ready';
                if (answering && verified) {
                    this.update(runtime, 'ready', runtime.supervisor!.message, runtime.supervisor!.marker);
                } else if (!attached.has(device.udid)) this.update(runtime, 'disconnected', 'Reconnect the USB cable');
                else if (answering && runtime.supervisor && runtime.supervisor.state !== 'ready') {
                    this.update(runtime, runtime.supervisor.state, runtime.supervisor.message);
                } else if (runtime.status.wda === 'ready' || runtime.status.wda === 'disconnected') {
                    this.update(runtime, 'connecting', 'Starting WDA');
                }
            }));
        } finally {
            this.running = false;
        }
    }

    async reconnect(udid: string): Promise<DeviceConnectionStatus | undefined> {
        const runtime = this.runtimes.get(udid);
        if (!runtime) return;
        if (controlBackendOf(runtime.device) !== 'wda') return this.status(udid); // nothing to restart
        await this.stopChild(runtime);
        runtime.status.retryCount = 0;
        runtime.retryAt = 0;
        this.update(runtime, runtime.status.physical === 'connected' ? 'connecting' : 'disconnected',
            runtime.status.physical === 'connected' ? 'Restarting WDA' : 'Reconnect the USB cable');
        this.startChild(runtime);
        return this.status(udid);
    }

    async close(): Promise<void> {
        this.closing = true;
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
        await Promise.all(Array.from(this.runtimes.values(), (runtime) => this.stopChild(runtime)));
    }

    private createRuntime(device: RegisteredDevice): RuntimeState {
        const now = new Date(this.now()).toISOString();
        const runtime: RuntimeState = {
            device,
            outputBuffer: '',
            retryAt: 0,
            status: {
                udid: device.udid,
                physical: 'disconnected',
                wda: 'disconnected',
                managed: true,
                message: 'Checking USB connection',
                retryCount: 0,
                updatedAt: now,
            },
        };
        this.runtimes.set(device.udid, runtime);
        return runtime;
    }

    private update(runtime: RuntimeState, wda: DeviceConnectionPhase, message: string, marker?: string): void {
        const wdaLaunchMarker = wda === 'ready' ? marker : undefined;
        if (runtime.status.wda === wda && runtime.status.message === message
            && runtime.status.wdaLaunchMarker === wdaLaunchMarker) return;
        const { wdaLaunchMarker: _previous, ...rest } = runtime.status;
        runtime.status = {
            ...rest,
            wda,
            message,
            updatedAt: new Date(this.now()).toISOString(),
            ...(wdaLaunchMarker ? { wdaLaunchMarker } : {}),
        };
    }

    private startChild(runtime: RuntimeState): void {
        if (runtime.child || this.closing || controlBackendOf(runtime.device) !== 'wda') return;
        try {
            const child = this.spawnSupervisor(runtime.device);
            runtime.child = child;
            runtime.childPorts = portSignature(runtime.device);
            runtime.outputBuffer = '';
            runtime.supervisor = undefined;
            this.update(runtime, runtime.status.physical === 'connected' ? 'connecting' : 'disconnected',
                runtime.status.physical === 'connected' ? 'Starting WDA' : 'Waiting for the USB cable');
            const consume = (chunk: Buffer | string) => this.consumeOutput(runtime, chunk.toString());
            child.stdout?.on('data', consume);
            child.stderr?.on('data', consume);
            child.once('error', (error) => this.update(runtime, 'error', error.message));
            child.once('exit', (code, signal) => {
                if (runtime.child !== child) return;
                runtime.child = undefined;
                runtime.supervisor = undefined;
                if (this.closing) return;
                runtime.status.retryCount += 1;
                const seconds = [2, 5, 10, 30][Math.min(runtime.status.retryCount - 1, 3)]!;
                runtime.retryAt = this.now() + seconds * 1_000;
                this.update(runtime, runtime.status.physical === 'connected' ? 'error' : 'disconnected',
                    runtime.status.physical === 'connected'
                        ? `WDA supervisor exited ${signal ? `after ${signal}` : `with code ${code ?? 'unknown'}`}; retrying in ${seconds}s`
                        : 'Reconnect the USB cable');
            });
        } catch (error) {
            runtime.status.retryCount += 1;
            runtime.retryAt = this.now() + 2_000;
            this.update(runtime, 'error', error instanceof Error ? error.message : String(error));
        }
    }

    private consumeOutput(runtime: RuntimeState, output: string): void {
        runtime.outputBuffer += output;
        const lines = runtime.outputBuffer.split(/\r?\n/);
        runtime.outputBuffer = lines.pop() ?? '';
        for (const line of lines) {
            const state = parseSupervisorMessage(line);
            if (!state) continue;
            if (state.state === 'error') runtime.status.retryCount += 1;
            if (state.state === 'ready') runtime.status.retryCount = 0;
            runtime.supervisor = state;
            this.update(runtime, state.state, state.message, state.marker);
        }
    }

    private async stopChild(runtime: RuntimeState): Promise<void> {
        const child = runtime.child;
        runtime.child = undefined;
        runtime.supervisor = undefined;
        if (!child || child.exitCode !== null || child.killed) return;
        child.kill('SIGTERM');
        await Promise.race([
            new Promise<void>((resolve) => child.once('exit', () => resolve())),
            new Promise<void>((resolve) => { setTimeout(resolve, 5_000).unref(); }),
        ]);
        if (child.exitCode === null) child.kill('SIGKILL');
    }
}
