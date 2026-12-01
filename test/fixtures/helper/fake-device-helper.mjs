// Stands in for src/devices/helper/device_helper.py in test/device-helper-link.test.ts.
// argv[2] picks a behaviour:
//   normal | old-ios | no-ready | die-in-setup | hang | die-on-touch | pieces | no-capture | stuck-app
// It speaks the helper's protocol: one JSON line per reply; a screenshot reply says "bytes": N and
// the N raw bytes follow its newline. It also checks that requests come one at a time.
import { createInterface } from 'node:readline';

const mode = process.argv[2] ?? 'normal';
const status = (fields) => process.stderr.write(`${JSON.stringify(fields)}\n`);
const reply = (fields) => process.stdout.write(`${JSON.stringify(fields)}\n`);
const version = mode === 'old-ios' ? '26.4' : '27.2.1';
const PNG = { dvt: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0a, 0x00, 0xff, 0x0a]), coredevice: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0a, 0x7b, 0x7d, 0x0a, 0x01]) };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (mode === 'die-in-setup') {
    status({ event: 'fatal', error: 'OSError: no tunnel to the phone' });
    process.exit(1);
}
process.stderr.write('pymobiledevice3 INFO some log line\n');
if (mode !== 'no-ready') status({ event: 'ready', setupMs: 12, productVersion: version });

const open = new Set();
let busy = false;
let overlaps = 0;

async function handle(request) {
    const { id, cmd } = request;
    process.stdout.write('not json\n');
    reply({ id: 9999, ok: true, stray: true });
    switch (cmd) {
        case 'ping':
            await sleep(15); // long enough for a second request to arrive, were it sent early
            return reply({ id, ok: true, pong: true, overlaps });
        case 'info': return reply({ id, ok: true, udid: 'FAKE', productVersion: version, productType: 'iPhone14,6', buildVersion: 'X', touchServiceId: open.has('touch') ? 257 : null, display: { pointSize: [375, 667], pointScale: 2 }, open: [...open] });
        case 'screenshot': {
            const service = request.service ?? 'dvt';
            if (service === 'coredevice' && mode === 'no-capture') {
                return reply({ id, ok: false, error: 'InvalidServiceError: the device does not offer com.apple.coredevice.screencaptureservice' });
            }
            open.add(service === 'coredevice' ? 'capture' : 'dvt');
            const png = PNG[service];
            const header = Buffer.from(`${JSON.stringify({ id, ok: true, bytes: png.length, format: 'png', service, deviceMs: 3.5 })}\n`);
            if (mode !== 'pieces') return process.stdout.write(Buffer.concat([header, png]));
            // The reply in small pieces: the header cut in two, the bytes cut in two, the last piece glued to a stray line.
            const pieces = [header.subarray(0, 7), header.subarray(7), png.subarray(0, 3), Buffer.concat([png.subarray(3), Buffer.from('not json either\n')])];
            for (const piece of pieces) {
                process.stdout.write(piece);
                await sleep(5);
            }
            return undefined;
        }
        case 'lockstate':
            if (mode === 'hang') return undefined; // never answers
            open.add('lockstate');
            return reply({ id, ok: true, locked: true });
        case 'button':
            open.add('buttons');
            return reply({ id, ok: true, usagePage: 12, usageCode: 64, echo: request });
        case 'touch':
            if (mode === 'die-on-touch') {
                status({ event: 'error', error: 'ConnectionResetError: the phone went away' });
                process.exit(3);
            }
            open.add('touch');
            return reply({ id, ok: true, sentMs: request.frames.map((f) => f.t + 0.5), lateMs: 0.5, durationMs: request.frames.at(-1).t });
        case 'kill':
            open.add('dvt');
            if (mode === 'stuck-app') return reply({ id, ok: true, pid: 77, killed: false, running: true });
            return reply({ id, ok: true, pid: request.bundleId === 'com.example.running' ? 77 : 0, killed: request.bundleId === 'com.example.running', running: false });
        case 'open':
            for (const channel of request.channels) open.add(channel);
            return reply({ id, ok: true, open: [...open] });
        case 'release':
            for (const channel of request.channels) open.delete(channel);
            return reply({ id, ok: true, open: [...open] });
        default: return reply({ id, ok: false, error: `unknown cmd '${cmd}'` });
    }
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
    if (busy) overlaps += 1;
    busy = true;
    handle(JSON.parse(line)).finally(() => { busy = false; });
});
rl.on('close', () => process.exit(0));
