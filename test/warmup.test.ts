import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { parseReply, systemPrompt, userText } from '../src/agent/model.js';
import { followWordFromWords } from '../src/agent/follow-text.js';
import { planWarmupSession, randomPersonality, searchQuery } from '../src/agent/warmup.js';
import { PluginRegistry } from '../src/registry.js';
import { createTikTokPlugin } from '../src/tiktok-plugin.js';
import { nichesToJson, parseNiche } from '../src/tiktok/niche.js';
import { dailyFeedShare, searchedOn, warmupRuns } from '../src/tiktok/warmup-history.js';
import {
    followAllowance, parseWarmup, warmupApps, warmupDay, warmupPhase, warmupStartDate,
} from '../src/tiktok/warmup.js';

const niche = { description: 'animated AI dramas', keywords: ['#aidrama', 'ai story'], avoid: ['politics'], persona: '30-year-old Paris barista' };

test('a saved niche keeps its persona', () => {
    assert.equal(parseNiche(nichesToJson({ '@a': niche })['@a']).persona, '30-year-old Paris barista');
});

test('warm-up days count calendar days in the warm-up timezone', () => {
    const state = { startedOn: '2026-11-26', timezone: 'Europe/Paris' };
    assert.equal(warmupDay(state, new Date('2026-11-26T06:00:00Z')), 1);
    // 23:30 UTC on the 26th is already the 27th in Paris.
    assert.equal(warmupDay(state, new Date('2026-11-26T23:30:00Z')), 2);
    assert.equal(warmupDay(state, new Date('2026-11-25T12:00:00Z')), 0);
    assert.deepEqual([1, 2, 3, 5, 6].map(warmupPhase), ['persona', 'persona', 'niche', 'niche', 'done']);
});

test('day 1 starts tomorrow once the first session of today has passed', () => {
    const times = ['12:45', '08:30', '20:00'];
    assert.equal(warmupStartDate(new Date('2026-11-26T06:00:00Z'), 'Europe/Paris', times), '2026-11-26'); // 07:00 Paris
    assert.equal(warmupStartDate(new Date('2026-11-26T14:00:00Z'), 'Europe/Paris', times), '2026-11-27'); // 15:00 Paris
    assert.equal(warmupStartDate(new Date('2026-12-31T20:00:00Z'), 'Europe/Paris', times), '2027-01-01');
});

test('parseWarmup rejects bad dates and timezones', () => {
    assert.deepEqual(parseWarmup({ startedOn: '2026-11-26', timezone: 'Europe/Paris' }), { startedOn: '2026-11-26', timezone: 'Europe/Paris' });
    assert.throws(() => parseWarmup({ startedOn: '26/11/2026', timezone: 'UTC' }), /YYYY-MM-DD/);
    assert.throws(() => parseWarmup({ startedOn: '2026-11-26', timezone: 'Mars/Olympus' }), /timezone/);
});

test('follows are paced over the session', () => {
    assert.equal(followAllowance(5, 0), 1);
    assert.equal(followAllowance(5, 0.5), 3);
    assert.equal(followAllowance(5, 1.4), 5);
    assert.equal(followAllowance(0, 0.5), 0);
});

test('the persona prompt teaches the persona and never asks for comments', () => {
    const prompt = systemPrompt(niche, 'casual', 'French', 'instagram', { goal: 'persona', follows: true, noComments: true });
    assert.match(prompt, /who this person is/);
    assert.match(prompt, /Paris barista/);
    assert.match(prompt, /"follow": true\|false/);
    assert.doesNotMatch(prompt, /"comment"/);
    assert.doesNotMatch(prompt, /animated AI dramas/);
    assert.match(prompt, /avoid: politics/);
    assert.throws(() => systemPrompt({ ...niche, persona: undefined }, 'casual', 'French', 'tiktok', { goal: 'persona' }), /persona/);
    assert.doesNotMatch(systemPrompt(niche, 'casual'), /"follow"/);
});

test('follows are only kept on full watches and shown while some are left', () => {
    assert.equal(parseReply('{"on_niche":0.9,"watch":"full","follow":true}').plan.follow, true);
    assert.equal(parseReply('{"on_niche":0.9,"watch":"short","follow":true}').plan.follow, undefined);
    const base = { video: 1, image: Buffer.alloc(0), caption: '', isAd: false };
    assert.match(userText({ ...base, engagement: { likes: 0, likesAllowed: 1, saves: 0, savesAllowed: 0, follows: 1, followsAllowed: 2 } }), /follows 1\/2 allowed/);
    assert.doesNotMatch(userText({ ...base, engagement: { likes: 0, likesAllowed: 1, saves: 0, savesAllowed: 0, follows: 2, followsAllowed: 2 } }), /follows/);
});

test('the search query is a niche keyword, else a short description', () => {
    assert.equal(searchQuery(niche, [], () => 0), 'aidrama');
    assert.equal(searchQuery({ ...niche, keywords: [] }), 'animated AI dramas');
    assert.equal(searchQuery({ ...niche, keywords: [], description: 'x'.repeat(60) }), undefined);
});

test('warm-up runs are read from the run logs', async () => {
    const runs = await mkdtemp(path.join(os.tmpdir(), 'warmup-runs-'));
    try {
        const write = async (name: string, session: object, summary?: object) => {
            await mkdir(path.join(runs, name));
            await writeFile(path.join(runs, name, 'session.json'), JSON.stringify(session));
            if (summary) await writeFile(path.join(runs, name, 'summary.json'), JSON.stringify(summary));
        };
        await write('2026-11-28T07-00-00-000Z-tiktok-a', { udid: 'u1', startedAt: '2026-11-28T07:00:00Z' },
            { feedVideos: 40, feedOnNicheShare: 0.5, follows: 5, search: { query: 'ai story', videos: 6 }, meta: { warmup: { phase: 'niche', day: 3 } } });
        await write('2026-11-28T11-00-00-000Z-tiktok-a', { udid: 'u1', startedAt: '2026-11-28T11:00:00Z' },
            { feedVideos: 60, feedOnNicheShare: 0.6, follows: 4, meta: { warmup: { phase: 'niche', day: 3 } } });
        await write('2026-11-28T15-00-00-000Z-tiktok-a', { udid: 'u1', startedAt: '2026-11-28T15:00:00Z' }); // no summary yet
        await write('2026-11-28T16-00-00-000Z-tiktok-a', { udid: 'other', startedAt: '2026-11-28T16:00:00Z' }, { feedVideos: 9 });
        await write('2026-11-25T07-00-00-000Z-tiktok-a', { udid: 'u1', startedAt: '2026-11-25T07:00:00Z' }, { feedVideos: 9 }); // before the start
        const found = await warmupRuns('u1', '@a', { startedOn: '2026-11-26', timezone: 'Europe/Paris' }, runs);
        assert.equal(found.length, 2);
        assert.equal(searchedOn(found, '2026-11-28'), true);
        assert.equal(searchedOn(found, '2026-11-29'), false);
        assert.deepEqual(dailyFeedShare(found), [{ date: '2026-11-28', videos: 100, share: 0.56 }]);
    } finally {
        await rm(runs, { recursive: true, force: true });
    }
});

test('the TikTok plugin validates warm-up tasks', () => {
    const plugin = createTikTokPlugin({ warmupEntrypoint: '/example/warmup.js' });
    const registry = new PluginRegistry([plugin]);
    const request = (payload: object) => ({
        deviceUdid: 'device-12345678',
        task: { pluginId: plugin.id, taskType: 'warmup', taskVersion: 1, payload },
        timing: { kind: 'daily', localTime: '08:30', timezone: 'Europe/Paris' },
    });
    assert.deepEqual(registry.validate(request({ account: 'fitjulie' }) as never).task.payload, { account: '@fitjulie', apps: ['tiktok'], durationMinutes: 10, personality: 'casual' });
    assert.deepEqual(registry.validate(request({ account: '@a', apps: ['facebook', 'tiktok', 'instagram'] }) as never).task.payload.apps, ['tiktok', 'instagram', 'facebook']);
    assert.throws(() => registry.validate(request({ account: '@a', apps: ['snapchat'] }) as never), /snapchat/);
    assert.throws(() => registry.validate(request({ account: '@a', durationMinutes: 90 }) as never), /between 3 and 30/);
    assert.throws(() => registry.validate(request({}) as never), /account/);
    // Everyday sessions: random personality, a length range, and a skip chance.
    assert.deepEqual(registry.validate(request({
        account: '@a', apps: ['instagram'], personality: 'random', durationMinutes: 8, durationMinutesMax: 12, skipChance: 0.4,
    }) as never).task.payload, { account: '@a', apps: ['instagram'], durationMinutes: 8, personality: 'random', durationMinutesMax: 12, skipChance: 0.4 });
    assert.throws(() => registry.validate(request({ account: '@a', durationMinutes: 10, durationMinutesMax: 8 }) as never), /durationMinutesMax/);
    assert.throws(() => registry.validate(request({ account: '@a', skipChance: 1 }) as never), /skipChance/);
    assert.equal(plugin.tasks.find((task) => task.type === 'warmup')!.estimateDurationMs(
        { account: '@a', apps: ['tiktok'], durationMinutes: 8, durationMinutesMax: 12, personality: 'random' },
    ), Math.round(12 * 60_000 * 1.15) + 60_000);
});

test('a warm-up retry does not roll the skip chance again', async () => {
    const plugin = createTikTokPlugin({ warmupEntrypoint: '/example/warmup.js' });
    const task = plugin.tasks.find((item) => item.type === 'warmup')!;
    const payload = { account: '@a', apps: ['tiktok'], durationMinutes: 8, personality: 'random', skipChance: 0.5 };
    const envFor = async (attempt: number) => {
        let env: Record<string, string> = {};
        await task.execute({ attempt, device: { udid: 'u' }, runProcess: async (spec: { env: Record<string, string> }) => { env = spec.env; return { exitCode: 0 }; } } as never, payload as never);
        return env;
    };
    assert.equal((await envFor(1)).WARMUP_SKIP_CHANCE, '0.5');
    assert.equal((await envFor(2)).WARMUP_SKIP_CHANCE, undefined);
});

test('a random personality is mostly casual', () => {
    assert.deepEqual([0, 0.59, 0.6, 0.84, 0.85, 0.999].map((roll) => randomPersonality(() => roll)),
        ['casual', 'casual', 'engaged', 'engaged', 'skimmer', 'skimmer']);
});

test('an account without a warm-up runs a normal session', async () => {
    const device = { udid: 'u', name: 'p', pluginData: {} } as never;
    const plan = await planWarmupSession(device, '@a', undefined, niche);
    assert.equal(plan.mode, 'normal');
    assert.equal(plan.phase, 'done');
    assert.equal(plan.search, undefined);
});

test('the warm-up niche prompt watches what the persona enjoys instead of skipping it', () => {
    const prompt = systemPrompt(niche, 'casual', 'French', 'tiktok', { goal: 'niche', follows: true, noComments: true, realPerson: true });
    assert.match(prompt, /not a\s+filter/);
    assert.doesNotMatch(prompt, /off-niche, ads/);
    assert.match(prompt, /Paris barista/);
    assert.match(prompt, /one this person really enjoyed/);
    assert.match(prompt, /on-niche creators only/);
    const strict = systemPrompt(niche, 'casual', 'French', 'tiktok', { goal: 'niche', follows: true });
    assert.doesNotMatch(strict, /barista|really enjoyed|on-niche creators only/);
    // Without a persona there is no one to watch as: the strict rules stay.
    assert.doesNotMatch(systemPrompt({ ...niche, persona: undefined }, 'casual', 'French', 'tiktok', { realPerson: true }), /filter/);
    assert.match(systemPrompt(niche, 'casual', 'French', 'tiktok', { goal: 'persona', realPerson: true }), /does not skip everything/);
    assert.match(strict, /skip: off-niche, ads/);
});

test('warm-up apps always run TikTok, then Instagram, then Facebook', () => {
    assert.deepEqual(warmupApps(undefined), ['tiktok']);
    assert.deepEqual(warmupApps(['facebook', 'tiktok', 'instagram', 'tiktok']), ['tiktok', 'instagram', 'facebook']);
    assert.deepEqual(warmupApps('Facebook, instagram'), ['instagram', 'facebook']);
    assert.throws(() => warmupApps(['snapchat']), /snapchat/);
    assert.throws(() => warmupApps([]), /at least one/);
});

test('the Suivre pill is found on the name row, never in the caption', () => {
    const word = (text: string, x: number, y: number, confidence = 90) => ({ text, x, y, width: 60, height: 20, confidence });
    const width = 828;
    // Facebook, music line under the name: the pill sits between the two rows, its S split off.
    const facebook = [word('Moment', 150, 1000), word('Doux', 300, 1000), word('Sui', 640, 1024, 60), word('uivre', 660, 1030, 16),
        word('Moment', 190, 1050), word('Audio', 400, 1050), word('Partie-2...', 30, 1120)];
    assert.equal(followWordFromWords(facebook, width)?.text, 'uivre');
    // The i read as an l.
    assert.equal(followWordFromWords([word('Poupée', 150, 1000), word('ulvre', 660, 1000, 51)], width)?.text, 'ulvre');
    // A caption line saying "Suivre" starts at the left edge: not the button.
    assert.equal(followWordFromWords([word('Abonne-toi', 30, 1100), word('et', 200, 1100), word('Suivre', 500, 1100)], width), undefined);
    // Already following.
    assert.equal(followWordFromWords([word('prankeur2ruee', 150, 1000), word('Suivi(e)', 430, 1000)], width), undefined);
    // Too far left to be the pill.
    assert.equal(followWordFromWords([word('Suivre', 150, 1000)], width), undefined);
});
