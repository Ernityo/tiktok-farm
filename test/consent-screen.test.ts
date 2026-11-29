import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';

import { MAX_SCREEN_TAPS, passAppScreens, type AppScreenFrame, type TapTarget } from '../src/agent/session.js';
import { readWholeScreen } from '../src/agent/verification.js';
import { closeEnough, detectAdsChoiceScreen, mightBeAdsChoice, TIKTOK_ADS_CHOICE_SCREEN } from '../src/tiktok/consent-screen.js';
import type { OcrWord } from '../src/tiktok/ocr.js';

// TikTok's one-time ads consent screen, French UI, iPhone XR (828×1792 px, scale 2).
const CONSENT = new URL('./fixtures/tiktok-consent/ads-choice-fr.jpg', import.meta.url);
const SCALE = 2;

/** The whole-screen OCR the session runs on every frame (the verification pass). */
const screenWords = async (file: URL) => (await readWholeScreen(await readFile(file))).words;

const consentWords = screenWords(CONSENT);

test('closeEnough allows one OCR slip on longer words only', () => {
    assert.ok(closeEnough('selectionner', 'selectionner'));
    assert.ok(closeEnough('selectionner', 'selectionnor'));
    assert.ok(closeEnough('generiques', 'generique'));
    assert.ok(closeEnough('personnalisees', 'personnaliseees'));
    assert.ok(!closeEnough('selectionner', 'selection'));
    assert.ok(!closeEnough('pubs', 'pubz'));
});

test('recognises the ads-choice screen and taps the Sélectionner under Pubs génériques', async () => {
    const words = await consentWords;
    const screen = detectAdsChoiceScreen(words, SCALE);
    assert.ok(screen, 'detected');
    // Two "Sélectionner" on screen: the one under "Pubs personnalisées" (y ≈ 1268 px) must not be chosen.
    const selects = words.filter((word) => /lectionner/.test(word.text)).sort((a, b) => a.y - b.y);
    assert.equal(selects.length, 2);
    assert.equal(screen.select, selects[1]);
    const generic = words.find((word) => /riques/.test(word.text))!;
    assert.ok(screen.select.y > generic.y + generic.height, 'below the Pubs génériques heading');
    // Inside the second link's box, in points (≈ 207, 807).
    const box = selects[1]!;
    assert.ok(screen.x >= box.x / SCALE && screen.x <= (box.x + box.width) / SCALE, `x ${screen.x}`);
    assert.ok(screen.y >= box.y / SCALE && screen.y <= (box.y + box.height) / SCALE, `y ${screen.y}`);
    assert.ok(Math.abs(screen.x - 207) <= 4 && Math.abs(screen.y - 807) <= 4, `(${screen.x}, ${screen.y})`);
});

test('needs the title and both card headings', async () => {
    const words = await consentWords;
    const without = (pattern: RegExp) => words.filter((word) => !pattern.test(word.text));
    assert.equal(detectAdsChoiceScreen(without(/^Choisir$/), SCALE), undefined, 'no title');
    assert.equal(detectAdsChoiceScreen(without(/^personnalisées$/), SCALE), undefined, 'no Pubs personnalisées');
    assert.equal(detectAdsChoiceScreen(without(/^génériques$/), SCALE), undefined, 'no Pubs génériques');
});

test('tolerates an OCR slip and lost accents', async () => {
    const words = (await consentWords).map((word) => ({
        ...word,
        text: word.text.replace('génériques', 'generiqucs').replace('Sélectionner', 'Selectionner').replace('publicités', 'publicites'),
    }));
    const screen = detectAdsChoiceScreen(words, SCALE);
    assert.ok(screen);
    assert.ok(screen.y > 780, `the second link (y ${screen.y})`);
});

test('the caption-area hint catches the cards and leaves ordinary captions alone', () => {
    assert.ok(mightBeAdsChoice('Pubs personnalisées Les publicités affichées seront personnalisées Sélectionner Pubs génériques'));
    assert.ok(!mightBeAdsChoice('@chef_anna easy pasta in ten minutes #pasta #dinner'));
    assert.ok(!mightBeAdsChoice('Publicité Réserver maintenant'));
});

const OTHER_FOLDERS = ['tiktok-feed', 'tiktok-ads', 'tiktok-profile', 'tiktok-account'];

test('does not fire on feed, ad, profile and account screens', async () => {
    for (const folder of OTHER_FOLDERS) {
        const directory = new URL(`./fixtures/${folder}/`, import.meta.url);
        for (const name of (await readdir(directory)).filter((file) => /\.(png|jpe?g)$/.test(file))) {
            const words = await screenWords(new URL(name, directory));
            assert.equal(detectAdsChoiceScreen(words, SCALE), undefined, `${folder}/${name}`);
        }
    }
});

// --- The session's handling (passAppScreens), with scripted captures ---

type Frame = AppScreenFrame & { id: string };

const FEED_WORDS: OcrWord[] = [{ text: '@chef_anna', x: 40, y: 1400, width: 180, height: 30, confidence: 92 }];

function frameOf(id: string, words: readonly OcrWord[], screen: readonly OcrWord[] | Promise<readonly OcrWord[]>, verification?: string): Frame {
    return { id, screenshot: Buffer.from(id), words, screenWords: Promise.resolve(screen), verification: Promise.resolve(verification) };
}

/** Plays the frames in order, one per capture, and records what was done. */
function script(captures: Frame[], options: { always?: boolean } = {}) {
    const events: string[] = [];
    const taps: TapTarget[] = [];
    let next = 0;
    const io = {
        scale: SCALE,
        ...options,
        capture: async () => {
            const frame = captures[Math.min(next++, captures.length - 1)]!;
            events.push(`capture ${frame.id}`);
            return frame;
        },
        tap: async (target: TapTarget, label: string) => {
            taps.push(target);
            events.push(`tap ${label}`);
            return { x: target.x + 1, y: target.y - 1 };
        },
        wait: async () => undefined,
        keep: (frame: Frame, screen: { name: string }) => {
            events.push(`keep ${frame.id}`);
            return `0001-screen-${screen.name}.jpg`;
        },
        log: (message: string) => { events.push(`log ${message}`); },
    };
    return { io, events, taps };
}

test('consent screen, then the feed: one tap on Pubs génériques, then carries on with the feed frame', async () => {
    const words = await consentWords;
    const consent = frameOf('consent', words, words);
    const feed = frameOf('feed', FEED_WORDS, FEED_WORDS);
    const { io, events, taps } = script([feed]);
    const result = await passAppScreens(consent, [TIKTOK_ADS_CHOICE_SCREEN], io);
    assert.equal(result.frame.id, 'feed');
    assert.equal(taps.length, 1);
    assert.ok(Math.abs(taps[0]!.x - 207) <= 4 && Math.abs(taps[0]!.y - 807) <= 4);
    assert.deepEqual(events, [
        'keep consent',
        'tap TikTok ads-choice screen: Pubs génériques',
        'capture feed',
        'log TikTok ads-choice screen: chose Pubs génériques',
    ]);
    assert.equal(result.handled.length, 1);
    const [handled] = result.handled;
    assert.equal(handled!.screen, 'tiktok-ads-choice');
    assert.equal(handled!.choice, 'Pubs génériques');
    assert.equal(handled!.file, '0001-screen-tiktok-ads-choice.jpg');
    assert.deepEqual(handled!.taps, [{ x: taps[0]!.x + 1, y: taps[0]!.y - 1 }]);
    assert.equal(handled!.target.box?.length, 4);
});

test('a first tap that did not take: tapped once more, then carries on', async () => {
    const words = await consentWords;
    const consent = frameOf('consent', words, words);
    const { io, taps } = script([frameOf('consent-again', words, words), frameOf('feed', FEED_WORDS, FEED_WORDS)]);
    const result = await passAppScreens(consent, [TIKTOK_ADS_CHOICE_SCREEN], io);
    assert.equal(result.frame.id, 'feed');
    assert.equal(taps.length, 2);
    assert.equal(result.handled[0]!.taps.length, 2);
});

test('a consent screen that stays: stops with a clear error after one retry', async () => {
    const words = await consentWords;
    const consent = frameOf('consent', words, words);
    const { io, taps } = script([consent]);
    await assert.rejects(
        passAppScreens(consent, [TIKTOK_ADS_CHOICE_SCREEN], io),
        { message: "TikTok is showing the ads-choice screen and choosing 'Pubs génériques' didn't work" },
    );
    assert.equal(taps.length, MAX_SCREEN_TAPS);
});

test('a normal video costs nothing: the whole-screen words are not even waited for', async () => {
    let read = false;
    const feed: Frame = {
        id: 'feed', screenshot: Buffer.from('feed'), words: FEED_WORDS, verification: Promise.resolve(undefined),
        get screenWords() { read = true; return Promise.resolve(FEED_WORDS); },
    };
    const { io, events } = script([]);
    const result = await passAppScreens(feed, [TIKTOK_ADS_CHOICE_SCREEN], io);
    assert.equal(result.frame, feed);
    assert.deepEqual(result.handled, []);
    assert.deepEqual(events, []);
    assert.equal(read, false);
});

test('on the first frame the whole screen is checked even without a caption hint', async () => {
    const words = await consentWords;
    const consent = frameOf('consent', [], words);
    const { io, taps } = script([frameOf('feed', FEED_WORDS, FEED_WORDS)], { always: true });
    const result = await passAppScreens(consent, [TIKTOK_ADS_CHOICE_SCREEN], io);
    assert.equal(result.frame.id, 'feed');
    assert.equal(taps.length, 1);
});

test('never taps on a verification screen', async () => {
    const words = await consentWords;
    const consent = frameOf('consent', words, words, 'drag the slider');
    const { io, taps } = script([]);
    const result = await passAppScreens(consent, [TIKTOK_ADS_CHOICE_SCREEN], io);
    assert.equal(result.frame, consent);
    assert.equal(taps.length, 0);
});
