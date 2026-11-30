// Print the ESP32 BLE HID link telemetry a few times, then exit. Never moves the mouse.
//
//   npm run ble:ping -- /dev/cu.usbserial-0001 [count]
//   BLE_SERIAL_PORT=/dev/cu.usbserial-0001 npm run ble:ping
//
// The port is opened with DTR on and RTS off (no ESP32 reset), see serial-link.ts.

import { setTimeout as delay } from 'node:timers/promises';

import { openBleSerialLink, type BlePong } from './serial-link.js';

function describe(pong: BlePong): string {
    return [
        `connected=${Number(pong.connected)}`,
        `encrypted=${Number(pong.encrypted)}`,
        `mouse_sub=${Number(pong.mouseSub)}`,
        `kb_sub=${Number(pong.kbSub)}`,
        `conn_interval=${pong.connIntervalMs}ms`,
        `notify_retries=${pong.notifyRetries}`,
        `drops=${pong.drops}`,
        `bonds=${pong.bonds}`,
        `advertising=${Number(pong.advertising)}`,
        `-> ${pong.ready ? 'READY (phone accepts mouse input)' : 'not ready'}`,
    ].join(' ');
}

async function main(): Promise<void> {
    const path = process.argv[2] ?? process.env.BLE_SERIAL_PORT;
    const count = Math.max(1, Number.parseInt(process.argv[3] ?? '5', 10) || 5);
    const link = await openBleSerialLink(path);
    try {
        console.log(`serial ok on ${path}`);
        for (let i = 0; i < count; i += 1) {
            const started = performance.now();
            const pong = await link.ping();
            console.log(`#${i + 1} ${describe(pong)} (rtt ${(performance.now() - started).toFixed(1)} ms)`);
            if (i < count - 1) await delay(500);
        }
    } finally {
        await link.close({ release: false }); // telemetry only: send no HID report at all
    }
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
});
