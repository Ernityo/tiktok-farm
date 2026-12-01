import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';

import type { DeviceAutomation, PluginProcessSpecification, TaskExecutionContext } from '../plugin.js';
import { discoverConnectedDevices, type Device } from '../devices/discovery.js';
import { loadRegisteredDevices, type RegisteredDevice } from '../devices/registry.js';
import { openPhone, phoneNotReady, wdaUrlsFor, type OpenPhoneOptions } from '../devices/open-phone.js';
import type { Phone } from '../devices/phone.js';
import { passcodeForDevice } from '../devices/secrets.js';
import { performAction } from '../devices/skills/actions.js';
import type { ExecutionRow } from '../database/schema.js';
import type { PluginRegistry } from '../registry.js';
import type { TaskExecutionResult } from '../types.js';
import type { SchedulerRepository } from './repository.js';

async function waitForDevice(execution: ExecutionRow, registered: RegisteredDevice, signal: AbortSignal): Promise<Device> {
    const { wdaUrl } = workerWdaUrls(registered);
    let lastProblem = 'device is offline';
    while (Date.now() <= execution.deadlineAt.getTime()) {
        if (signal.aborted) throw new Error('Execution stopped while waiting for the device');
        const device = (await discoverConnectedDevices()).find(({ udid }) => udid === execution.deviceUdid);
        // A WDA phone: ready and verified as this phone's WDA, not just "something answers on the port".
        // The other phones have no WDA: being plugged in is enough.
        const wdaProblem = device ? await phoneNotReady(registered, { wdaUrl }) : undefined;
        if (!device) lastProblem = 'device is offline';
        else if (wdaProblem) lastProblem = wdaProblem;
        else return device;
        await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
    throw new Error(`Execution window expired: ${lastProblem}`);
}

/**
 * Where this phone's WDA and MJPEG server answer, from its devices.json ports. The worker runs tasks for
 * several phones, so a WDA_URL in its own environment is not used.
 */
function workerWdaUrls(registered: RegisteredDevice): { wdaUrl: string; mjpegUrl: string } {
    const { WDA_URL: _wda, MJPEG_URL: _mjpeg, ...env } = process.env;
    return wdaUrlsFor(registered, env);
}

/**
 * What a plugin task gets to drive the phone in the worker (DeviceAutomation in plugin.ts): a small,
 * stable set of calls built on a Phone, whatever drives it. The phone is opened on first use (openPhone);
 * close() releases it (a CoreDevice phone's HID helper) once the task is over.
 */
export function deviceAutomation(
    registered: RegisteredDevice, passcode: string | undefined,
    open: (device: RegisteredDevice, options: OpenPhoneOptions) => Promise<Phone> = openPhone,
): DeviceAutomation & { close(): Promise<void> } {
    let opening: Promise<Phone> | undefined;
    // No app session is opened through this phone, so a WDA phone's stream settings are left alone.
    const phoneNow = (): Promise<Phone> => opening ??= open(registered, {
        ...(passcode ? { passcode } : {}),
        wda: { ...workerWdaUrls(registered), stream: 'off' },
    });
    return {
        close: async () => {
            const opened = opening;
            opening = undefined;
            await opened?.then((phone) => phone.close()).catch(() => undefined);
        },
        // On WDA these use the open session or a short-lived one without an app.
        activateApp: async (bundleId) => (await phoneNow()).hands.activateApp(bundleId),
        terminateApp: async (bundleId) => { await (await phoneNow()).hands.terminateApp(bundleId); },
        pause: (milliseconds, signal) => new Promise((resolve, reject) => {
            if (signal?.aborted) return reject(signal.reason);
            const onAbort = () => { clearTimeout(timer); reject(signal!.reason); };
            const timer = setTimeout(() => {
                signal?.removeEventListener('abort', onAbort);
                resolve();
            }, milliseconds);
            signal?.addEventListener('abort', onAbort, { once: true });
        }),
        screenshot: async () => (await phoneNow()).eyes.frame(),
        // Plugin taps/swipes stay exact; plugins that want variation can
        // randomize their own coordinates.
        tap: async (x, y) => performAction(await phoneNow(), { type: 'tap', x, y }),
        swipe: async (startX, startY, endX, endY, durationMs) =>
            performAction(await phoneNow(), { type: 'swipe', startX, startY, endX, endY, durationMs }),
    };
}

async function runPluginProcess(
    specification: PluginProcessSpecification,
    environment: NodeJS.ProcessEnv,
    signal: AbortSignal,
    onLines: (lines: string[]) => Promise<void>,
): Promise<TaskExecutionResult> {
    const child = spawn(process.execPath, [
        '--env-file-if-exists=.env', '--env-file-if-exists=.env.devices', '--import', 'tsx',
        specification.entrypoint, ...(specification.args ?? []),
    ], { cwd: process.cwd(), env: { ...environment, ...specification.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let pending: string[] = [];
    const append = (chunk: Buffer | string) => { pending.push(...chunk.toString().split(/\r?\n/).filter(Boolean)); };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const flush = async () => {
        if (!pending.length) return;
        const lines = pending;
        pending = [];
        await onLines(lines);
    };
    const timer = setInterval(() => void flush().catch(console.error), 3_000);
    let stopped = false;
    const stop = () => {
        stopped = true;
        if (child.exitCode === null && !child.killed) child.kill('SIGTERM');
    };
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    try {
        const result = await new Promise<TaskExecutionResult>((resolve) => {
            child.once('error', (error) => resolve({ exitCode: null, stopped, error: error.message }));
            child.once('exit', (exitCode, childSignal) => resolve({
                exitCode,
                stopped,
                ...(exitCode === 0 ? {} : {
                    error: childSignal ? `Plugin process stopped by ${childSignal}` : `Plugin process exited with ${exitCode}`,
                }),
            }));
        });
        await flush();
        return result;
    } finally {
        clearInterval(timer);
        signal.removeEventListener('abort', stop);
    }
}

export async function executeAutomation(
    repository: SchedulerRepository,
    plugins: PluginRegistry,
    execution: ExecutionRow,
    attempt: number,
    signal: AbortSignal,
): Promise<TaskExecutionResult> {
    const registered = (await loadRegisteredDevices()).find(({ udid }) => udid === execution.deviceUdid);
    if (!registered) return { exitCode: null, stopped: false, error: 'Device is not registered' };
    if (Date.now() > execution.deadlineAt.getTime()) {
        return { exitCode: null, stopped: false, error: 'Execution window expired before the worker claimed the task' };
    }
    const controller = new AbortController();
    const forwardAbort = () => controller.abort(signal.reason);
    if (signal.aborted) forwardAbort();
    signal.addEventListener('abort', forwardAbort, { once: true });
    const stopPoll = setInterval(() => void repository.stopRequested(execution.id).then((requested) => {
        if (requested) controller.abort(new Error('Stop requested'));
    }).catch(console.error), 1_000);
    let device: Device;
    try {
        device = await waitForDevice(execution, registered, controller.signal);
    } catch (error) {
        clearInterval(stopPoll);
        signal.removeEventListener('abort', forwardAbort);
        return { exitCode: null, stopped: controller.signal.aborted, error: error instanceof Error ? error.message : String(error) };
    }
    let automation: ReturnType<typeof deviceAutomation> | undefined;
    const workspaceDirectory = await mkdtemp(`${os.tmpdir()}/phone-farm-${execution.id}-`);
    const task = { pluginId: execution.pluginId, taskType: execution.taskType, taskVersion: execution.taskVersion, payload: execution.payload };
    try {
        const definition = plugins.task(task);
        const passcode = await passcodeForDevice(device.udid);
        automation = deviceAutomation(registered, passcode);
        const urls = workerWdaUrls(registered);
        const environment: NodeJS.ProcessEnv = {
            ...process.env,
            IOS_UDID: device.udid,
            // This phone's WDA and stream, for the plugin scripts (openPhone reads both from the environment).
            WDA_URL: urls.wdaUrl,
            MJPEG_URL: urls.mjpegUrl,
            WDA_REMOTE_PORT: String(registered.wdaRemotePort ?? Number(process.env.WDA_REMOTE_PORT ?? 8100)),
            ...(passcode ? { IOS_PASSCODE: passcode } : {}),
        };
        const context: TaskExecutionContext = {
            executionId: execution.id,
            attempt,
            workspaceDirectory,
            device,
            devicePluginData: registered.pluginData[execution.pluginId] ?? {},
            automation,
            assets: await repository.executionAssets(execution),
            signal: controller.signal,
            log: (line) => repository.appendLogs(execution.id, attempt, [line]),
            runProcess: (specification) => runPluginProcess(specification, environment, controller.signal, (lines) => repository.appendLogs(execution.id, attempt, lines)),
        };
        return await definition.execute(context, execution.payload);
    } catch (error) {
        return { exitCode: null, stopped: controller.signal.aborted, error: error instanceof Error ? error.message : String(error) };
    } finally {
        clearInterval(stopPoll);
        signal.removeEventListener('abort', forwardAbort);
        await automation?.close();
        await rm(workspaceDirectory, { recursive: true, force: true });
    }
}
