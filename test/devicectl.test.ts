import assert from 'node:assert/strict';
import test from 'node:test';

import {
    appInfoCommand, appUrlFromListing, DevicectlApps, devicectlResult, launchAppCommand, pidsForApp, processesCommand, RSD_ALLOCATE_ERROR,
    terminateProcessCommand,
    type DevicectlCommand,
} from '../src/devices/apps/devicectl.js';
import { AppState } from '../src/devices/phone.js';

const udid = '00008030-00096C380238802E';

test('devicectl launch / activate / deep link / terminate commands', () => {
    assert.deepEqual(launchAppCommand(udid, 'com.zhiliaoapp.musically', { terminateExisting: true }).args, [
        'devicectl', 'device', 'process', 'launch', '--device', udid, '--terminate-existing', 'com.zhiliaoapp.musically',
    ]);
    assert.deepEqual(launchAppCommand(udid, 'com.zhiliaoapp.musically').args, [
        'devicectl', 'device', 'process', 'launch', '--device', udid, 'com.zhiliaoapp.musically',
    ], 'activate: no --terminate-existing');
    assert.deepEqual(launchAppCommand(udid, 'com.burbn.instagram', { url: 'instagram://reels' }).args.slice(-3), [
        '--payload-url', 'instagram://reels', 'com.burbn.instagram',
    ]);
    assert.deepEqual(appInfoCommand(udid, 'com.burbn.instagram').args, [
        'devicectl', 'device', 'info', 'apps', '--device', udid, '--include-default-apps', '--bundle-id', 'com.burbn.instagram', '--json-output', '-',
    ]);
    assert.deepEqual(processesCommand(udid).args, ['devicectl', 'device', 'info', 'processes', '--device', udid, '--json-output', '-']);
    assert.deepEqual(terminateProcessCommand(udid, 812).args, ['devicectl', 'device', 'process', 'terminate', '--device', udid, '--pid', '812']);
    assert.equal(launchAppCommand(udid, 'x.y').command, 'xcrun');
    assert.throws(() => launchAppCommand(udid, 'bad id; rm -rf'), /Not a bundle id/);
    assert.throws(() => terminateProcessCommand(udid, 0), /Not a process id/);
});

const appUrl = 'file:///private/var/containers/Bundle/Application/AAAA-1111/TikTok.app/';
const apps = { info: {}, result: { apps: [{ bundleIdentifier: 'com.zhiliaoapp.musically', name: 'TikTok', url: appUrl }] } };
const processes = {
    result: {
        runningProcesses: [
            { processIdentifier: 1, executable: 'file:///sbin/launchd' },
            { processIdentifier: 812, executable: 'file:///var/containers/Bundle/Application/AAAA-1111/TikTok.app/TikTok' },
            { processIdentifier: 813, executable: 'file:///private/var/containers/Bundle/Application/AAAA-1111/TikTok.app/PlugIns/Widget.appex/Widget' },
            { processIdentifier: 900, executable: 'file:///private/var/containers/Bundle/Application/BBBB/Other.app/Other' },
        ],
    },
};

test('app URL and pids are found in devicectl JSON (/var and /private/var are the same directory)', () => {
    assert.equal(appUrlFromListing(apps, 'com.zhiliaoapp.musically'), appUrl);
    assert.equal(appUrlFromListing(apps, 'com.other'), undefined);
    assert.deepEqual(pidsForApp(processes, appUrl), [812], 'the app process, not its extension');
    assert.deepEqual(pidsForApp(processes, appUrl.replace('/private/var/', '/var/').replace(/\/$/, '')), [812]);
});

test('DevicectlApps.terminateApp signals the app process (not its extensions), waits until it is gone, and reports whether it ran', async () => {
    const ran: DevicectlCommand[] = [];
    let listingsAfterSignal = 0;
    const gone = new Set<number>();
    const runner = async (command: DevicectlCommand) => {
        ran.push(command);
        if (command.args.includes('apps')) return { stdout: JSON.stringify(apps) };
        if (command.args.includes('processes')) {
            // The process is still listed once after the signal, then gone.
            if (gone.size) listingsAfterSignal += 1;
            const hidden = listingsAfterSignal >= 2 ? [...gone] : [];
            return { stdout: JSON.stringify({ result: { runningProcesses: processes.result.runningProcesses.filter((p) => !hidden.includes(p.processIdentifier)) } }) };
        }
        if (command.args.includes('terminate')) gone.add(Number(command.args.at(-1)));
        return { stdout: '' };
    };
    const sleeps: number[] = [];
    const control = new DevicectlApps(udid, { run: runner, sleep: async (ms) => { sleeps.push(ms); } });
    assert.equal(await control.terminateApp('com.zhiliaoapp.musically'), true);
    assert.deepEqual(ran.filter((c) => c.args.includes('terminate')).map((c) => c.args.at(-1)), ['812']);
    assert.deepEqual(sleeps, [250], 'polled until the process was gone');
    assert.equal(await control.terminateApp('com.zhiliaoapp.musically'), false, 'not running any more');
    ran.length = 0;
    assert.equal(await control.terminateApp('com.not.installed'), false);
    assert.equal(ran.length, 1, 'no process listing when the app is not installed');
    await control.launchApp('com.zhiliaoapp.musically');
    await control.activateApp('com.zhiliaoapp.musically');
    assert.deepEqual(ran.slice(1).map((c) => c.args.includes('--terminate-existing')), [true, false]);
});

test('terminateApp gives up when the process stays, and ignores "no such process"', async () => {
    const stuck = new DevicectlApps(udid, {
        run: async (command) => ({ stdout: command.args.includes('apps') ? JSON.stringify(apps) : command.args.includes('processes') ? JSON.stringify(processes) : '' }),
        sleep: async () => undefined,
    });
    await assert.rejects(stuck.terminateApp('com.zhiliaoapp.musically'), /still running after terminating it/);

    let signalled = false;
    const exited = new DevicectlApps(udid, {
        run: async (command) => {
            if (command.args.includes('apps')) return { stdout: JSON.stringify(apps) };
            if (command.args.includes('processes')) return { stdout: JSON.stringify(signalled ? { result: { runningProcesses: [] } } : processes) };
            signalled = true;
            throw new Error('devicectl: Failed to send signal 15. No such process; the process may have already terminated.');
        },
        sleep: async () => undefined,
    });
    assert.equal(await exited.terminateApp('com.zhiliaoapp.musically'), true);
});

test('appState: unknown when not installed, notRunning, background, foreground after this object opened it, background after leftFront', async () => {
    let running = false;
    const control = new DevicectlApps(udid, {
        run: async (command) => {
            if (command.args.includes('apps')) return { stdout: JSON.stringify(command.args.includes('com.zhiliaoapp.musically') ? apps : { result: { apps: [] } }) };
            if (command.args.includes('processes')) return { stdout: JSON.stringify(running ? processes : { result: { runningProcesses: [] } }) };
            running = true;
            return { stdout: '{}' };
        },
    });
    assert.equal(await control.appState('com.not.installed'), AppState.unknown);
    assert.equal(await control.appState('com.zhiliaoapp.musically'), AppState.notRunning);
    running = true;
    assert.equal(await control.appState('com.zhiliaoapp.musically'), AppState.runningBackground);
    await control.activateApp('com.zhiliaoapp.musically');
    assert.equal(await control.appState('com.zhiliaoapp.musically'), AppState.runningForeground);
    control.leftFront();
    assert.equal(await control.appState('com.zhiliaoapp.musically'), AppState.runningBackground);
    await control.activateApp('com.zhiliaoapp.musically');
    await control.openUrl('https://example.com/a');
    assert.equal(await control.appState('com.zhiliaoapp.musically'), AppState.runningBackground, 'Safari is in front now');
    await assert.rejects(control.openUrl('snssdk1233://x'), /bundle id/);
});

test('devicectl JSON: result on success, the localized message and stderr on failure', () => {
    assert.deepEqual(devicectlResult({ info: { outcome: 'success' }, result: { a: 1 } }), { a: 1 });
    assert.throws(() => devicectlResult({
        info: { outcome: 'failed' },
        error: { userInfo: { NSLocalizedDescription: { string: 'Failed to send signal 15 to process 999,999.' }, NSLocalizedFailureReason: { string: 'No such process; the process may have already terminated.' } } },
    }), /devicectl: Failed to send signal 15 .* No such process/);
    assert.throws(() => devicectlResult(undefined, new Error('xcrun: error: unable to find utility')), /unable to find utility/);
    assert.throws(() => devicectlResult(
        { info: { outcome: 'failed' }, error: { userInfo: { NSLocalizedDescription: { string: 'The operation failed.' } } } },
        new Error('ERROR: Failed to allocate RSD device.'),
    ), RSD_ALLOCATE_ERROR, 'stderr is kept, so the RSD recovery still sees it');
});

test('withRsdRecovery restarts CoreDeviceService once on "Failed to allocate RSD device", other errors pass through', async () => {
    const { withRsdRecovery } = await import('../src/devices/apps/devicectl.js');
    let calls = 0;
    let restarts = 0;
    const flaky = withRsdRecovery(async () => {
        calls += 1;
        if (calls === 1) throw new Error('xcrun devicectl ... failed: ERROR: Failed to allocate RSD device. (com.apple.mobiledevice error -402653181)');
        return { stdout: 'ok' };
    }, async () => { restarts += 1; });
    assert.deepEqual(await flaky({ command: 'xcrun', args: [] }), { stdout: 'ok' });
    assert.equal(calls, 2);
    assert.equal(restarts, 1);
    const broken = withRsdRecovery(async () => { throw new Error('app not installed'); }, async () => { restarts += 1; });
    await assert.rejects(broken({ command: 'xcrun', args: [] }), /app not installed/);
    assert.equal(restarts, 1, 'no restart for other errors');
});

test('terminateApp falls back to the DVT kill when devicectl fails or hangs', async () => {
    const { DevicectlApps } = await import('../src/devices/apps/devicectl.js');
    const kills: string[] = [];
    const killer = async (udid: string, bundleId: string) => { kills.push(`${udid} ${bundleId}`); return true; };
    const failing = new DevicectlApps('U1', { run: async () => { throw new Error('Command failed: timed out'); }, fallbackKill: killer });
    assert.equal(await failing.terminateApp('com.example.app'), true);
    const hanging = new DevicectlApps('U2', { run: () => new Promise(() => undefined), fallbackKill: killer, terminateTimeoutMs: 50 });
    assert.equal(await hanging.terminateApp('com.example.app'), true);
    assert.deepEqual(kills, ['U1 com.example.app', 'U2 com.example.app']);
    const noFallback = new DevicectlApps('U3', { run: async () => { throw new Error('boom'); } });
    await assert.rejects(noFallback.terminateApp('com.example.app'), /boom/);
});
