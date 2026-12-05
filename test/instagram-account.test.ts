import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import {
    accountRow, accountSheetOpen, headerNameWord, headerShows, profileTabPoint, readProfileHeader, readsAsName, recognizeSheetRows,
    switchToastFor,
} from '../src/instagram/account.js';
import { recognizeWords } from '../src/tiktok/ocr.js';

const fixture = (name: string) => readFile(new URL(`./fixtures/instagram/${name}`, import.meta.url));
// The XR's screenshots: 828x1792 px, scale 2.
const W = 828, H = 1792;

test('Instagram names match OCR reads loosely', () => {
    assert.ok(readsAsName('metafruitlve', '@metafruit1'));   // "metafruit1 ⌄" with the 1 read as l
    assert.ok(readsAsName('rancois2k', '@francois2k'));      // first letter lost
    assert.ok(readsAsName('TrancoisZk', 'francois2k'));
    assert.ok(readsAsName('netafruitl', 'metafruit1'));
    assert.ok(!readsAsName('francois2k', '@metafruit1'));
    assert.ok(!readsAsName('fruiction', '@toutlezodiaque'));
    assert.ok(!readsAsName('Metafruit', '@fruiction'));
});

test('the Profile tab is the right end of the tab bar', () => {
    assert.deepEqual(profileTabPoint({ width: 414, height: 896 }), { x: 373, y: 838 });
});

test('the Instagram Profile tab header shows metafruit1', async () => {
    const words = await recognizeWords(await fixture('profile-metafruit1-xr.png'), 10);
    assert.ok(headerShows(words, '@metafruit1', H));
    assert.ok(!headerShows(words, '@francois2k', H));
    // The display name "Metafruit" under the avatar is not the header.
    const name = headerNameWord(words, W, H);
    assert.ok(name && Math.abs(name.y + name.height / 2 - 146) < 30, `header name at ${name?.y}`);
    assert.ok(!accountSheetOpen(words, H));
});

test('the stats row reads loosely: Vision read "followers" as "Tollowers" (2026-12-05)', async () => {
    const word = (text: string) => ({ text, x: 0, y: 700, width: 10, height: 10, confidence: 50 });
    assert.ok(readProfileHeader(['20', 'publications', '1405', 'Tollowers'].map(word), H).onProfile);
    assert.ok(readProfileHeader(['12', 'posts', '3', 'followers'].map(word), H).onProfile);
    // "following" alone (3 letters off) is not the followers label.
    assert.ok(!readProfileHeader(['12', 'posts', '3', 'following'].map(word), H).onProfile);
    assert.ok(!readProfileHeader(['Suivre', 'Partager', 'profil'].map(word), H).onProfile);
    // The failed run's frame: the profile is found and the header shows metafruit1.
    const words = await recognizeWords(await fixture('profile-metafruit1-tollowers-xr.jpg'), 10);
    assert.ok(readProfileHeader(words, H).onProfile);
    assert.ok(headerShows(words, '@metafruit1', H));
    assert.ok(!headerShows(words, '@francois2k', H));
});

test('the Instagram account sheet lists francois2k and metafruit1', async () => {
    const words = await recognizeWords(await fixture('account-sheet-xr.png'), 10);
    assert.ok(accountSheetOpen(words, H));
    const metafruit = accountRow(words, '@metafruit1', H);
    assert.ok(metafruit && Math.abs(metafruit.y + metafruit.height / 2 - 1117) < 30, `metafruit1 row at ${metafruit?.y}`);
    const francois = accountRow(words, 'francois2k', H);
    assert.ok(francois && Math.abs(francois.y + francois.height / 2 - 1008) < 30, `francois2k row at ${francois?.y}`);
    // The linked Facebook profile is below "Ajouter Instagram", not an Instagram account.
    assert.equal(accountRow(words, '@valentinebourgeois', H), undefined);
    assert.equal(accountRow(words, '@toutlezodiaque', H), undefined);
    // The dimmed profile behind the sheet is not on the Profile tab any more.
    assert.ok(!headerShows(words, '@francois2k', H));
});

test('the second OCR pass over the rows finds an account the full-frame read dropped', async () => {
    const image = await fixture('account-sheet-xr.png');
    // The scheduled runs' full-frame reads lost "metafruit1" (francois2k and the rest still read): drop it the same way.
    const words = (await recognizeWords(image, 10)).filter((word) => !readsAsName(word.text, '@metafruit1'));
    assert.equal(accountRow(words, '@metafruit1', H), undefined);
    const rows = await recognizeSheetRows(image, words, H);
    const metafruit = accountRow(rows, '@metafruit1', H);
    assert.ok(metafruit && Math.abs(metafruit.y + metafruit.height / 2 - 1117) < 30, `metafruit1 row at ${metafruit?.y}`);
    assert.ok(metafruit.x > 140 && metafruit.x < 220, `metafruit1 x ${metafruit.x}`);
    const francois = accountRow(rows, '@francois2k', H);
    assert.ok(francois && Math.abs(francois.y + francois.height / 2 - 1008) < 30, `francois2k row at ${francois?.y}`);
    // The linked Facebook profile sits below "Ajouter Instagram": not in the crop.
    assert.equal(accountRow(rows, '@valentinebourgeois', H), undefined);
});

test('the switch toast names the new account', () => {
    const word = (text: string) => ({ text, x: 0, y: 0, width: 10, height: 10, confidence: 90 });
    assert.ok(switchToastFor(['Basculé', 'sur', 'metafruit1'].map(word), '@metafruit1'));
    assert.ok(!switchToastFor(['Basculé', 'sur', 'francois2k'].map(word), '@metafruit1'));
});
