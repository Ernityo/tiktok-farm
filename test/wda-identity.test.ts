import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { DeviceConnectionManager, parseSupervisorMessage, type DeviceConnectionStatus } from '../src/devices/connection-manager.js';
import { checkWdaTarget, serviceVerdict, wdaTargetProblem } from '../src/devices/verify-wda.js';
import {
    classifyWdaStatus,
    createLaunchMarker,
    identityCheckEnabled,
    listPortListeners,
    parseLsofListeners,
    portOwnershipProblem,
    statusLaunchMarker,
    wdaIdentityVerdict,
    type PortCheck,
} from '../src/devices/wda/identity.js';

const UDID = '00008020-00012DD93CD9002E';
const MARKER = `tiktok-farm:${UDID}:abc`;
const OWN_PID = 4242;
const statusBody = (upgradedAt?: string) => ({
    value: { ready: true, build: { time: 'x', productBundleIdentifier: 'com.example.wda', ...(upgradedAt ? { upgradedAt } : {}) } },
});
const ports = (wda: PortCheck['listeners'], mjpeg: PortCheck['listeners'] = [{ pid: OWN_PID, command: 'node' }]): PortCheck[] => [
    { port: 8310, setting: 'wdaLocalPort', listeners: wda },
    { port: 9310, setting: 'mjpegLocalPort', listeners: mjpeg },
];

test('the launch marker names the device and is fresh each launch', () => {
    assert.equal(createLaunchMarker(UDID, () => 'n1'), `tiktok-farm:${UDID}:n1`);
    assert.notEqual(createLaunchMarker(UDID), createLaunchMarker(UDID));
});

test('statusLaunchMarker reads build.upgradedAt from a WDA /status body', () => {
    assert.equal(statusLaunchMarker(statusBody(MARKER)), MARKER);
    assert.equal(statusLaunchMarker(statusBody()), undefined);
    assert.equal(statusLaunchMarker({ value: { build: { upgradedAt: 12 } } }), undefined);
    assert.equal(statusLaunchMarker('nope'), undefined);
});

test('classifyWdaStatus: our launch, a WDA launched by someone else, nothing answering', () => {
    assert.deepEqual(classifyWdaStatus(true, statusBody(MARKER), MARKER), { kind: 'verified' });
    assert.deepEqual(classifyWdaStatus(true, statusBody(), MARKER), { kind: 'foreign' }, 'unpatched/other WDA: no marker');
    assert.deepEqual(classifyWdaStatus(true, statusBody(`tiktok-farm:${UDID}:old`), MARKER),
        { kind: 'stale', marker: `tiktok-farm:${UDID}:old` }, 'this phone, an earlier launch: not ready, not a clash');
    assert.deepEqual(classifyWdaStatus(true, statusBody('tiktok-farm:OTHER:abc'), MARKER).kind, 'foreign', 'another phone');
    assert.deepEqual(classifyWdaStatus(true, statusBody('2024-01-01'), MARKER).kind, 'foreign', 'Appium\'s own upgrade timestamp');
    assert.deepEqual(classifyWdaStatus(false, undefined, MARKER), { kind: 'unreachable' });
    assert.deepEqual(classifyWdaStatus(true, undefined, MARKER), { kind: 'unreachable' }, 'not JSON');
});

test('parseLsofListeners reads -F pc output, one entry per process', () => {
    assert.deepEqual(parseLsofListeners('p123\ncnode\nf21\np456\nciproxy\nf3\nf4\np456\nciproxy\n'), [
        { pid: 123, command: 'node' },
        { pid: 456, command: 'iproxy' },
    ]);
    assert.deepEqual(parseLsofListeners(''), []);
});

test('listPortListeners: listeners, an empty port, and "can\'t tell"', async () => {
    let args: string[] = [];
    assert.deepEqual(await listPortListeners(8310, async (given) => { args = given; return { code: 0, stdout: 'p9\ncnode\n' }; }),
        [{ pid: 9, command: 'node' }]);
    assert.deepEqual(args, ['-nP', '-iTCP:8310', '-sTCP:LISTEN', '-F', 'pc']);
    assert.deepEqual(await listPortListeners(8310, async () => ({ code: 1, stdout: '' })), []);
    assert.equal(await listPortListeners(8310, async () => { throw new Error('spawn lsof ENOENT'); }), undefined);
    assert.equal(await listPortListeners(8310, async () => ({ code: 2, stdout: '' })), undefined);
});

test('portOwnershipProblem: ours, someone else\'s, free, unknown', () => {
    const check = (listeners: PortCheck['listeners']): PortCheck => ({ port: 8310, setting: 'wdaLocalPort', listeners });
    assert.equal(portOwnershipProblem(check([{ pid: OWN_PID, command: 'node' }]), OWN_PID), undefined);
    assert.equal(portOwnershipProblem(check([]), OWN_PID), undefined);
    assert.equal(portOwnershipProblem(check(undefined), OWN_PID), undefined);
    assert.equal(
        portOwnershipProblem(check([{ pid: OWN_PID, command: 'node' }, { pid: 777, command: 'iproxy' }]), OWN_PID),
        'Port 8310 is used by another process (pid 777, iproxy); quit it or change wdaLocalPort in devices.json',
    );
});

test('wdaIdentityVerdict: ready only for our verified WDA on ports we hold', () => {
    const verdict = (identity: Parameters<typeof wdaIdentityVerdict>[0]['identity'], checks: PortCheck[]) =>
        wdaIdentityVerdict({ udid: UDID, wdaPort: 8310, identity, ports: checks, ownPid: OWN_PID });
    const ours = [{ pid: OWN_PID, command: 'node' }];

    assert.deepEqual(verdict({ kind: 'verified' }, ports(ours)), { state: 'ready', message: 'WDA is ready' });
    // Port held by someone else (e.g. another project forwarding its phone's WDA to 127.0.0.1:8310).
    const clash = verdict({ kind: 'verified' }, ports([...ours, { pid: 555, command: 'node' }]));
    assert.equal(clash.state, 'error');
    assert.match((clash as { message: string }).message, /Port 8310 is used by another process \(pid 555, node\).*wdaLocalPort/);
    // The MJPEG port too.
    const mjpeg = verdict({ kind: 'verified' }, ports(ours, [{ pid: 556, command: 'Python' }]));
    assert.match((mjpeg as { message: string }).message, /Port 9310 .*pid 556, Python.*mjpegLocalPort/);
    // Wrong device: answers, but without our launch marker.
    const foreign = verdict({ kind: 'foreign' }, ports(ours));
    assert.equal(foreign.state, 'error');
    assert.match((foreign as { message: string }).message, /did not launch on 00008020-00012DD93CD9002E \(no launch marker\)/);
    // A port clash explains a foreign WDA better, so it wins.
    assert.match((verdict({ kind: 'foreign' }, ports([{ pid: 555, command: 'node' }])) as { message: string }).message, /pid 555/);
    // lsof unavailable: the marker alone decides.
    assert.equal(verdict({ kind: 'verified' }, ports(undefined, undefined)).state, 'ready');
    assert.equal(verdict({ kind: 'foreign' }, ports(undefined, undefined)).state, 'error');
    // Ports not rechecked this round (between the 30 s lsof checks).
    assert.equal(verdict({ kind: 'verified' }, []).state, 'ready');
    assert.deepEqual(verdict({ kind: 'unreachable' }, []), { state: 'waiting' });
    assert.deepEqual(verdict({ kind: 'stale', marker: 'tiktok-farm:x:old' }, ports(ours)), { state: 'waiting' });
});

test('WDA_IDENTITY_CHECK=off is the only way to skip the check', () => {
    assert.equal(identityCheckEnabled({}), true);
    assert.equal(identityCheckEnabled({ WDA_IDENTITY_CHECK: 'on' }), true);
    assert.equal(identityCheckEnabled({ WDA_IDENTITY_CHECK: 'off' }), false);
    assert.equal(identityCheckEnabled({ WDA_IDENTITY_CHECK: '0' }), false);
});

const readyStatus = (extra: Partial<DeviceConnectionStatus> = {}): DeviceConnectionStatus => ({
    udid: UDID, physical: 'connected', wda: 'ready', appium: 'ready', managed: true,
    message: 'WDA is ready', retryCount: 0, updatedAt: '', wdaLaunchMarker: MARKER, ...extra,
});
const URL_8310 = 'http://127.0.0.1:8310';

test('serviceVerdict: the client needs wda-service to report the phone ready and verified', () => {
    assert.deepEqual(serviceVerdict(UDID, URL_8310, { kind: 'status', status: readyStatus() }), { marker: MARKER });
    const problem = (answer: Parameters<typeof serviceVerdict>[2]) => (serviceVerdict(UDID, URL_8310, answer) as { problem: string }).problem;
    assert.match(problem({ kind: 'unavailable', error: 'connect ENOENT' }), /WDA service is not answering \(connect ENOENT\).*wda:service/);
    assert.match(problem({ kind: 'status', status: undefined }), /does not supervise/);
    assert.match(problem({ kind: 'status', status: readyStatus({ wda: 'error', message: 'Port 8310 is used by another process (pid 1)', wdaLaunchMarker: undefined }) }),
        /not ready \(error\): Port 8310 is used by another process/);
    assert.match(problem({ kind: 'status', status: readyStatus({ wdaLaunchMarker: undefined }) }), /restart the WDA service/,
        'an old service that reports ready without verifying');
});

test('wdaTargetProblem: the WDA at the URL must carry the verified marker', () => {
    const check = (ok: boolean, body: unknown) => wdaTargetProblem({ udid: UDID, wdaUrl: URL_8310, marker: MARKER, wdaStatus: { ok, body } });
    assert.equal(check(true, statusBody(MARKER)), undefined);
    assert.match(check(true, statusBody())!, /not the one running on 00008020-00012DD93CD9002E \(no launch marker\)/);
    assert.match(check(false, undefined)!, /not answering/);
    assert.match(check(true, statusBody(`tiktok-farm:${UDID}:old`))!, /being restarted/);
});

test('checkWdaTarget asks the service once and /status once, and nothing else', async () => {
    const calls: string[] = [];
    const requestService = async (pathname: string) => {
        calls.push(`service ${pathname}`);
        return { statusCode: 200, body: JSON.stringify({ devices: [readyStatus()] }) };
    };
    const fetchFor = (body: unknown) => (async (url: string | URL | Request) => {
        calls.push(`wda ${String(url)}`);
        return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;

    assert.equal(await checkWdaTarget(UDID, URL_8310, { requestService, fetchImpl: fetchFor(statusBody(MARKER)), env: {} }), undefined);
    assert.deepEqual(calls, ['service /devices', `wda ${URL_8310}/status`]);

    assert.match((await checkWdaTarget(UDID, URL_8310, { requestService, fetchImpl: fetchFor(statusBody()), env: {} }))!, /not the one running/);

    calls.length = 0;
    const down = async () => { throw new Error('connect ENOENT .wda/wda-service.sock'); };
    assert.match((await checkWdaTarget(UDID, URL_8310, { requestService: down, fetchImpl: fetchFor(statusBody(MARKER)), env: {} }))!, /not answering/);
    assert.deepEqual(calls, [], 'no WDA request when the service can\'t vouch for the phone');

    assert.equal(await checkWdaTarget(UDID, URL_8310, { requestService: down, env: { WDA_IDENTITY_CHECK: 'off' } }), undefined);
});

test('parseSupervisorMessage keeps the launch marker', () => {
    assert.deepEqual(parseSupervisorMessage(`[wda-state] {"state":"ready","message":"WDA is ready","marker":"${MARKER}"}`),
        { state: 'ready', message: 'WDA is ready', marker: MARKER });
    assert.equal(parseSupervisorMessage('[wda-state] {"state":"ready","message":"x","marker":5}'), undefined);
});

function fakeSupervisor() {
    const stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
        stdout, stderr: new PassThrough(), exitCode: null as number | null, killed: false,
        kill() { child.killed = true; child.exitCode = 0; setImmediate(() => child.emit('exit', 0, null)); return true; },
    });
    return child;
}

test('DeviceConnectionManager: something answering on the port is not ready until the supervisor verifies it', async () => {
    const child = fakeSupervisor();
    const manager = new DeviceConnectionManager({
        loadDevices: async () => [{ name: 'XR', udid: UDID, wdaLocalPort: 8310, mjpegLocalPort: 9310, pluginData: {} }] as never,
        connectedUdids: async () => [UDID],
        endpointReady: async () => true, // e.g. another project's WDA forwarded to 8310
        spawnSupervisor: () => child as never,
        now: () => 0,
    });
    const say = async (line: string) => {
        child.stdout.write(`${line}\n`);
        await new Promise((resolve) => setImmediate(resolve));
        await manager.reconcile();
        return manager.status(UDID)!;
    };

    await manager.reconcile();
    assert.notEqual(manager.status(UDID)!.wda, 'ready');

    const clash = await say('[wda-state] {"state":"error","message":"Port 8310 is used by another process (pid 555, node); quit it or change wdaLocalPort in devices.json"}');
    assert.equal(clash.wda, 'error');
    assert.match(clash.message, /pid 555/);
    assert.equal(clash.wdaLaunchMarker, undefined);

    const ready = await say(`[wda-state] {"state":"ready","message":"WDA is ready","marker":"${MARKER}"}`);
    assert.equal(ready.wda, 'ready');
    assert.equal(ready.wdaLaunchMarker, MARKER);

    const lost = await say('[wda-state] {"state":"error","message":"Port 8310 answers with a WDA that this service did not launch"}');
    assert.equal(lost.wda, 'error');
    assert.equal(lost.wdaLaunchMarker, undefined, 'the marker goes away with ready');
    await manager.close();
});
