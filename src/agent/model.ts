// Decides one video through a vision model on OpenRouter: one stateless call
// per video (niche + current screenshot + caption), answered with a small JSON
// plan. Faster and cheaper than an interactive Claude Code session because
// nothing accumulates between videos and the model does not reason.

import { z } from 'zod';

import type { AgentPlan } from './plan.js';
import type { Observation } from './session.js';
import type { Personality } from '../tiktok/doomscroll-profile.js';
import type { Niche } from '../tiktok/niche.js';

export const DEFAULT_AGENT_MODEL = 'deepseek/deepseek-v4.1-flash-1017';
const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
const REQUEST_TIMEOUT_MS = 8_000;

/** Apps the agentic doomscroll can drive. */
export const AGENT_APPS = ['tiktok', 'facebook', 'instagram'] as const;
export type AgentApp = (typeof AGENT_APPS)[number];

/** Per-app wording of the prompt. Only TikTok can save from the feed. */
const APP_PROMPTS: Record<AgentApp, { feed: string; canSave: boolean; canComment: boolean; foreign: (language: string) => string[]; skip: string }> = {
    tiktok: {
        feed: 'TikTok feed',
        canSave: true,
        canComment: false,
        foreign: (language) => [
            `- foreign: true when the video is not in ${language}. A translation link under the caption ("Voir l'original",`,
            `  "Voir la traduction", "See original", "See translation") always means foreign. Foreign videos are skipped.`,
        ],
        skip: '- skip: off-niche, ads (AD / Publicité), shop promos (Commission payée), LIVE previews, follow cards.',
    },
    facebook: {
        feed: 'Facebook Reels feed',
        canSave: false,
        canComment: true,
        foreign: (language) => [
            `- foreign: true when the video is not in ${language}. A translation link under the caption ("Afficher l'original",`,
            `  "Voir la traduction", "See original", "See translation") always means foreign. Foreign videos are skipped.`,
        ],
        skip: '- skip: off-niche, ads (Sponsorisé / Sponsored), shop links, LIVE previews, suggestion cards.',
    },
    instagram: {
        feed: 'Instagram Reels feed',
        canSave: false,
        canComment: true,
        foreign: (language) => [
            `- foreign: true when the video is not in ${language}. A translation link under the caption ("Voir la traduction",`,
            `  "See translation") always means foreign. Foreign videos are skipped.`,
        ],
        skip: '- skip: off-niche, ads (Sponsorisé(e) / Sponsored), shop links, suggestion and survey cards, Threads posts.',
    },
};

/** How the account comments: who it is and how it texts. */
export function commentRules(niche: Niche, language: string): string[] {
    return [
        '- comment: null almost always. Only on a "full" video, and only when the video shows comments done vs allowed with',
        '  some left (no comments line: null). Then write one comment as this person:',
        `  ${niche.persona ?? 'a regular person scrolling on their phone'}.`,
        `  Write it the way she would text a friend in ${language}: all lowercase, no punctuation at all, no emojis, 2 to 10 words,`,
        '  casual and real, texting shortcuts are fine sometimes. React to something specific happening in this video.',
        '  Not polite, not enthusiastic-marketing, no "merci pour le partage", nothing generic ("super video", "trop bien"),',
        '  no questions to the creator, no hashtags, no mentions, no links.',
    ];
}

/**
 * What a session teaches the feed: the account's niche, or (first warm-up
 * phase) who the person is, from the niche's persona.
 */
export type ScrollGoal = 'niche' | 'persona';

export interface PromptOptions {
    goal?: ScrollGoal;
    /** The session follows creators (warm-up): the reply gets a "follow" field. */
    follows?: boolean;
    /** Opt in to comments on apps where they are off by default (TikTok `--comments`). `noComments` still wins. */
    comments?: boolean;
    /** Never ask for comments, even on apps that can comment (warm-up). */
    noComments?: boolean;
    /** The model gets no OCR caption text, only the screenshot and the caption crop (the code still reads it, in parallel). */
    noOcrText?: boolean;
    /**
     * Warm-up: watch like the person behind a fresh account, not a filter. Off-niche
     * videos the persona would enjoy are watched (now and then fully, with a like)
     * instead of skipped, so a cold feed isn't ten minutes of flicking.
     */
    realPerson?: boolean;
}

/**
 * Warm-up rules: a fresh account's feed is mostly off-niche, and a person who
 * skipped all of it would look like a bot. Videos the persona enjoys are watched;
 * on_niche still scores the niche (persona phase: the persona), so stats hold.
 */
function realPersonRules(niche: Niche, goal: ScrollGoal, skip: string): string[] {
    // The app's skip line, without "off-niche": here off-niche alone is no reason to skip.
    const skipLine = skip.replace('off-niche, ', '');
    if (goal === 'persona') {
        return [
            'This is a fresh account and its feed is random: a real person does not skip everything.',
            `${skipLine.replace(/\.$/, '')}, and what this person would flick past.`,
            '- short: anything this person might find mildly fun or interesting, or unsure.',
            '- full: clearly something this person enjoys.',
        ];
    }
    return [
        'This is a fresh account and its feed is not on the niche yet: watch like the real person behind it, not a',
        `filter. The person: ${niche.persona}`,
        `${skipLine.replace(/\.$/, '')}, and what this person would not care about.`,
        '- short: off-niche but something this person would enjoy day to day (on_niche stays low), or unsure.',
        '- full: clearly on-niche; also about one in four of the off-niche videos this person would really enjoy.',
    ];
}

/** Throws when the niche can't drive a session with this goal. */
export function assertGoalFits(niche: Niche, goal: ScrollGoal): void {
    if (goal === 'persona' && !niche.persona) {
        throw new Error('The persona warm-up phase needs a persona: add one to the account\'s niche (device page → Niches)');
    }
}

export function systemPrompt(
    niche: Niche, personality: Personality, language = 'French', app: AgentApp = 'tiktok', options: PromptOptions = {},
): string {
    const wording = APP_PROMPTS[app];
    const goal = options.goal ?? 'niche';
    assertGoalFits(niche, goal);
    const canComment = (wording.canComment || options.comments === true) && !options.noComments;
    const realPerson = options.realPerson === true && (goal === 'persona' || Boolean(niche.persona));
    const likeWhat = realPerson && goal === 'niche'
        ? 'clearly on-niche video, or a "full" one this person really enjoyed'
        : 'clearly on-niche video';
    const fields = [
        '"verification": true|false, "foreign": true|false, "on_niche": 0..1, "watch": "skip"|"short"|"full", "like": true|false',
        ...(wording.canSave ? ['"save": true|false'] : []),
        ...(options.follows ? ['"follow": true|false'] : []),
        ...(canComment ? ['"comment": "text"|null'] : []),
    ];
    const teaching = goal === 'persona'
        ? 'teaching its algorithm who this person is: the everyday things they would genuinely enjoy watching'
        : 'teaching its algorithm a niche';
    const target = goal === 'persona'
        ? [
            'niche (for now): whatever this person would enjoy day to day. Judge loosely: a real person has several broad',
            `interests (their age, job, city, hobbies, humour, food...), not one topic. The person: ${niche.persona}`,
        ]
        : [
            `niche: ${niche.description}`,
            niche.keywords.length ? `keywords: ${niche.keywords.join(', ')}` : '',
        ];
    return [
        `You scroll a ${wording.feed} for one account (a ${personality} viewer), ${teaching}.`,
        options.noOcrText
            ? 'For each video you get a screenshot and a full-resolution crop of its caption area. Reply with JSON only:'
            : 'For each video you get a screenshot, a full-resolution crop of its caption area, and noisy OCR caption text. Reply with JSON only:',
        `{${fields.join(', ')}}`,
        '- verification: true only when the screen is not a video but a check by the app: a captcha (puzzle piece, slider,',
        '  "select the objects"), "confirm it\'s you" / "confirmez que c\'est vous", an identity or security check, suspected',
        '  automated behaviour, an account locked or blocked, or a "try again later" block. Otherwise false (almost always).',
        ...wording.foreign(language),
        ...(realPerson
            ? realPersonRules(niche, goal, wording.skip)
            : [wording.skip, '- short: unsure or loosely related.', '- full: clearly on-niche.']),
        ...(wording.canSave
            ? [
                '- like / save: only on "full" videos. Each video shows likes done vs allowed: when below the allowance, like a',
                `  ${likeWhat}; at the allowance, do not like. Save the same way, standout videos only.`,
            ]
            : [
                '- like: only on "full" videos. Each video shows likes done vs allowed: when below the allowance, like a',
                `  ${likeWhat}; at the allowance, do not like.`,
            ]),
        ...(options.follows
            ? [
                '- follow: only on a "full" video, and only when the video shows follows done vs allowed with some left',
                '  (no follows line: false). Then true when the creator clearly posts this kind of video, someone this',
                `  account would follow${realPerson && goal === 'niche' ? ' (on-niche creators only)' : ''}. Never follow ads, shops or brands.`,
            ]
            : []),
        ...(canComment ? commentRules(niche, language) : []),
        'The image wins when it disagrees with the OCR text. Anything matching "avoid" is a skip.',
        ...target,
        niche.avoid.length ? `avoid: ${niche.avoid.join(', ')}` : '',
    ].filter(Boolean).join('\n');
}

/** What the model sees for one video. The caption crop is missing from runs recorded before it existed. */
/** Without `caption` (OCR text not read yet) the caption line is left out. */
export type DecisionInput = Pick<Observation, 'video' | 'image' | 'isAd' | 'engagement'> & { caption?: string; captionImage?: Buffer };

export function userText(observation: DecisionInput): string {
    const e = observation.engagement;
    return [
        `video ${observation.video}${observation.isAd ? ' · AD' : ''}`,
        [
            `likes ${e.likes}/${e.likesAllowed} allowed`,
            ...(e.savesAllowed > 0 ? [`saves ${e.saves}/${e.savesAllowed} allowed`] : []),
            // Only shown while one is left, so the model isn't tempted otherwise.
            ...((e.commentsAllowed ?? 0) > (e.comments ?? 0) ? [`comments ${e.comments ?? 0}/${e.commentsAllowed} allowed`] : []),
            ...((e.followsAllowed ?? 0) > (e.follows ?? 0) ? [`follows ${e.follows ?? 0}/${e.followsAllowed} allowed`] : []),
        ].join(' · '),
        ...(observation.caption === undefined ? [] : [observation.caption ? `caption (OCR, noisy): ${observation.caption}` : 'caption: (none read)']),
    ].join('\n');
}

const Reply = z.object({
    verification: z.boolean().optional().catch(false),
    foreign: z.boolean().optional().catch(false),
    on_niche: z.coerce.number().min(0).max(1).catch(0),
    watch: z.enum(['skip', 'short', 'full']),
    like: z.boolean().optional().catch(false),
    save: z.boolean().optional().catch(false),
    comment: z.string().nullable().optional().catch(null),
    follow: z.boolean().optional().catch(false),
});

/**
 * Turns the model's reply into a plan; like timings are chosen here, not by
 * the model. A video not in the account's language is always skipped.
 */
export function parseReply(text: string, random: () => number = Math.random): { plan: AgentPlan; foreign: boolean; verification?: true } {
    const json = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    const raw = JSON.parse(json) as unknown;
    // A verification screen: the session stops before acting (see runSession), so the plan is only a placeholder,
    // and the rest of the reply may be missing.
    if (raw !== null && typeof raw === 'object' && (raw as { verification?: unknown }).verification === true) return { plan: { onNiche: 0, watch: 'skip', likeAtMs: null, save: false }, foreign: false, verification: true };
    const reply = Reply.parse(raw);
    const foreign = reply.foreign === true;
    if (foreign) return { plan: { onNiche: 0, watch: 'skip', likeAtMs: null, save: false }, foreign };
    const engaged = reply.watch === 'full';
    return {
        plan: {
            onNiche: reply.on_niche,
            watch: reply.watch,
            likeAtMs: engaged && reply.like ? Math.round(2000 + random() * 10_000) : null,
            save: engaged && reply.save === true,
            ...(engaged && reply.comment ? { comment: reply.comment } : {}),
            ...(engaged && reply.follow === true ? { follow: true } : {}),
        },
        foreign,
    };
}

/** Which model image an image part of the request carried (see ModelImageParams in session.ts). */
export type ModelImageRef = 'screen' | 'caption';

/**
 * The request as sent, with each image replaced by `{ image: 'screen' | 'caption' }`:
 * the row's `modelInput` says how to rebuild it from the full frame.
 */
export interface ModelRequestRecord {
    endpoint: string;
    body: Record<string, unknown>;
}

export interface ModelDecision {
    plan: AgentPlan;
    /** The video is not in the account's language (so the plan is a skip). */
    foreign: boolean;
    /** The model sees a verification screen (captcha, identity check, block): the session must stop. */
    verification?: true;
    ms: number;
    provider?: string;
    /** What was sent, images by reference (for the dataset row). */
    request?: ModelRequestRecord;
    /** The model's reply text, as received. */
    raw?: string;
}

/** An answer that came back but could not be read as a plan; keeps what was sent and received. */
export class ModelReplyError extends Error {
    constructor(message: string, readonly request: ModelRequestRecord, readonly raw: string | undefined, readonly ms: number, readonly provider?: string) {
        super(message);
        this.name = 'ModelReplyError';
    }
}

/**
 * The OpenRouter request body for one video. `image` turns each model image
 * into its message part: a data URL to send, a reference to record.
 */
export function requestBody(
    model: string, system: string, observation: DecisionInput,
    image: (ref: ModelImageRef, bytes: Buffer) => Record<string, unknown>,
): Record<string, unknown> {
    return {
        model,
        // Room for a short comment on top of the plan.
        max_tokens: 160,
        temperature: 0.2,
        reasoning: { enabled: false },
        // Route to the provider currently answering fastest.
        provider: { sort: 'latency' },
        response_format: { type: 'json_object' },
        messages: [
            { role: 'system', content: system },
            {
                role: 'user',
                content: [
                    image('screen', observation.image),
                    ...(observation.captionImage ? [image('caption', observation.captionImage)] : []),
                    { type: 'text', text: userText(observation) },
                ],
            },
        ],
    };
}

/** Anything that decides a video like the model does: the OpenRouter decider, or Farm Bench's scripted one (src/bench/scripted-decider.ts). */
export interface Decider {
    decide(observation: DecisionInput): Promise<ModelDecision>;
}

export class OpenRouterDecider implements Decider {
    constructor(
        private readonly apiKey: string,
        private readonly model: string,
        private readonly system: string,
    ) {}

    async decide(observation: DecisionInput): Promise<ModelDecision> {
        const started = performance.now();
        const request: ModelRequestRecord = {
            endpoint: ENDPOINT,
            body: requestBody(this.model, this.system, observation, (ref) => ({ type: 'image_url', image: ref })),
        };
        const response = await fetch(ENDPOINT, {
            method: 'POST',
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(requestBody(this.model, this.system, observation, (_ref, bytes) => ({
                type: 'image_url', image_url: { url: `data:image/jpeg;base64,${bytes.toString('base64')}` },
            }))),
        });
        const body = await response.json() as {
            choices?: Array<{ message?: { content?: string } }>;
            provider?: string;
            error?: { message?: string };
        };
        if (!response.ok) throw new Error(`OpenRouter ${response.status}: ${body.error?.message ?? 'request failed'}`);
        const raw = body.choices?.[0]?.message?.content;
        const ms = Math.round(performance.now() - started);
        let parsed: ReturnType<typeof parseReply>;
        try {
            parsed = parseReply(raw ?? '');
        } catch (error) {
            throw new ModelReplyError(`unreadable reply: ${error instanceof Error ? error.message : String(error)}`, request, raw, ms, body.provider);
        }
        const { plan, foreign, verification } = parsed;
        return {
            plan, foreign, ...(verification ? { verification } : {}), ms, ...(body.provider ? { provider: body.provider } : {}),
            request, ...(raw !== undefined ? { raw } : {}),
        };
    }
}
