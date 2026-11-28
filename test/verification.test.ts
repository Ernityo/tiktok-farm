import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { loadPauses, pauseAccount, pauseFor, resumeAccounts, verificationPhrase } from '../src/agent/verification.js';

test('verification screens are recognized in French and English, accents and punctuation aside', () => {
    assert.equal(verificationPhrase('Faites glisser la pièce du puzzle'), 'faites glisser la piece');
    assert.equal(verificationPhrase('Confirm it’s you'), 'confirm it s you');
    assert.equal(verificationPhrase("Confirmez que c'est vous pour continuer"), 'confirmez que c est vous');
    assert.equal(verificationPhrase('Nous soupçonnons un comportement automatisé sur votre compte'), 'nous soupconnons un comportement automatise');
    assert.equal(verificationPhrase('Try Again Later We restrict certain activity to protect our community'), 'we restrict certain activity');
});

test('ordinary captions do not trip it', () => {
    assert.equal(verificationPhrase('@coach how to verify your squat depth #fitness'), undefined);
    assert.equal(verificationPhrase('Glisser vers le haut pour plus de vidéos'), undefined);
    assert.equal(verificationPhrase('unusually active morning routine'), undefined);
});

test('a pause blocks its account on its phone, and a whole-phone pause blocks every account there', async () => {
    const file = path.join(await mkdtemp(path.join(tmpdir(), 'pauses-')), 'paused.json');
    assert.deepEqual(await loadPauses(file), []);
    const base = { app: 'tiktok', phrase: 'drag the slider', at: '2026-11-28T10:00:00Z', logDirectory: '/x' };
    await pauseAccount({ ...base, udid: 'A', account: '@julie' }, file);
    await pauseAccount({ ...base, udid: 'B' }, file);
    const pauses = await loadPauses(file);
    assert.ok(pauseFor(pauses, 'A', '@julie'));
    assert.equal(pauseFor(pauses, 'A', '@other'), undefined);
    assert.equal(pauseFor(pauses, 'C', '@julie'), undefined);
    assert.ok(pauseFor(pauses, 'B', '@anyone'));
    assert.ok(pauseFor(pauses, 'B', undefined));

    const removed = await resumeAccounts({ account: '@julie' }, file);
    assert.equal(removed.length, 1);
    assert.equal(pauseFor(await loadPauses(file), 'A', '@julie'), undefined);
    assert.ok(pauseFor(await loadPauses(file), 'B', '@anyone'));
});
