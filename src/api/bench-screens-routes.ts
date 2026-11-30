// The dashboard's Screens page API (docs/bench-screens.md): list the bench
// screens, serve their images, save label edits, confirm or reject a screen.
// Every write goes through saveManifest, which checks the whole manifest
// first and writes nothing when something is wrong.

import { readFile, unlink } from 'node:fs/promises';

import type { FastifyInstance } from 'fastify';

import {
    BENCH_DECISIONS, BENCH_DEVICES, BENCH_GESTURES, BENCH_SCREENS_DIR, canReplay, imagePath, KNOWN_SCREENS, loadManifest, ManifestError,
    parseEntry, saveManifest, today, withManifestLock, type BenchScreen,
} from '../bench/screens.js';
import { imageMimeType } from '../devices/screen-capture.js';

/** The labels the review page may change. Everything else (id, image, size, source) stays as it is. */
const LABELS = ['screen', 'controls', 'expect', 'next', 'note'] as const;
/**
 * Also editable, but not a label: "Computer test only" (`offlineOnly`) only says
 * whether replay mode may show the image, so changing it keeps a screen confirmed.
 * `false` or `null` clears it; the checks refuse that on an image that isn't phone size.
 */
const EDITABLE = [...LABELS, 'offlineOnly'] as const;
type Edits = Partial<Pick<BenchScreen, (typeof LABELS)[number]>> & { offlineOnly?: boolean | null };

function httpError(statusCode: number, message: string, problems?: string[]): Error & { statusCode: number; problems?: string[] } {
    return Object.assign(new Error(message), { statusCode, ...(problems ? { problems } : {}) });
}

/** The entry with the page's edits applied; a confirmed entry whose labels changed is unconfirmed again. */
function applyEdits(entry: BenchScreen, body: unknown): BenchScreen {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'Send the changed labels as a JSON object');
    const edits = body as Record<string, unknown>;
    const unknown = Object.keys(edits).filter((key) => !(EDITABLE as readonly string[]).includes(key));
    if (unknown.length) throw httpError(400, `These fields can't be changed here: ${unknown.join(', ')}`);
    const next: Record<string, unknown> = { ...entry };
    for (const key of EDITABLE) {
        if (!(key in edits)) continue;
        const value = edits[key];
        // An empty note or an empty set of links is the same as none.
        const empty = value === null || value === '' || (key === 'next' && value && typeof value === 'object' && !Object.keys(value).length);
        if (empty && (key === 'note' || key === 'next')) delete next[key];
        else if (key === 'offlineOnly' && (value === false || value === null)) delete next[key];
        else next[key] = value;
    }
    let updated: BenchScreen;
    try {
        updated = parseEntry(next);
    } catch (error) {
        if (error instanceof ManifestError) throw httpError(400, 'Some labels are not valid', error.problems.map((problem) => problem.replace(/^screens\.0\./, '')));
        throw error;
    }
    const changed = LABELS.some((key) => JSON.stringify(entry[key] ?? null) !== JSON.stringify(updated[key] ?? null));
    if (changed && updated.verified) delete updated.verified;
    return updated;
}

export function registerBenchScreenRoutes(app: FastifyInstance, options: { directory?: string } = {}): void {
    const directory = options.directory ?? BENCH_SCREENS_DIR;

    const load = async () => {
        try {
            return await loadManifest(directory);
        } catch (error) {
            if (error instanceof ManifestError) throw httpError(500, 'The bench screens manifest has problems; fix test/bench-screens/manifest.json', error.problems);
            throw error;
        }
    };

    const save = async (manifest: Awaited<ReturnType<typeof loadManifest>>) => {
        try {
            return await saveManifest(manifest, directory);
        } catch (error) {
            if (error instanceof ManifestError) throw httpError(400, 'Not saved: the change would break the manifest', error.problems);
            throw error;
        }
    };

    /** Runs a change on one entry under the manifest lock and saves it. */
    const change = (id: string, update: (entry: BenchScreen, manifest: Awaited<ReturnType<typeof loadManifest>>) => BenchScreen) =>
        withManifestLock(async () => {
            const manifest = await load();
            const index = manifest.screens.findIndex((entry) => entry.id === id);
            if (index < 0) throw httpError(404, `No screen called ${id}`);
            const updated = update(manifest.screens[index]!, manifest);
            manifest.screens[index] = updated;
            await save(manifest);
            return { ...updated, replay: canReplay(updated) };
        });

    app.get('/api/bench-screens', async (_request, reply) => {
        const manifest = await load();
        return reply.header('cache-control', 'no-store').send({
            devices: BENCH_DEVICES,
            decisions: BENCH_DECISIONS,
            gestures: BENCH_GESTURES,
            knownScreens: KNOWN_SCREENS,
            screens: manifest.screens.map((entry) => ({ ...entry, replay: canReplay(entry) })),
        });
    });

    app.get<{ Params: { id: string } }>('/api/bench-screens/:id/image', async (request, reply) => {
        const entry = (await load()).screens.find(({ id }) => id === request.params.id);
        if (!entry) return reply.code(404).send({ error: `No screen called ${request.params.id}` });
        // The manifest checks already keep the path inside the folder; checked again before reading.
        const file = imagePath(directory, entry.image);
        if (!file) return reply.code(404).send({ error: 'Image not found' });
        const image = await readFile(file);
        return reply.header('cache-control', 'no-cache').type(imageMimeType(image)).send(image);
    });

    app.put<{ Params: { id: string } }>('/api/bench-screens/:id', async (request) =>
        change(request.params.id, (entry) => applyEdits(entry, request.body)));

    app.post<{ Params: { id: string }; Body: { by?: string; edits?: Edits } | undefined }>('/api/bench-screens/:id/confirm', async (request) =>
        change(request.params.id, (entry) => {
            const body = request.body ?? {};
            const edited = body.edits ? applyEdits(entry, body.edits) : entry;
            const by = typeof body.by === 'string' && body.by.trim() ? body.by.trim().slice(0, 60) : 'user';
            return { ...edited, verified: { by, at: today() } };
        }));

    app.delete<{ Params: { id: string } }>('/api/bench-screens/:id', async (request, reply) => {
        await withManifestLock(async () => {
            const manifest = await load();
            const entry = manifest.screens.find(({ id }) => id === request.params.id);
            if (!entry) throw httpError(404, `No screen called ${request.params.id}`);
            manifest.screens = manifest.screens.filter((other) => other !== entry).map((other) => {
                // Links from other screens to this one go with it.
                const links = Object.entries(other.next ?? {}).filter(([, target]) => target !== entry.id);
                if (links.length === Object.keys(other.next ?? {}).length) return other;
                const { next: _dropped, ...rest } = other;
                return links.length ? { ...rest, next: Object.fromEntries(links) } : rest;
            });
            await save(manifest);
            const file = imagePath(directory, entry.image);
            if (file && !manifest.screens.some((other) => other.image === entry.image)) await unlink(file).catch(() => undefined);
        });
        return reply.code(204).send();
    });
}
