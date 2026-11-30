// Stands in for src/devices/coredevice/hid_helper.py in test/coredevice-hid-link.test.ts.
// argv[2] picks a behaviour: normal | old-ios | no-ready | die-in-setup | reverse | hang | die-on-touch
import { createInterface } from 'node:readline';

const mode = process.argv[2] ?? 'normal';
const status = (fields) => process.stderr.write(`${JSON.stringify(fields)}\n`);
const reply = (fields) => process.stdout.write(`${JSON.stringify(fields)}\n`);
const version = mode === 'old-ios' ? '26.4' : '27.2.1';

if (mode === 'die-in-setup') {
    status({ event: 'fatal', error: 'OSError: no tunnel to the phone' });
    process.exit(1);
}
process.stderr.write('pymobiledevice3 INFO some log line\n');
if (mode !== 'no-ready') status({ event: 'ready', setupMs: 12, productVersion: version });

let held;
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
    const request = JSON.parse(line);
    const { id, cmd } = request;
    if (mode === 'reverse') {
        // Hold the first request and answer it after the second, so replies come out of order.
        if (!held) { held = request; return; }
        reply({ id, ok: true, pong: true, which: 'second' });
        reply({ id: held.id, ok: true, pong: true, which: 'first' });
        held = undefined;
        return;
    }
    process.stdout.write('not json\n');
    reply({ id: 9999, ok: true, stray: true });
    switch (cmd) {
        case 'ping': return reply({ id, ok: true, pong: true });
        case 'info': return reply({ id, ok: true, udid: 'FAKE', productVersion: version, productType: 'iPhone14,6', buildVersion: 'X', touchServiceId: 257, display: { pointSize: [375, 667] } });
        case 'screenshot': return reply({ id, ok: true, png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]).toString('base64') });
        case 'lockstate':
            if (mode === 'hang') return; // never answers
            return reply({ id, ok: true, locked: true });
        case 'button': return reply({ id, ok: true, usagePage: 12, usageCode: 64, echo: request });
        case 'touch':
            if (mode === 'die-on-touch') {
                status({ event: 'error', error: 'ConnectionResetError: the phone went away' });
                process.exit(3);
            }
            return reply({ id, ok: true, sentMs: request.frames.map((f) => f.t + 0.5), lateMs: 0.5, durationMs: request.frames.at(-1).t });
        default: return reply({ id, ok: false, error: `unknown cmd '${cmd}'` });
    }
});
rl.on('close', () => process.exit(0));
