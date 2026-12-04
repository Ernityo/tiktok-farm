import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// The border between brain and backends (docs/architecture.md, "Hands, eyes, brain").
// Brain code (the agent, the flows, the bench, the scheduler, the dashboard, the
// plugins) drives a phone through a Phone from openPhone: its eyes, its hands,
// the skills. It never names a backend (WDA, CoreDevice, BLE). So it may import
// from src/devices/ only the backend-neutral files listed here.
const SRC = fileURLToPath(new URL('../src/', import.meta.url));

/** Folders and files of brain code, relative to src/. */
const BRAIN_FOLDERS = ['agent', 'tiktok', 'instagram', 'facebook', 'bench', 'scheduler', 'api'];
const BRAIN_FILES = /^(plugin|[\w-]+-plugin)\.ts$/;

/** What brain code may import from src/devices/, with the reason. A name ending in / allows the folder. */
const ALLOWED: Record<string, string> = {
    'phone.ts': 'the Phone, Eyes and Hands interfaces, the shared types, and the format of an image (JPEG or PNG)',
    'open-phone.ts': 'the one factory (openPhone, wdaUrlsFor for the WDA_URL a task script gets, phoneNotReady)',
    'phone-pool.ts': 'one open Phone per udid for the dashboard and the MCP tools, and the plugin-facing remote',
    'gestures.ts': 'gesture plans that end in hands.perform',
    'skills/': 'typing, the on-screen keyboard reader, unlock, lock, one RemoteAction, OCR: brain skills built on eyes and hands',
    'humanize.ts': 'human taps and swipes as pointer actions',
    'swipe-profiles.ts': 'recorded swipe styles',
    'swipe-profile-data.ts': 'the data of the swipe styles',
    'coordinates.ts': 'coordinate profiles of the phones and apps',
    'registry.ts': 'devices.json',
    'secrets.ts': 'the passcode of a devices.json entry, for the environment of a task script',
    'eyes/last-frame.ts': 'the last frame store the dashboard reads',
    'eyes/capture-log.ts': 'the run folder\'s record of every capture, started and stopped by the agent session',
    'discovery.ts': 'which phones are plugged in',
    'require-wda.ts': 'the refusal of a WDA-only tool on another phone',
};

/** WDA-only tools that stay on WDA (plan decision 4), and status code. Each entry: file → the imports it may keep. */
const EXCEPTIONS: Record<string, { imports: string[]; why: string }> = {
    'agent/frame-check.ts': {
        imports: ['verify-wda.ts', 'wda/wda-client.ts'],
        why: 'agent:frame-check compares WDA /screenshot with WDA\'s MJPEG stream: a WDA-only tool',
    },
    'api/app.ts': {
        imports: ['registration.ts', 'wda-service-client.ts', 'connection-manager.ts', 'helper/device-helper-link.ts'],
        why: 'the registration wizard and the connection status: wda-service\'s state, and the lowest iOS CoreDevice control works on (a constant)',
    },
    'api/server.ts': {
        imports: ['registration.ts'],
        why: 'starts the WDA registration wizard\'s service',
    },
};
// src/tiktok/post.ts needs no exception: its WDA media import is a plain HTTP request to the URL from
// wdaUrlsFor, behind requireWdaBackend.

/** The package's own name: src/index.ts, which re-exports backend classes. Brain code imports files instead. */
const BARREL = '@git-agni/phone-farm-core';

async function sourceFiles(directory: string): Promise<string[]> {
    const entries = await readdir(directory, { withFileTypes: true });
    const files = await Promise.all(entries.map((entry) => {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) return sourceFiles(full);
        return Promise.resolve(entry.name.endsWith('.ts') ? [full] : []);
    }));
    return files.flat();
}

async function brainFiles(): Promise<string[]> {
    const top = (await readdir(SRC)).filter((name) => BRAIN_FILES.test(name)).map((name) => path.join(SRC, name));
    const nested = await Promise.all(BRAIN_FOLDERS.map((folder) => sourceFiles(path.join(SRC, folder))));
    return [...top, ...nested.flat()];
}

/** Every module a file imports or re-exports from (static and dynamic). */
function importsOf(source: string): string[] {
    const found: string[] = [];
    for (const match of source.matchAll(/\b(?:import|export)\b[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|\bimport\s*['"]([^'"]+)['"]/g)) {
        found.push(match[1] ?? match[2] ?? match[3]!);
    }
    return found;
}

function allowed(devicePath: string): boolean {
    return Object.keys(ALLOWED).some((entry) => entry.endsWith('/') ? devicePath.startsWith(entry) : devicePath === entry);
}

test('brain code imports only the backend-neutral files of src/devices', async () => {
    const offenders: string[] = [];
    const usedExceptions = new Set<string>();
    for (const file of await brainFiles()) {
        const relative = path.relative(SRC, file).split(path.sep).join('/');
        for (const specifier of importsOf(await readFile(file, 'utf8'))) {
            if (specifier === BARREL || specifier.startsWith(`${BARREL}/`)) {
                offenders.push(`${relative}: imports the package barrel ${specifier} (import the file instead)`);
                continue;
            }
            if (!specifier.startsWith('.')) continue;
            const target = path.relative(SRC, path.resolve(path.dirname(file), specifier)).split(path.sep).join('/').replace(/\.js$/, '.ts');
            if (target === 'index.ts') {
                offenders.push(`${relative}: imports src/index.ts (import the file instead)`);
                continue;
            }
            if (!target.startsWith('devices/')) continue;
            const devicePath = target.slice('devices/'.length);
            if (allowed(devicePath)) continue;
            if (EXCEPTIONS[relative]?.imports.includes(devicePath)) {
                usedExceptions.add(`${relative} → ${devicePath}`);
                continue;
            }
            offenders.push(`${relative}: imports src/devices/${devicePath}`);
        }
    }
    assert.deepEqual(offenders, []);
    // An exception nobody needs any more must be removed from the list.
    const listed = Object.entries(EXCEPTIONS).flatMap(([file, { imports }]) => imports.map((entry) => `${file} → ${entry}`));
    assert.deepEqual(listed.filter((entry) => !usedExceptions.has(entry)), []);
});

test('brain code never tests which backend class it holds', async () => {
    const offenders: string[] = [];
    for (const file of await brainFiles()) {
        const relative = path.relative(SRC, file).split(path.sep).join('/');
        const lines = (await readFile(file, 'utf8')).split('\n');
        lines.forEach((line, index) => {
            if (/^\s*(\/\/|\*|\/\*)/.test(line)) return; // comments may mention them
            if (/\binstanceof\s+\w*(RemoteControl|Hands|Eyes)\b|\b(Wda|CoreDevice|Ble|Registry)RemoteControl\b|\bphoneControlFor\w*\(|\bPhoneControl\b/.test(line)) {
                offenders.push(`${relative}:${index + 1}: ${line.trim()}`);
            }
        });
    }
    assert.deepEqual(offenders, []);
});

test('src/devices imports nothing from the apps or the agent', async () => {
    const offenders: string[] = [];
    // WDA-only or bench-only tools that live in src/devices and may reach out.
    const TOOLS: Record<string, string[]> = {
        'devices/registration.ts': ['tiktok/actions.ts'], // the WDA registration wizard checks the TikTok accounts
        'devices/ble/tap-check.ts': ['bench/feed-order.ts'], // seededRandom
        'devices/ble/gain-probe.ts': ['bench/feed-order.ts'],
        'devices/ble/cursor-check.ts': ['bench/feed-order.ts'],
        'devices/ble/move-check.ts': ['bench/feed-order.ts'],
    };
    for (const file of await sourceFiles(path.join(SRC, 'devices'))) {
        const relative = path.relative(SRC, file).split(path.sep).join('/');
        for (const specifier of importsOf(await readFile(file, 'utf8'))) {
            if (!specifier.startsWith('.')) continue;
            const target = path.relative(SRC, path.resolve(path.dirname(file), specifier)).split(path.sep).join('/').replace(/\.js$/, '.ts');
            if (!BRAIN_FOLDERS.some((folder) => target.startsWith(`${folder}/`))) continue;
            if (TOOLS[relative]?.includes(target)) continue;
            offenders.push(`${relative}: imports src/${target}`);
        }
    }
    assert.deepEqual(offenders, []);
});

test('the old control classes, their factory and the fake MJPEG stream are gone from src', async () => {
    // Step 8 of docs/hands-eyes-brain-plan.md deleted them. The only reader of WDA's raw MJPEG stream is the
    // registration wizard (WdaClient.mjpegStream); `captureSource` is only the old devices.json name of `eyes`.
    const GONE = /\b\w*RemoteControl\b|\bPhoneControl\w*\b|\bphoneControlFor\w*\b|\bgetMjpegStream\b|\bCAPTURE_SOURCE\b|\bDVT_SCREENSHOTS\b/;
    const CAPTURE_SOURCE_READERS = ['devices/registry.ts', 'types.ts'];
    const MJPEG_STREAM_READERS = ['devices/wda/wda-client.ts', 'devices/registration.ts'];
    const offenders: string[] = [];
    for (const file of await sourceFiles(SRC)) {
        const relative = path.relative(SRC, file).split(path.sep).join('/');
        const lines = (await readFile(file, 'utf8')).split('\n');
        lines.forEach((line, index) => {
            const code = /^\s*(\/\/|\*|\/\*)/.test(line) ? '' : line;
            if (GONE.test(line)
                || (/\bcaptureSource\b/.test(line) && !CAPTURE_SOURCE_READERS.includes(relative))
                || (/\bmjpegStream\(/.test(code) && !MJPEG_STREAM_READERS.includes(relative))) {
                offenders.push(`${relative}:${index + 1}: ${line.trim()}`);
            }
        });
    }
    assert.deepEqual(offenders, []);
    for (const gone of ['phone-control.ts', 'phone-control-factory.ts', 'registry-remote.ts', 'wda-remote.ts', 'screen-capture.ts', 'ble/ble-remote.ts', 'coredevice/coredevice-remote.ts']) {
        await assert.rejects(readFile(path.join(SRC, 'devices', gone)), `src/devices/${gone} is back`);
    }
});
