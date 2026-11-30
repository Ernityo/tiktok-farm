// TikTok comments through the shared comment flow (src/tiktok/comment.ts),
// their opt-in, and the session's exact-plan timing (Farm Bench).
//
// TikTok's comment sheet is NOT confirmed on a real screenshot yet: the
// placeholder and red send button tests below use synthetic text and images.
// Confirm them with the screenshots listed in docs/bench-screens.md.

import assert from 'node:assert/strict';
import test from 'node:test';

import sharp from 'sharp';

import { AGENT_ADAPTERS } from '../src/agent/adapters.js';
import { findPlaceholder, findSendButton } from '../src/agent/comment-flow.js';
import { timePlan } from '../src/agent/plan.js';
import { TIKTOK_COMMENT_SHEET } from '../src/tiktok/comment.js';

test('an exact plan keeps every planned like, save and comment, whatever the random draws and rates', () => {
    const never = () => 0; // would drop every like and save (< ENGAGEMENT_DROP_CHANCE)
    const plan = { onNiche: 0.9, watch: 'full' as const, likeAtMs: 900, save: true, comment: 'trop bien' };
    const dropped = timePlan(plan, 'skimmer', { judged: 0, likes: 0, saves: 0 }, never);
    assert.equal(dropped.likeAtMs, undefined);
    assert.equal(dropped.comment, undefined); // skimmers never comment
    const kept = timePlan(plan, 'skimmer', { judged: 0, likes: 0, saves: 0 }, never, { keepPlanned: true });
    assert.ok(kept.likeAtMs !== undefined && kept.saveAtMs !== undefined && kept.commentAtMs !== undefined);
    assert.equal(kept.comment, 'trop bien');
    assert.ok(kept.watchMs > kept.commentAtMs!);
    // A skip stays a skip.
    assert.deepEqual(Object.keys(timePlan({ ...plan, watch: 'skip' }, 'skimmer', undefined, never, { keepPlanned: true })), ['watchMs']);
});

test('TikTok comments are opt-in: the adapter can comment, but only when the session turns comments on', () => {
    assert.equal(typeof AGENT_ADAPTERS.tiktok.comment, 'function');
    assert.equal(AGENT_ADAPTERS.tiktok.commentsOptIn, true);
    assert.equal(AGENT_ADAPTERS.instagram.commentsOptIn, undefined);
    assert.equal(AGENT_ADAPTERS.facebook.commentsOptIn, undefined);
});

// UNVERIFIED: the placeholder wording is assumed ("Ajouter un commentaire..."), not read off a TikTok screenshot.
const ocrWord = (text: string, x: number, y: number) => ({ text, x, y, width: text.length * 14, height: 26, confidence: 90 });
const line = (text: string, y: number) => text.split(' ').map((part, i, all) => ocrWord(part, 60 + all.slice(0, i).join(' ').length * 14, y));

for (const text of ['Ajouter un commentaire...', 'Ajoute un commentaire...', 'Add comment...', 'Add a comment...']) {
    test(`the empty TikTok text box reading "${text}" is found (assumed wording)`, () => {
        const found = findPlaceholder([...line('Répondre', 1364), ...line(text, 1660)], TIKTOK_COMMENT_SHEET.placeholder, 2);
        assert.ok(found && Math.abs(found.y - 830) <= 1, JSON.stringify(found));
    });
}

test('a posted TikTok comment saying it added a comment is not the text box', () => {
    assert.equal(findPlaceholder(line('jai ajouté un commentaire hier', 1500), TIKTOK_COMMENT_SHEET.placeholder, 2), undefined);
});

// UNVERIFIED: TikTok's send button is assumed red/pink (its brand red); synthetic images only.
async function sheetWith(button: { r: number; g: number; b: number }, sizePx: number): Promise<{ data: Buffer; width: number; height: number; channels: number }> {
    const dot = await sharp({ create: { width: sizePx, height: sizePx, channels: 3, background: button } }).png().toBuffer();
    const { data, info } = await sharp({ create: { width: 828, height: 1792, channels: 3, background: { r: 255, g: 255, b: 255 } } })
        .composite([{ input: dot, left: 740, top: 1100 }]).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height, channels: info.channels };
}

test('the TikTok spec looks for a red send button; the blue one for Instagram and Facebook stays the default', async () => {
    assert.equal(TIKTOK_COMMENT_SHEET.sendColour, 'red');
    const red = await sheetWith({ r: 254, g: 44, b: 85 }, 64);
    const found = findSendButton(red.data, red.width, red.height, red.channels, 2, 'red');
    assert.ok(found && Math.abs(found.x - 772) <= 2 && Math.abs(found.y - 1132) <= 2, JSON.stringify(found));
    assert.equal(findSendButton(red.data, red.width, red.height, red.channels, 2), undefined);
    // A small red heart in the comment list is not a send button.
    const heart = await sheetWith({ r: 254, g: 44, b: 85 }, 20);
    assert.equal(findSendButton(heart.data, heart.width, heart.height, heart.channels, 2, 'red'), undefined);
    const blue = await sheetWith({ r: 68, g: 94, b: 251 }, 64);
    assert.ok(findSendButton(blue.data, blue.width, blue.height, blue.channels, 2));
});
