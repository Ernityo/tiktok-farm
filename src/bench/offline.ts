// npm run bench:offline [-- --verified-only] [--app tiktok|instagram|facebook] [--json <file>]
//
// Runs the farm's detectors on the bench screens (test/bench-screens/) and
// compares them with the labels (src/bench/compare.ts). Prints a table per
// app and every mismatch. Exits 1 only when a verified screen fails: the
// unverified ones are prefilled guesses waiting for a person to check them.

import { writeFile } from 'node:fs/promises';

import { formatReport, runOffline } from './compare.js';
import { BENCH_APPS, loadManifest, type BenchApp } from './screens.js';

function option(name: string): string | undefined {
    const index = process.argv.indexOf(name);
    return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<void> {
    const app = option('--app');
    if (app && !(BENCH_APPS as readonly string[]).includes(app)) throw new Error(`--app must be one of ${BENCH_APPS.join(', ')}`);
    const manifest = await loadManifest();
    const screens = manifest.screens.filter((entry) => !app || entry.app === (app as BenchApp));
    const report = await runOffline(screens, { verifiedOnly: process.argv.includes('--verified-only') });
    console.log(formatReport(report));
    const json = option('--json');
    if (json) {
        await writeFile(json, `${JSON.stringify(report, null, 2)}\n`);
        console.log(`Results written to ${json}`);
    }
    if (report.verifiedFailures) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
    main().catch((error: unknown) => {
        console.error(error instanceof Error ? error.message : error);
        process.exit(1);
    });
}
