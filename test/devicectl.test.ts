import assert from 'node:assert/strict';
import test from 'node:test';

import {
    appInfoCommand, appUrlFromListing, DevicectlApps, launchAppCommand, pidsForApp, processesCommand, terminateProcessCommand,
    type DevicectlCommand,
} from '../src/devices/devicectl.js';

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
        'devicectl', 'device', 'info', 'apps', '--device', udid, '--bundle-id', 'com.burbn.instagram', '--json-output', '-',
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
    assert.deepEqual(pidsForApp(processes, appUrl), [812, 813]);
});

test('DevicectlApps.terminateApp terminates every pid of the app and reports whether it ran', async () => {
    const ran: DevicectlCommand[] = [];
    const runner = async (command: DevicectlCommand) => {
        ran.push(command);
        if (command.args.includes('apps')) return { stdout: JSON.stringify(apps) };
        if (command.args.includes('processes')) return { stdout: JSON.stringify(processes) };
        return { stdout: '' };
    };
    const control = new DevicectlApps(udid, runner);
    assert.equal(await control.terminateApp('com.zhiliaoapp.musically'), true);
    assert.deepEqual(ran.filter((c) => c.args.includes('terminate')).map((c) => c.args.at(-1)), ['812', '813']);
    ran.length = 0;
    assert.equal(await control.terminateApp('com.not.installed'), false);
    assert.equal(ran.length, 1, 'no process listing when the app is not installed');
    await control.launchApp('com.zhiliaoapp.musically');
    await control.activateApp('com.zhiliaoapp.musically');
    assert.deepEqual(ran.slice(1).map((c) => c.args.includes('--terminate-existing')), [true, false]);
});

test('withRsdRecovery restarts CoreDeviceService once on "Failed to allocate RSD device", other errors pass through', async () => {
    const { withRsdRecovery } = await import('../src/devices/devicectl.js');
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
    const { DevicectlApps } = await import('../src/devices/devicectl.js');
    const kills: string[] = [];
    const killer = async (udid: string, bundleId: string) => { kills.push(`${udid} ${bundleId}`); return true; };
    const failing = new DevicectlApps('U1', async () => { throw new Error('Command failed: timed out'); }, killer);
    assert.equal(await failing.terminateApp('com.example.app'), true);
    const hanging = new DevicectlApps('U2', () => new Promise(() => undefined), killer, 50);
    assert.equal(await hanging.terminateApp('com.example.app'), true);
    assert.deepEqual(kills, ['U1 com.example.app', 'U2 com.example.app']);
    const noFallback = new DevicectlApps('U3', async () => { throw new Error('boom'); });
    await assert.rejects(noFallback.terminateApp('com.example.app'), /boom/);
});
