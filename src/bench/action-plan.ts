// What a scripted Farm Bench run plans to do, and what the farm then did
// (docs/farm-bench-round-2-plan.md step 3). Pure: no files, no device.
//
// Over the videos the farm carries out (the first `videos` screens of the
// swipe order) the scripted decider plans each kind of action once, where the
// screens allow it: like, save, follow with the +, follow from the profile,
// comment (typing). Each action gets its own video, the earliest one that can
// take it (the most demanding actions pick first; a like with no video left
// goes with the save, like a person who likes and saves); the other videos are
// watched briefly or skipped, in turn. Screens labelled `skip-…` (and
// tap-past prompts) are always skipped. The same scenario (same screens, same
// --seed, same --videos) gives the same plan.

import type { AgentPlan } from '../agent/plan.js';
import type { BenchApp } from './screens.js';
import type { Scenario, ScenarioScreen } from './scenario.js';

export const BENCH_ACTIONS = ['like', 'save', 'follow-plus', 'follow-profile', 'comment'] as const;
export type BenchAction = (typeof BENCH_ACTIONS)[number];

export const ACTION_LABELS: Record<BenchAction, string> = {
    like: 'Like',
    save: 'Save',
    'follow-plus': 'Follow with the +',
    'follow-profile': 'Follow from the profile',
    comment: 'Comment (typing)',
};

/** What each app's adapter can do (src/<app>/agent-adapter.ts: canSave, comment, followModes). A test keeps them in step. */
export interface AppActions {
    save: boolean;
    comment: boolean;
    followModes: ReadonlyArray<'plus' | 'profile'>;
}

export const BENCH_APP_ACTIONS: Record<BenchApp, AppActions> = {
    tiktok: { save: true, comment: true, followModes: ['plus', 'profile'] },
    instagram: { save: false, comment: true, followModes: ['plus'] },
    facebook: { save: false, comment: true, followModes: ['plus'] },
};

/** The comment the scripted decider leaves: already in the farm's comment style (lowercase, no punctuation). */
export const SCRIPTED_COMMENT = 'trop bien cette video';
/** When the like lands after the decision (the session adds its own jitter). */
export const LIKE_AT_MS = 900;

export interface PlannedAction {
    action: BenchAction;
    /** The screen it is planned on; absent when not possible. */
    screenId?: string;
    /** That screen's place in the swipe order (0 = first). */
    position?: number;
    /** Why the scenario can't support it. */
    notPossible?: string;
}

export type ScreenRole = BenchAction | 'like+save' | 'watch' | 'skip' | 'label-skip';

export interface PlannedScreen {
    position: number;
    screenId: string;
    role: ScreenRole;
    plan: AgentPlan;
}

export interface ScriptedRunPlan {
    app: BenchApp;
    videos: number;
    actions: PlannedAction[];
    screens: PlannedScreen[];
}

type Screens = Pick<Scenario, 'screens' | 'order'>;

const find = (scenario: Pick<Scenario, 'screens'>, id: string | undefined) => (id ? scenario.screens.find((entry) => entry.id === id) : undefined);

/** Whether the screen's comment button opens a comment sheet the farm can type in. */
export function canCommentOn(screen: ScenarioScreen, scenario: Pick<Scenario, 'screens'>): boolean {
    if (!screen.controls.comment) return false;
    return Boolean(find(scenario, screen.next.comment)?.textInput);
}

/** Whether the creator's name opens a profile with a Follow button on it. */
export function canFollowFromProfile(screen: ScenarioScreen, scenario: Pick<Scenario, 'screens'>): boolean {
    if (!screen.controls.profile) return false;
    return Boolean(find(scenario, screen.next.profile)?.controls.follow);
}

/** A screen the farm must skip whatever the plan: an ad, shop post or card by its label, or a one-time prompt. */
export function labelSkips(screen: ScenarioScreen): boolean {
    return Boolean(screen.decision?.startsWith('skip-') || screen.decision === 'tap-past' || screen.tapPast);
}

/** Whether this screen can take this action (ignoring the app's abilities). */
function fits(action: BenchAction, screen: ScenarioScreen, scenario: Screens): boolean {
    switch (action) {
        case 'like': return Boolean(screen.controls.like) && screen.controls.like!.on !== true;
        case 'save': return Boolean(screen.controls.save) && screen.controls.save!.on !== true;
        case 'follow-plus': return Boolean(screen.controls.follow);
        case 'follow-profile': return canFollowFromProfile(screen, scenario);
        case 'comment': return canCommentOn(screen, scenario);
    }
}

const APP_NAMES: Record<BenchApp, string> = { tiktok: 'TikTok', instagram: 'Instagram', facebook: 'Facebook' };

function appCannot(action: BenchAction, app: BenchApp, abilities: AppActions, comment: boolean): string | undefined {
    const name = APP_NAMES[app];
    switch (action) {
        case 'save': return abilities.save ? undefined : `${name} can't save from the feed`;
        case 'follow-plus': return abilities.followModes.includes('plus') ? undefined : `${name} has no follow button on the video`;
        case 'follow-profile': return abilities.followModes.includes('profile') ? undefined : `${name} doesn't follow from profiles yet`;
        case 'comment':
            if (!abilities.comment) return `${name} can't comment`;
            return comment ? undefined : 'no comment text (model decisions)';
        default: return undefined;
    }
}

function missingScreen(action: BenchAction, videos: number, app: BenchApp): string {
    const within = `in the first ${videos} videos`;
    const name = APP_NAMES[app];
    switch (action) {
        case 'like': return `no video with a like button that is off ${within}`;
        case 'save': return `no video with a save button that is off ${within}`;
        case 'follow-plus': return `no video with a Follow + (\`follow\` button) ${within}`;
        case 'follow-profile': return `no video ${within} whose creator name (\`profile\`) links to a creator profile with a Follow button: ${name} creator profile screens at phone size are missing (docs/bench-screens.md)`;
        case 'comment': return app === 'tiktok'
            ? `no video ${within} whose comment button links to a comment sheet with a text box: a TikTok comment sheet screen is missing (docs/bench-screens.md)`
            : `no video ${within} whose comment button links to a comment sheet with a text box: link a video's comment to ${app}-comment-sheet-empty on the Screens page (docs/bench-replay.md, "Instagram and Facebook")`;
    }
}

/** Most demanding first, so a screen that can take a rare action isn't spent on a like. */
const PICK_ORDER: readonly BenchAction[] = ['comment', 'follow-profile', 'follow-plus', 'save', 'like'];

function planFor(role: ScreenRole, comment: string | undefined): AgentPlan {
    switch (role) {
        case 'like': return { onNiche: 0.85, watch: 'short', likeAtMs: LIKE_AT_MS, save: false };
        case 'save': return { onNiche: 0.85, watch: 'short', likeAtMs: null, save: true };
        case 'like+save': return { onNiche: 0.9, watch: 'short', likeAtMs: LIKE_AT_MS, save: true };
        // Follows and comments only follow a full watch (session.ts, plan.ts).
        case 'follow-plus': return { onNiche: 0.9, watch: 'full', likeAtMs: null, save: false, follow: true, followHow: 'plus' };
        case 'follow-profile': return { onNiche: 0.9, watch: 'full', likeAtMs: null, save: false, follow: true, followHow: 'profile' };
        case 'comment': return { onNiche: 0.9, watch: 'full', likeAtMs: null, save: false, comment: comment ?? null };
        case 'watch': return { onNiche: 0.6, watch: 'short', likeAtMs: null, save: false };
        case 'skip': return { onNiche: 0.2, watch: 'skip', likeAtMs: null, save: false };
        case 'label-skip': return { onNiche: 0, watch: 'skip', likeAtMs: null, save: false };
    }
}

/** The run's plan. `comment`: the text to leave (undefined: no comment planned). Pure and deterministic. */
export function planScriptedRun(
    scenario: Screens,
    options: { app: BenchApp; videos: number; comment?: string; abilities?: AppActions },
): ScriptedRunPlan {
    const abilities = options.abilities ?? BENCH_APP_ACTIONS[options.app];
    const videos = Math.max(0, Math.min(options.videos, scenario.order.length));
    const played = scenario.order.slice(0, videos).map((id, position) => ({ position, screen: find(scenario, id) }))
        .filter((entry): entry is { position: number; screen: ScenarioScreen } => entry.screen !== undefined);
    const free = played.filter((entry) => !labelSkips(entry.screen));
    const taken = new Map<string, BenchAction | 'like+save'>();
    const byAction = new Map<BenchAction, PlannedAction>();
    for (const action of PICK_ORDER) {
        const cannot = appCannot(action, options.app, abilities, options.comment !== undefined);
        if (cannot) {
            byAction.set(action, { action, notPossible: cannot });
            continue;
        }
        const fitting = free.filter((entry) => fits(action, entry.screen, scenario));
        let pick = fitting.find((entry) => !taken.has(entry.screen.id));
        // No video left for the like: on the saved video, before the save.
        if (!pick && action === 'like') pick = fitting.find((entry) => taken.get(entry.screen.id) === 'save');
        if (pick) {
            taken.set(pick.screen.id, taken.get(pick.screen.id) === 'save' ? 'like+save' : action);
            byAction.set(action, { action, screenId: pick.screen.id, position: pick.position });
        } else {
            byAction.set(action, {
                action,
                notPossible: fitting.length ? `every video that could take it already has another action (try more --videos)` : missingScreen(action, videos, options.app),
            });
        }
    }
    let other = 0;
    const screens: PlannedScreen[] = [];
    const seen = new Set<string>();
    for (const { position, screen } of played) {
        if (seen.has(screen.id)) continue;
        seen.add(screen.id);
        let role: ScreenRole;
        if (labelSkips(screen)) role = 'label-skip';
        else if (taken.has(screen.id)) role = taken.get(screen.id)!;
        else role = other++ % 2 === 0 ? 'watch' : 'skip';
        screens.push({ position, screenId: screen.id, role, plan: planFor(role, options.comment) });
    }
    return { app: options.app, videos, actions: BENCH_ACTIONS.map((action) => byAction.get(action)!), screens };
}

/** The plan as lines for the terminal. */
export function describeRunPlan(plan: ScriptedRunPlan): string[] {
    const actions = plan.actions.map((entry) => entry.screenId
        ? `${ACTION_LABELS[entry.action]}: video ${entry.position! + 1} (${entry.screenId})`
        : `${ACTION_LABELS[entry.action]}: not possible: ${entry.notPossible}`);
    const roles: Record<ScreenRole, string> = {
        like: 'like', save: 'save', 'like+save': 'like and save', 'follow-plus': 'follow +', 'follow-profile': 'follow from profile', comment: 'comment',
        watch: 'watch briefly', skip: 'skip', 'label-skip': 'skip (label)',
    };
    return [...actions, ...plan.screens.map((entry) => `${entry.position + 1}. ${entry.screenId}: ${roles[entry.role]}`)];
}

// ---------------------------------------------------------------------------
// What the farm did

/** What a video row of the farm (decisions.jsonl) says it did. */
export interface FarmActions {
    liked?: boolean;
    saved?: boolean;
    followed?: { how?: string; verified?: boolean; error?: string };
    commented?: { text?: string; verified?: boolean; error?: string };
}

export interface ActionOutcome {
    action: BenchAction;
    planned: boolean;
    done: boolean;
    /** Planned on this screen, or why not possible. */
    screenId?: string;
    notPossible?: string;
    /** In words: "not confirmed", the error, "typed; not sent: …". */
    detail?: string;
}

/**
 * Each planned action against the farm's rows. A comment counts as done once
 * its text reached the text box (`typed`): the bench screen is a still image,
 * so TikTok's send button can't appear after typing.
 */
export function actionOutcomes(
    plan: Pick<ScriptedRunPlan, 'actions'>,
    rows: ReadonlyArray<{ screenId?: string; done?: FarmActions }>,
    typed: readonly string[] = [],
): ActionOutcome[] {
    return plan.actions.map((entry) => {
        if (!entry.screenId) return { action: entry.action, planned: false, done: false, notPossible: entry.notPossible ?? 'not planned' };
        const onScreen = rows.filter((row) => row.screenId === entry.screenId).map((row) => row.done ?? {});
        const base = { action: entry.action, planned: true, screenId: entry.screenId };
        if (!onScreen.length) return { ...base, done: false, detail: 'the farm never showed this screen as a video' };
        switch (entry.action) {
            case 'like':
            case 'save': {
                const key = entry.action === 'like' ? 'liked' : 'saved';
                const done = onScreen.some((row) => row[key] === true);
                return { ...base, done, ...(done ? {} : { detail: `not ${key} (dropped, or the button was not found)` }) };
            }
            case 'follow-plus':
            case 'follow-profile': {
                const how = entry.action === 'follow-plus' ? 'plus' : 'profile';
                const follow = onScreen.map((row) => row.followed).find((value) => value !== undefined);
                if (!follow) return { ...base, done: false, detail: 'no follow attempted' };
                if (follow.error) return { ...base, done: false, detail: follow.error };
                if (follow.how !== how) return { ...base, done: false, detail: `followed with ${follow.how ?? '?'} instead` };
                return { ...base, done: true, ...(follow.verified ? {} : { detail: 'not confirmed (the bench screen does not change)' }) };
            }
            case 'comment': {
                const comment = onScreen.map((row) => row.commented).find((value) => value !== undefined);
                if (!comment) return { ...base, done: false, detail: 'no comment attempted' };
                const reached = comment.text !== undefined && typed.includes(comment.text);
                if (!comment.error) return { ...base, done: true, ...(comment.verified ? {} : { detail: 'not confirmed' }) };
                return reached
                    ? { ...base, done: true, detail: `typed; not sent: ${comment.error}` }
                    : { ...base, done: false, detail: comment.error };
            }
        }
    });
}
