import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { adFromWords, detectAd, isAdLabel } from '../src/tiktok/ad-detection.js';

// Real iPhone XR screenshots of the TikTok For You feed. Only the caption
// area that detectAd reads is kept; the rest is blacked out.
const fixture = (name: string) => readFile(new URL(`./fixtures/tiktok-ads/${name}`, import.meta.url));

test('isAdLabel matches ad labels with or without accents', () => {
    for (const text of ['Publicité', 'Publicite', 'Sponsored', 'Sponsorisé', 'Promoted', 'Anzeige', 'Pubblicità']) {
        assert.ok(isAdLabel(text), text);
    }
    for (const text of ['Public', 'Pour', 'Regarder', 'Réserver', 'publication', '#pourtoi']) {
        assert.ok(!isAdLabel(text), text);
    }
});

const ads = [
    'ad-booking.png',
    'ad-carrefour.png',
    'ad-paypal-with-form-card.png',
    'ad-tiktok-sticker.png',
    'ad-tiktok-with-form-card.png',
    'ad-label-over-silver-chain.png',
];

for (const name of ads) {
    test(`detects the ad label on ${name}`, async () => {
        const result = await detectAd(await fixture(name));
        assert.equal(result.isAd, true);
    });
}

const notAds = [
    'post-normal-1.png',
    'post-normal-2.png',
    'post-normal-3.png',
    'post-capcut-caption.png',
    'post-striped-background.png',
    'live-preview.png',
    'follow-back-card.png',
    'tiktok-shop-promo.png',
];

for (const name of notAds) {
    test(`does not flag ${name} as an ad`, async () => {
        const result = await detectAd(await fixture(name));
        assert.equal(result.isAd, false, `matched "${result.label}"`);
    });
}

test('the English app\'s "Ad" pill counts, the word "ad" in a caption does not (SE3 screenshots)', async () => {
    assert.equal(isAdLabel('Ad'), true);
    assert.equal(isAdLabel('ad'), false);
    assert.equal(isAdLabel('ad?'), false);
    assert.equal(isAdLabel('Add'), false);
    assert.equal(isAdLabel('Adidas'), false);
    for (const [file, isAd] of [['se3-ad-amazon', true], ['se3-ad-muse', true], ['se3-feed-monster', false], ['se3-feed-black-friday', false]] as const) {
        assert.equal((await detectAd(await readFile(`test/bench-screens/tiktok/${file}.png`))).isAd, isAd, file);
    }
});

test('the English "Are you interested in this ad?" bar counts as an ad even when the pill is not read', () => {
    const words = (line: string) => line.split(' ').map((text, index) => ({ text, x: index * 40, y: 0, width: 30, height: 20, confidence: 90 }));
    assert.equal(adFromWords(words('B Are you interested in this ad? N')).isAd, true);
    assert.equal(adFromWords(words('this ad was so funny')).isAd, false);
    assert.equal(adFromWords(words('interested in this adventure')).isAd, false);
});
