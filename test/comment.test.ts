import assert from 'node:assert/strict';
import test from 'node:test';

import { commentAllowance, commentOpen, MAX_COMMENT_LENGTH, MAX_COMMENTS_PER_SESSION, sanitizeComment } from '../src/agent/comment.js';
import { parseReply, systemPrompt, userText } from '../src/agent/model.js';
import { timePlan } from '../src/agent/plan.js';
import { readFile } from 'node:fs/promises';

import sharp from 'sharp';

import { findPlaceholder, findSendButton, readSheetWords } from '../src/agent/comment-flow.js';
import { FACEBOOK_COMMENT_SHEET } from '../src/facebook/comment.js';
import { INSTAGRAM_COMMENT_SHEET } from '../src/instagram/comment.js';

const niche = { description: 'cats', keywords: [], avoid: [] };
const screen = { width: 414, height: 896 };

test('comments read like a text message: lowercase, no punctuation, accents, emojis, tags or links', () => {
    assert.equal(sanitizeComment('Trop mignon ce chat 😍 #chat @bob'), 'trop mignon ce chat');
    assert.equal(sanitizeComment('Ça c’est génial,\nvraiment… œuvre!'), 'ca cest genial vraiment oeuvre');
    assert.equal(sanitizeComment("J'attends la partie 3 !!"), 'jattends la partie 3');
    assert.equal(sanitizeComment('va voir https://x.com/abc stp'), 'va voir stp');
    assert.equal(sanitizeComment('😍🔥!!'), undefined);
    assert.equal(sanitizeComment(''), undefined);
    assert.equal(sanitizeComment(null), undefined);
});

test('the persona and texting style go into the comment rules', () => {
    const prompt = systemPrompt({ ...niche, persona: '30-year-old French barista' }, 'casual', 'French', 'instagram');
    assert.match(prompt, /30-year-old French barista/);
    assert.match(prompt, /all lowercase, no punctuation/);
});

test('long comments are cut at a word near the limit', () => {
    const long = 'tres beau chat '.repeat(20);
    const clean = sanitizeComment(long)!;
    assert.ok(clean.length <= MAX_COMMENT_LENGTH);
    assert.ok(clean.endsWith('chat') || clean.endsWith('beau') || clean.endsWith('tres'));
});

test('the comment allowance starts at zero and is capped per session', () => {
    assert.equal(commentAllowance(5, 0.03), 0);
    assert.equal(commentAllowance(20, 0.03), 1);
    assert.equal(commentAllowance(1000, 0.5), MAX_COMMENTS_PER_SESSION);
    assert.equal(commentAllowance(1000, 0), 0);
});

test('a comment is timed only on a full watch within the allowance, after the like', () => {
    const plan = { onNiche: 0.9, watch: 'full' as const, likeAtMs: 8000, comment: 'il est trop drole 😂' };
    const keep = () => 0.2;
    const timed = timePlan(plan, 'engaged', { judged: 40, likes: 0, saves: 0, comments: 0 }, keep);
    assert.equal(timed.comment, 'il est trop drole');
    assert.ok(timed.commentAtMs! > timed.likeAtMs!);
    assert.ok(timed.watchMs > timed.commentAtMs!);

    // Too early in the session: no allowance yet.
    assert.equal(timePlan(plan, 'engaged', { judged: 2, likes: 0, saves: 0 }, keep).comment, undefined);
    // Skimmers never comment.
    assert.equal(timePlan(plan, 'skimmer', { judged: 400, likes: 0, saves: 0 }, keep).comment, undefined);
    // Not on a short watch.
    assert.equal(timePlan({ ...plan, watch: 'short' }, 'engaged', { judged: 40, likes: 0, saves: 0 }, keep).comment, undefined);
    // Allowance used up.
    assert.equal(timePlan(plan, 'engaged', { judged: 40, likes: 0, saves: 0, comments: 2 }, keep).comment, undefined);
});

test('comments are spread out: most model comments are dropped, and never two close together', () => {
    const plan = { onNiche: 0.9, watch: 'full' as const, comment: 'trop beau' };
    // Above the keep chance: dropped even though one is allowed.
    assert.equal(timePlan(plan, 'engaged', { judged: 40, likes: 0, saves: 0 }, () => 0.5).comment, undefined);
    // Allowed by the rate, but only 5 videos after the last comment.
    assert.equal(timePlan(plan, 'engaged', { judged: 40, likes: 0, saves: 0, comments: 1, lastCommentAt: 35 }, () => 0.2).comment, undefined);
    assert.ok(!commentOpen(41, 1, 35, 0.5));
    assert.ok(commentOpen(48, 1, 35, 0.5));
    assert.ok(commentOpen(48, 0, undefined, 0.5));
});

test('the model reply carries a comment only on a full watch', () => {
    assert.equal(parseReply('{"on_niche": 0.9, "watch": "full", "like": true, "comment": "trop beau"}').plan.comment, 'trop beau');
    assert.equal(parseReply('{"on_niche": 0.5, "watch": "short", "comment": "trop beau"}').plan.comment, undefined);
    assert.equal(parseReply('{"on_niche": 0.9, "watch": "full", "comment": null}').plan.comment, undefined);
    // A plan without a comment keeps its old shape.
    assert.deepEqual(parseReply('{"on_niche": 0.9, "watch": "full", "like": false}').plan, { onNiche: 0.9, watch: 'full', likeAtMs: null, save: false });
});

test('facebook and instagram prompts ask for comments, tiktok not; the comments line shows while one is left', () => {
    assert.match(systemPrompt(niche, 'casual', 'French', 'facebook'), /"comment": "text"\|null/);
    assert.match(systemPrompt(niche, 'casual', 'French', 'instagram'), /"comment": "text"\|null/);
    assert.doesNotMatch(systemPrompt(niche, 'casual'), /comment/);
    assert.match(systemPrompt(niche, 'casual', 'French', 'tiktok', { comments: true }), /"comment": "text"\|null/);
    assert.doesNotMatch(systemPrompt(niche, 'casual', 'French', 'tiktok', { comments: true, noComments: true }), /comment/);
    const base = { video: 1, image: Buffer.alloc(0), caption: 'x', isAd: false };
    const engagement = { likes: 0, likesAllowed: 1, saves: 0, savesAllowed: 0 };
    assert.match(userText({ ...base, engagement: { ...engagement, comments: 0, commentsAllowed: 1 } }), /comments 0\/1 allowed/);
    assert.doesNotMatch(userText({ ...base, engagement: { ...engagement, comments: 1, commentsAllowed: 1 } }), /comments/);
    assert.doesNotMatch(userText({ ...base, engagement }), /comments/);
});

// Measured on the iPhone XR (Instagram, 11/2026): the box at y 555 above the keyboard,
// "Publier un commentaire" on its row, and the Reel's share button (same id) behind the sheet.
// Comment sheets on an iPhone XR (2x), French UI, 2026-11-28: empty (sheet
// alone, then with the keyboard up) and with one letter typed.
const fixture = (path: string) => readFile(new URL(`./fixtures/${path}.jpg`, import.meta.url));

for (const [label, spec, shots] of [
    ['Instagram', INSTAGRAM_COMMENT_SHEET, [['comment-sheet/instagram-empty', 837], ['keyboard/instagram-comment-upper', 570]]],
    ['Facebook', FACEBOOK_COMMENT_SHEET, [['comment-sheet/facebook-empty', 836], ['keyboard/facebook-comment-lower', 569]]],
] as const) {
    test(`the empty ${label} text box is found by its placeholder, at the bottom or above the keyboard`, async () => {
        for (const [shot, y] of shots) {
            const box = findPlaceholder(await readSheetWords(await fixture(shot)), spec.placeholder, 2);
            assert.ok(box, shot);
            assert.ok(Math.abs(box.y + box.height / 2 - y) <= 6, `${shot}: ${JSON.stringify(box)}`);
        }
    });

    test(`no empty ${label} text box once text is typed`, async () => {
        const typed = await fixture(`comment-sheet/${label.toLowerCase()}-typed`);
        assert.equal(findPlaceholder(await readSheetWords(typed), spec.placeholder, 2), undefined);
    });
}

// The placeholders read on the phone on 2026-11-27 (OCR words, screenshot px at 2x):
// Instagram names the Reel's account, Facebook the profile commenting.
const ocrWord = (text: string, x: number, y: number) => ({ text, x, y, width: text.length * 14, height: 26, confidence: 90 });
const line = (text: string, y: number) => text.split(' ').map((part, i, all) => ocrWord(part, 60 + all.slice(0, i).join(' ').length * 14, y));

for (const [label, spec, text] of [
    ['Instagram', INSTAGRAM_COMMENT_SHEET, 'Ajoutez un commentaire pour clem_c...'],
    ['Instagram', INSTAGRAM_COMMENT_SHEET, 'Rejoignez la conversation...'],
    ['Facebook', FACEBOOK_COMMENT_SHEET, 'Commenter en tant que Valentine Bourgeois'],
    ['Facebook', FACEBOOK_COMMENT_SHEET, 'Commentez...'],
] as const) {
    test(`the empty ${label} text box reading "${text}" is found`, () => {
        const box = findPlaceholder([...line('Répondre', 1364), ...line(text, 1660)], spec.placeholder, 2);
        assert.ok(box && Math.abs(box.y - 830) <= 1, JSON.stringify(box));
    });
}

test('a posted comment that says "commenter" is not the Facebook text box', () => {
    assert.equal(findPlaceholder(line('je vais commenter ça demain', 1500), FACEBOOK_COMMENT_SHEET.placeholder, 2), undefined);
});

const sendIn = async (path: string) => {
    const { data, info } = await sharp(await fixture(path)).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const point = findSendButton(data, info.width, info.height, info.channels, 2);
    return point && { x: Math.round(point.x / 2), y: Math.round(point.y / 2) };
};

test('the blue send button shows right of the box once text is typed, and only then', async () => {
    const instagram = await sendIn('comment-sheet/instagram-typed');
    assert.ok(instagram && Math.abs(instagram.x - 365) <= 4 && Math.abs(instagram.y - 570) <= 4, JSON.stringify(instagram));
    const facebook = await sendIn('comment-sheet/facebook-typed');
    assert.ok(facebook && Math.abs(facebook.x - 381) <= 4 && Math.abs(facebook.y - 570) <= 4, JSON.stringify(facebook));
    for (const empty of ['comment-sheet/instagram-empty', 'comment-sheet/facebook-empty', 'keyboard/instagram-comment-upper', 'instagram-reels/reel-progress-17', 'instagram-reels/ad-light']) {
        assert.equal(await sendIn(empty), undefined, empty);
    }
});
