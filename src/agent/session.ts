import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';

import { resolveDeviceCoordinates } from '../devices/coordinates.js';
import { startCaptureLog, stopCaptureLog, captureLogFor, type CaptureLog } from '../devices/eyes/capture-log.js';
import type { HumanSwipe } from '../devices/humanize.js';
import { openPhone } from '../devices/open-phone.js';
import { imageExtension, type AppSession, type Phone, type PhoneBackend, type PhoneEyesKind, type PhoneTouch } from '../devices/phone.js';
import { activeDevices, loadRegisteredDevices, type RegisteredDevice } from '../devices/registry.js';
import { resolveSwipeStyle, SwipeGenerator, type SwipeProfile, type SwipeStyle } from '../devices/swipe-profiles.js';
import { ReelWatchTracker } from '../facebook/reels-progress.js';
import { appLaunchSettleMs, performSwipe, tapCoordinate, unlockPhone } from '../tiktok/actions.js';
import { adFromWords, readCaptionWords } from '../tiktok/ad-detection.js';
import { AppStuckError, commentAllowance, commentChance, commentOpen, commentWarmupMs } from './comment.js';
import type { AgentApp, ScrollGoal } from './model.js';
import {
    boostSearchPlan, captionText, engagementAllowance, frameAutoSkip, finalLingerMs, FULL_WATCH_CAP_MS, isSearchMatch, MIN_ACTION_GAP_MS, reactionPoints, sameCaption, SEARCH_BOOST,
    sessionLengthMs, SHOP_POST, swipeRecord, timePlan,
    type AgentPlan, type ProgressReaction, type SwipeRecord,
} from './plan.js';
import { PROFILES, type Personality } from '../tiktok/doomscroll-profile.js';
import { nicheForAccount, normalizeHandle, type Niche } from '../tiktok/niche.js';
import type { OcrWord } from '../tiktok/ocr.js';
import { coordinateProfile } from '../tiktok/runtime-settings.js';
import { followAllowance } from '../tiktok/warmup.js';
import { runStatsLine, writeRunReport } from './report.js';
import { datasetRow, frameRecord, type ArrivalRecord, type DecisionRecord, type FrameRecord, type HandledScreenRecord, type TapRecord } from './dataset.js';
import { FrameEvidence, withEvidence } from './evidence.js';
import { buildModelImages, modelImageParams, type CaptionCrop, type ModelImageParams } from './model-images.js';
import { AccountPausedError, loadPauses, pauseAccount, pauseFor, readWholeScreen } from './verification.js';
import { ensurePreflight, recordSessionEnd } from './preflight.js';
import { earlyDecideEnabled, type SessionSource, type Span, type VideoSpans } from './trace.js';

// One agentic doomscroll session on one phone, for any short-video feed
// (TikTok, Facebook Reels, Instagram Reels): observe a video, take the
// model's plan, carry it out with humanized gestures, swipe, repeat. The
// app-specific parts (opening the feed, finding the like/save buttons,
// reading progress, spotting ads and cards, swipe coordinates) sit behind
// a small adapter per app.

export function envInteger(name: string, fallback: number, min: number, max: number): number {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return fallback;
    const value = Number.parseInt(raw, 10);
    if (!Number.isSafeInteger(value) || value < min || value > max) {
        throw new Error(`${name} must be an integer between ${min} and ${max}; received ${raw}`);
    }
    return value;
}

/**
 * Wait after a swipe before the screenshot. 0: on Facebook the feed had
 * already stopped in the first screenshot after the finger lifted (5 swipes
 * measured), and a screenshot takes 250-500 ms anyway. Raise it with
 * AGENT_SETTLE_MS if a screenshot ever catches the feed mid-scroll.
 */
const SETTLE_MS = envInteger('AGENT_SETTLE_MS', 0, 0, 5000);
/** Width of the JPEG sent to the model; smaller = fewer tokens. */
const IMAGE_WIDTH = envInteger('AGENT_IMAGE_WIDTH', 384, 160, 1200);
const IMAGE_QUALITY = envInteger('AGENT_IMAGE_QUALITY', 60, 20, 95);
/*
 * Screenshots come from the phone's eyes (phone.eyes.frame()). On a WDA phone
 * they are MJPEG frames; openPhone sets that stream to full resolution while
 * the app session is open (src/devices/wda/stream-settings.ts).
 */
/** JPEG quality of a WDA phone's stream frames. Only read here for the label in session.json; openPhone applies it. */
const FRAME_QUALITY = envInteger('AGENT_FRAME_QUALITY', 80, 30, 100);
/**
 * AGENT_FRAME_COMPARE=1: also take a lossless screenshot right after each
 * video's frame and read it the same way, so the runner can judge both
 * (src/agent/frame-compare.ts). Slows each video by the extra grab.
 */
const FRAME_COMPARE = process.env.AGENT_FRAME_COMPARE === '1';
/**
 * A like or save on a `full` watch never lands sooner than this after the
 * decision, even when the bar is already past its point (a long decision on a
 * short video): a person takes a moment to react.
 */
const REACTION_MIN_DELAY_MS = 1500;
/** Extra swipes when the feed did not move on (same video as before). */
export const MAX_SWIPE_RETRIES = 2;
/**
 * Wait before looking again when a swipe seems not to have moved the feed:
 * a slow grab can return a frame from before the swipe, and swiping again
 * on it would skip a video unseen.
 */
export const STALE_RECHECK_MS = 400;
/** Screens in a row without the feed's controls before stopping: we probably left the feed. */
const MAX_CARDS_IN_A_ROW = 6;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)));

/** What the session hands an adapter to act on the phone. */
export interface AppContext {
    /** The app opened for automation (closed by disconnectApp). */
    app: AppSession;
    /** The phone: eyes, hands and the skills (typing, unlock, lock). */
    phone: Phone;
    /** Taps and swipes on the phone: phone.hands.perform (the bench wraps it to time every touch). */
    touch: PhoneTouch;
    device: RegisteredDevice;
    coordinates: ReturnType<typeof resolveDeviceCoordinates>;
    /** Screen scale (points → pixels). */
    scale: number;
    window: { width: number; height: number };
    /** The screen now: phone.eyes.frame() (the bench wraps it to time every capture). */
    screenshot(): Promise<Buffer>;
}

/** What an adapter reads off a fresh video's screenshot. */
export interface VideoInspection {
    isAd: boolean;
    /** Skip without asking the model: 'card' (surely not a video), 'foreign' (translated caption), ... */
    autoSkip?: string;
    /** The feed's controls weren't found (the model still judges unless autoSkip says otherwise); many in a row stops the session. */
    noControls?: boolean;
    /** Tells one video from the next, when the app exposes it. */
    reelId?: string;
}

export interface TapTarget { x: number; y: number }

/** The like (and save) buttons right now, with whether they are already on. */
export interface EngagementTargets {
    like?: TapTarget & { liked: boolean };
    save?: TapTarget & { saved: boolean };
}

export type { CaptionCrop } from './model-images.js';

/**
 * A one-off full-screen app prompt (e.g. TikTok's ads consent choice) that
 * swipes don't get past. The session taps the chosen option before the frame
 * is treated as a video (see passAppScreens).
 */
export interface AppScreen {
    /** In the dataset and file names, e.g. 'tiktok-ads-choice'. */
    readonly name: string;
    /** In the log, e.g. 'TikTok ads-choice screen'. */
    readonly label: string;
    /** The option tapped, e.g. 'Pubs génériques'. */
    readonly choice: string;
    /** The error that stops the session when the screen stays. */
    readonly failure: string;
    /** Cheap look at the caption-area OCR text (run on every frame anyway): worth reading the whole-screen words? */
    hint(captionText: string): boolean;
    /** On the whole-screen OCR words: the tap (points) that chooses `choice`, or undefined when it isn't this screen. */
    detect(words: readonly OcrWord[], scale: number): (TapTarget & { radius?: number; box?: [number, number, number, number] }) | undefined;
}

export interface AgentAppAdapter {
    readonly app: AgentApp;
    readonly label: string;
    /** Niches are looked up under this plugin first, then under TikTok's. */
    readonly pluginId: string;
    readonly bundleId: string;
    /** Whether a video can be saved with one tap from the feed. */
    readonly canSave: boolean;
    readonly captionCrop: CaptionCrop;
    /** Caps how far taps land from the button centre, in points. */
    readonly tapRadius?: number;
    /** One-off prompts the session taps past before treating a frame as a video. */
    readonly screens?: readonly AppScreen[];
    /** Shortest recorded-style swipe, in points, for apps that ignore short flicks. */
    readonly minSwipeTravel?: number;
    /** Throws when `account` can't be used on this device. */
    checkAccount?(device: RegisteredDevice, account: string): void;
    /**
     * From the feed: checks which account the app is on, switches to `account`
     * if needed, and comes back to the feed. Throws when it can't be confirmed.
     * Apps without it trust that the phone is already on the account.
     */
    ensureAccount?(context: AppContext, account: string): Promise<AccountCheck>;
    /** From a cold launch to the first video; throws when the feed can't be confirmed. */
    openFeed?(context: AppContext): Promise<void>;
    /** App-specific reading of a fresh video (OCR ads are already handled by the session). */
    inspect?(context: AppContext, screenshot: Buffer): Promise<VideoInspection>;
    /** A slower second ad check, run while the model thinks. */
    strictAd?(screenshot: Buffer): Promise<boolean>;
    /** Like/save buttons right now, or undefined when not confidently on screen. `reelId` = the video it must still be on. */
    locateControls(context: AppContext, reelId?: string): Promise<EngagementTargets | undefined>;
    /**
     * Share of the video played, and the video now on screen (to notice the app moving on by itself).
     * `liked`: the like state on the same frame, when the app's reading gives it for free.
     */
    readProgress(context: AppContext): Promise<{ progress?: number; reelId?: string; liked?: boolean }>;
    /** The video on screen now, when the app exposes it. */
    currentReelId?(context: AppContext): Promise<string | undefined>;
    /** Fixed upward swipe used when no thumb-side swipe style applies. */
    fixedSwipe(context: AppContext): Promise<HumanSwipe>;
    /** Swipe for ads, shop posts and retries, starting above their buttons. Defaults to the normal swipe. */
    adSwipe?(context: AppContext): Promise<HumanSwipe>;
    /**
     * Leaves `text` (sanitized, one line) as a comment on the video on screen and
     * comes back to the feed. Throws when it couldn't comment; throws
     * AppStuckError when the feed can't be brought back. Apps without it never comment.
     */
    comment?(context: AppContext, text: string): Promise<{ verified: boolean; durationMs?: number; steps?: Record<string, number> }>;
    /** `comment` is used only when the session is started with `comments: true` (TikTok: its sheet is not confirmed yet). */
    readonly commentsOptIn?: boolean;
    /**
     * Follows the creator of the video on screen and comes back to it in the
     * feed. 'plus': the small + under their avatar. 'profile': open their
     * profile, Follow, watch one or two of their videos, back. Throws when it
     * couldn't follow; throws AppStuckError when the feed can't be brought back.
     * Apps without it never follow.
     */
    follow?(context: AppContext, how: FollowHow): Promise<{ verified: boolean; profileVideos?: number; durationMs: number }>;
    /** The ways `follow` can follow; defaults to both. */
    readonly followModes?: readonly FollowHow[];
    /**
     * From the feed: searches `query` and opens the first video result in the
     * vertical player, ready to be scrolled like the feed. Throws when it
     * can't (AppStuckError when the feed can't be brought back either).
     */
    openSearch?(context: AppContext, query: string): Promise<void>;
    /** From a search result video: back to the main feed. Throws AppStuckError when it can't. */
    leaveSearch?(context: AppContext): Promise<void>;
}

export type FollowHow = 'plus' | 'profile';

/** Share of follows done from the profile (Follow there, watch 1-2 videos) rather than the + on the avatar. */
const PROFILE_FOLLOW_CHANCE = 0.4;

/** A detour through search in the middle of a session (warm-up, niche phase). */
export interface SearchDetour {
    query: string;
    /** Scroll the main feed this long before searching. */
    afterMs: number;
    /** Judged result videos before going back to the main feed. */
    videos: number;
}

export type FeedPlace = 'feed' | 'search';

export interface AccountCheck {
    /** The account the app was on. */
    from: string;
    switched: boolean;
    durationMs: number;
}

export interface StartOptions {
    adapter: AgentAppAdapter;
    minutes: number;
    /** Exact session length; overrides `minutes` and skips its ±15% jitter (warm-ups pick their own random length). */
    lengthMs?: number;
    /** Caps likes/saves and sets watch lengths, like the programmatic profiles. */
    personality: Personality;
    udid?: string;
    /**
     * Selects the niche (the app's own niche for this handle, else its TikTok
     * one). On apps that can (TikTok), the account is also checked after the
     * first video or two, and switched to if the phone is on another one.
     */
    account?: string;
    /** Overrides the account's saved niche (or stands in when no account is given). */
    niche?: Niche;
    /** Thumb-side swipe style; defaults to right-thumb. 'fixed' uses the app's fixed swipe. */
    swipeStyle?: SwipeStyle;
    /** What the session teaches the feed (kept in the logs); the prompt is the caller's. Defaults to the niche. */
    goal?: ScrollGoal;
    /** Creators to follow over the session (paced); 0 or unset = never follow. */
    follows?: number;
    /** Never comment, even on apps that can. */
    noComments?: boolean;
    /** Turns comments on for apps that only comment when asked (`commentsOptIn`: TikTok). `noComments` still wins. */
    comments?: boolean;
    /** Comments per session at most (a scroll mode's cap); unset = MAX_COMMENTS_PER_SESSION, 0 = never comment. */
    maxComments?: number;
    /** Search once, part-way through the session. */
    search?: SearchDetour;
    /** Extra fields written to session.json and summary.json (e.g. the warm-up day and phase). */
    meta?: Record<string, unknown>;
    /** Who started the session; written to session.json and summary.json. */
    source?: SessionSource;
    /** Farm Bench only (src/bench/e2e.ts): the "app" is the Farm Bench replay screen, not the real app. Unset = the real app. */
    bench?: BenchSessionOptions;
    /**
     * The preflight (preflight.ts) run before the app opens, on every real-app session:
     * 'auto' (default) uses a cached pass when there is one, 'force' always runs the full checks.
     * Never on Farm Bench.
     */
    preflight?: 'auto' | 'force';
}

/**
 * Farm Bench runs the normal session on the Farm Bench app's replay mode
 * (docs/bench-replay.md): the adapter's bundle ID points at Farm Bench, and
 * the steps that only make sense in the real app are left out (see
 * sessionStartSteps).
 */
export interface BenchSessionOptions {
    /** The run folder (instead of .agent-runs/<time>-<app>-<account>). */
    logDirectory: string;
    /** Wraps the app context once connected, e.g. to time every capture and touch. */
    wrapContext?(context: AppContext): AppContext;
    /**
     * Drive the phone over this backend whatever devices.json says (bench:e2e --backend coredevice).
     * Unset = the phone's own hands, as before.
     */
    controlBackend?: PhoneBackend;
    /**
     * Use this coordinate profile whatever devices.json says: the one the scenario's screens were
     * made on (bench:e2e, from the bench device), so the farm's taps match the images.
     * Unset = the phone's own profile, as before.
     */
    coordinateProfile?: string;
    /**
     * Carry out the plan's likes, saves, comments and follows as given (Farm Bench's
     * scripted decider plans each action once): no random drops, no rate, warm-up or
     * spacing limits, follows not paced over the session (up to `follows`), and the
     * plan's `followHow`. The model's runs leave it off.
     */
    exactPlan?: boolean;
    /**
     * Opens the app context instead of connectApp. Only the bench's dry-run
     * tests set it: a fake Farm Bench that shows the scenario's images and plays
     * the touches back. Real bench runs leave it unset.
     */
    connect?(device: RegisteredDevice, bundleId: string): Promise<AppContext>;
}

/** The phone as the session drives it: its devices.json entry, with the bench's backend over its own when one is given. */
export function withControlBackend(device: RegisteredDevice, controlBackend: PhoneBackend | undefined): RegisteredDevice {
    // `hands` is the field that wins (registry.ts). The old name is set too, for code that still reads it.
    return controlBackend === undefined ? device : { ...device, hands: controlBackend, controlBackend };
}

/**
 * The phone with the bench's backend and coordinate profile over its own. A forced profile
 * that differs from the phone's drops the phone's single-tap overrides (they were made for
 * its own layout).
 */
export function withBenchOverrides(device: RegisteredDevice, bench: Pick<BenchSessionOptions, 'controlBackend' | 'coordinateProfile'> | undefined): RegisteredDevice {
    const withBackend = withControlBackend(device, bench?.controlBackend);
    const profile = bench?.coordinateProfile;
    if (profile === undefined || profile === coordinateProfile(device)) return withBackend;
    const { coordinates: _dropped, ...rest } = withBackend;
    return { ...rest, coordinateProfile: profile } as RegisteredDevice;
}

/**
 * What the session does at start (and on a verification screen) that only
 * makes sense in the real app. Everything is on without Farm Bench.
 */
export function sessionStartSteps(bench: boolean): { relaunch: boolean; openFeed: boolean; accountPauses: boolean } {
    return {
        // devicectl already launched Farm Bench into replay mode with its launch arguments:
        // a cold relaunch through WDA would drop them (and terminating it at the end would cut the results short).
        relaunch: !bench,
        // Replay starts on the scenario's first screen: tapping a Reels tab would tap a screenshot.
        openFeed: !bench,
        // Pauses belong to real accounts: a bench screenshot must neither be blocked by one nor create one.
        accountPauses: !bench,
    };
}

/** session.json `frames`: where the run's images come from and what drives the phone. */
export function sessionFrames(phone: Pick<Phone, 'eyesKind' | 'backend'>): Record<string, unknown> {
    const source = frameSourceLabel(phone.eyesKind);
    return {
        source, eyes: phone.eyesKind, hands: phone.backend,
        // Only stream frames have a JPEG quality.
        ...(source === 'mjpeg' ? { quality: FRAME_QUALITY } : {}),
        ...(FRAME_COMPARE ? { compare: true } : {}),
    };
}

/** What the caller knows about how this video's plan was made (see `step`). */
export interface StepTrace {
    /** When the model call that decided this video started and finished. */
    model?: { start: number; end: number };
}

export interface Observation {
    video: number;
    /** Small JPEG of the screen. */
    image: Buffer;
    /** The caption area at full resolution (JPEG). */
    captionImage: Buffer;
    /** OCR of the caption area: handle, caption, hashtags, sound name. Can be noisy. */
    caption: string;
    isAd: boolean;
    remainingMs: number;
    /** Likes/saves/comments done so far, and how many the rate allows if this video gets one. */
    engagement: {
        likes: number; likesAllowed: number; saves: number; savesAllowed: number;
        comments?: number; commentsAllowed?: number; follows?: number; followsAllowed?: number;
    };
    /** Main feed or search results. */
    place: FeedPlace;
    /** Set when the session already knows to skip this video without asking the model (e.g. 'ad', 'shop', 'card', 'foreign'). */
    autoSkip?: string;
    /** AGENT_FRAME_COMPARE: the same video read from both frame sources. */
    compare?: FrameComparison;
}

/** What the code reads off one frame, for AGENT_FRAME_COMPARE. */
export interface FrameReading {
    image: Buffer;
    captionImage: Buffer;
    caption: string;
    isAd: boolean;
    noControls: boolean;
    autoSkip?: string;
    /** Size of the full frame, in KB. */
    kb: number;
}

export interface FrameComparison {
    /** Where the run writes compare.jsonl. */
    directory: string;
    /** The MJPEG frame the session acts on. */
    mjpeg: FrameReading;
    /** /screenshot (PNG), taken right after it. */
    png: FrameReading & { grabMs: number };
}

/** A fresh frame with what the model needs, before the OCR and the code-side checks (see `onFrame`). */
export type Frame = Pick<Observation, 'video' | 'image' | 'captionImage' | 'engagement'>;

export interface SessionSummary {
    /** `verification`: a verification screen came up; the account is paused (see verification.ts). */
    reason: 'completed' | 'stopped' | 'error' | 'verification';
    /** The verification phrase seen, when `reason` is `verification`. */
    verification?: string;
    app: AgentApp;
    /** The phone's name in devices.json, and its UDID. */
    device?: string;
    udid?: string;
    account?: string;
    personality: Personality;
    videos: number;
    onNiche: number;
    onNicheShare: number;
    skips: number;
    likes: number;
    saves: number;
    comments: number;
    follows: number;
    /** Judged videos on the main feed (For You), and the share of them on-niche: the warm-up's convergence measure. */
    feedVideos: number;
    feedOnNicheShare: number;
    /** The search detour, when one was planned. */
    /** likes/saves/follows: done on search results. */
    search?: { query: string; videos: number; onNiche: number; likes: number; saves: number; follows: number; error?: string };
    goal: ScrollGoal;
    /** Share of judged videos liked / saved. */
    likeRate: number;
    saveRate: number;
    ads: number;
    /** Time from the observation being ready to the plan arriving (all videos, auto-skips included). */
    medianDecisionMs?: number;
    /** Time from the swipe landing to the plan arriving, for videos the model judged. */
    medianTimeToDecisionMs?: number;
    /** Screen time of skipped videos, from the swipe landing to the next swipe. */
    medianSkipScreenMs?: number;
    elapsedMs: number;
    logDirectory: string;
    /** The account check after the first videos, when the app has one. */
    accountCheck?: AccountCheck;
    source?: SessionSource;
    meta?: Record<string, unknown>;
}

interface CurrentVideo {
    index: number;
    /** When the swipe that brought this video in finished. */
    arrivedAt: number;
    observedAt: number;
    caption: string;
    isAd: boolean;
    /** The stricter second ad pass, running while the model thinks. */
    strictAd: Promise<boolean>;
    reelId?: string;
    place: FeedPlace;
    /** Extra swipes it took to get here because the previous swipe didn't move the feed on. */
    retrySwipes: SwipeRecord[];
    /** Frames that still showed the previous video, each looked at again before any extra swipe. */
    staleRechecks: StaleRecheck[];
    /** Timings of the capture that observed it (the last one, after a retried swipe). */
    marks: CaptureMarks;
    /** The dataset row's parts known at observation (see dataset.ts). */
    record: {
        frame: FrameRecord;
        modelInput: ModelImageParams;
        evidence: FrameEvidence;
        adapterAd: boolean;
        captionAdLabel?: string;
        autoSkip?: string;
        handledScreens?: HandledScreenRecord[];
        noControls?: boolean;
        arrival: ArrivalRecord;
    };
    /** Whole-screen OCR for a verification screen, read alongside the model; checked before any tap. */
    verification: Promise<string | undefined>;
}

/** What passAppScreens needs to know about a capture. */
export interface AppScreenFrame {
    screenshot: Buffer;
    /** The caption-area OCR words. */
    words: readonly OcrWord[];
    /** The whole-screen OCR words (the verification pass). */
    screenWords: Promise<readonly OcrWord[]>;
    verification: Promise<string | undefined>;
}

/** Taps per screen before giving up: the first, and one retry. */
export const MAX_SCREEN_TAPS = 2;

/**
 * Gets past one-off app prompts (`screens`) on `frame`: taps the chosen
 * option, captures again and checks the prompt is gone, tapping once more if
 * not; still there after that, it throws the screen's `failure`. The
 * whole-screen OCR is only waited for when a screen's `hint` matches the
 * caption text (or with `always`, on the session's first frame), so a normal
 * video costs a regex. Never on a verification screen: the session stops there.
 */
export async function passAppScreens<T extends AppScreenFrame>(
    frame: T,
    screens: readonly AppScreen[],
    io: {
        scale: number;
        always?: boolean;
        capture(): Promise<T>;
        tap(target: TapTarget, label: string, radius?: number): Promise<TapTarget>;
        wait(ms: number): Promise<void>;
        /** Keeps the frame that showed `screen`; returns its file name. */
        keep(frame: T, screen: AppScreen): string;
        log(message: string): void;
    },
): Promise<{ frame: T; handled: HandledScreenRecord[] }> {
    const handled: HandledScreenRecord[] = [];
    if (!screens.length) return { frame, handled };
    const match = async (candidate: T, force: boolean) => {
        const text = candidate.words.map((word) => word.text).join(' ');
        const hinted = screens.filter((screen) => force || screen.hint(text));
        if (!hinted.length) return undefined;
        const words = await candidate.screenWords;
        for (const screen of hinted) {
            const target = screen.detect(words, io.scale);
            if (target) return { screen, target };
        }
        return undefined;
    };
    let found = await match(frame, Boolean(io.always));
    // A screen leading to another is fine; the same one over and over is not (each stops after MAX_SCREEN_TAPS).
    while (found && handled.length < screens.length * 2) {
        if (await frame.verification) break;
        const { screen, target: first } = found;
        let target = first;
        const startedAt = Date.now();
        const file = io.keep(frame, screen);
        const taps: TapTarget[] = [];
        let next: Awaited<ReturnType<typeof match>> = undefined;
        do {
            if (next) {
                target = next.target;
                io.log(`${screen.label} is still there; tapping ${screen.choice} again`);
            }
            const point = await io.tap(target, `${screen.label}: ${screen.choice}`, target.radius);
            taps.push({ x: point.x, y: point.y });
            await io.wait(1200 + Math.random() * 600);
            frame = await io.capture();
            next = await match(frame, true);
        } while (next?.screen === screen && taps.length < MAX_SCREEN_TAPS);
        if (next?.screen === screen) throw new Error(screen.failure);
        io.log(`${screen.label}: chose ${screen.choice}`);
        handled.push({
            screen: screen.name, choice: screen.choice, file,
            target: { x: first.x, y: first.y, ...(first.box ? { box: first.box } : {}) },
            taps, ms: Date.now() - startedAt,
        });
        found = next;
    }
    return { frame, handled };
}

/** When each part of a capture finished (Date.now()). */
interface CaptureMarks {
    startedAt: number;
    settledAt: number;
    shotAt: number;
    imagesAt: number;
    ocrAt: number;
    inspectAt: number;
}

type WatchOutcome =
    | { by: 'progress'; completed: boolean; lastProgress: number; videoMs?: number }
    | { by: 'advanced'; lastProgress: number }
    | { by: 'timer' }
    | { by: 'commented' };

export function median(values: readonly number[]): number | undefined {
    if (!values.length) return undefined;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

/**
 * Whether a swipe left the same video on screen: the same OCR'd caption.
 * A different id proves the feed moved, but the same id doesn't prove it
 * didn't: Instagram's id names the creator ("Reel de x."), not the Reel.
 * Two parts of a series with near-identical captions still look the same:
 * that costs one extra swipe.
 */
export function feedDidNotMove(
    before: { caption: string; reelId?: string | undefined },
    after: { caption: string; reelId?: string | undefined },
): boolean {
    if (before.reelId && after.reelId && before.reelId !== after.reelId) return false;
    return sameCaption(before.caption, after.caption);
}

/** A frame that still showed the video swiped away, and what the second look found. */
export interface StaleRecheck {
    /** The rejected frame (full resolution, as captured), in the run folder. */
    file: string;
    /** How long grabbing it took. */
    grabMs: number;
    /** How long grabbing the second look took. */
    recheckGrabMs: number;
    /** The second look still showed the previous video: the swipe really didn't move the feed on (swiped again, unless a verification screen). */
    confirmed: boolean;
}

/** What captureAfterSwipe needs to know about a capture. */
export interface SwipeCheckFrame {
    caption: string;
    reelId?: string | undefined;
    grabMs: number;
    /** Resolves to a phrase when the frame shows a verification screen. */
    verification: Promise<string | undefined>;
}

/**
 * Captures the video a swipe brought in. When it still looks like
 * `previous` (the video swiped away), it waits STALE_RECHECK_MS and looks
 * again: the first frame can predate the swipe. Only when the second look
 * agrees does it swipe again (up to MAX_SWIPE_RETRIES), from higher up.
 * Never on a verification screen, which also looks like a feed that didn't
 * move: step stops there. A normal swipe costs nothing extra.
 */
export async function captureAfterSwipe<T extends SwipeCheckFrame>(
    previous: { caption: string; reelId?: string | undefined } | undefined,
    io: {
        capture(): Promise<T>;
        swipeAgain(): Promise<SwipeRecord>;
        /** Keeps a rejected frame (the `n`th for this video); returns its file name. */
        saveStale(frame: T, n: number): Promise<string>;
        wait(ms: number): Promise<void>;
        log(message: string): void;
    },
): Promise<{ frame: T; retrySwipes: SwipeRecord[]; staleRechecks: StaleRecheck[]; retriedAt?: number }> {
    let frame = await io.capture();
    const retrySwipes: SwipeRecord[] = [];
    const staleRechecks: StaleRecheck[] = [];
    let retriedAt: number | undefined;
    const stillPrevious = (candidate: T) => previous !== undefined && feedDidNotMove(previous, candidate);
    while (retrySwipes.length < MAX_SWIPE_RETRIES && stillPrevious(frame) && !(await frame.verification)) {
        const stale = frame;
        await io.wait(STALE_RECHECK_MS);
        frame = await io.capture();
        const confirmed = stillPrevious(frame);
        const file = await io.saveStale(stale, staleRechecks.length + 1);
        staleRechecks.push({ file, grabMs: stale.grabMs, recheckGrabMs: frame.grabMs, confirmed });
        if (!confirmed) {
            io.log(`the frame after the swipe was stale (grab ${stale.grabMs} ms, saved as ${file}); the feed had moved on`);
            break;
        }
        if (await frame.verification) break;
        io.log(`swipe did not move the feed on; swiping again (${retrySwipes.length + 1}/${MAX_SWIPE_RETRIES})`);
        retrySwipes.push(await io.swipeAgain());
        retriedAt = Date.now();
        frame = await io.capture();
    }
    return { frame, retrySwipes, staleRechecks, ...(retriedAt !== undefined ? { retriedAt } : {}) };
}

export function resolveDevice(devices: readonly RegisteredDevice[], udid: string | undefined): RegisteredDevice {
    const wanted = udid ?? process.env.IOS_UDID;
    if (wanted) {
        const device = devices.find((entry) => entry.udid === wanted);
        if (!device) throw new Error(`Device ${wanted} is not registered in devices.json`);
        if (device.disabled) throw new Error(`Device ${wanted} is disconnected in the dashboard; reconnect it first`);
        return device;
    }
    const active = activeDevices(devices);
    if (active.length === 1) return active[0]!;
    const list = active.map((device) => `${device.name.trim() || 'unnamed'} (${device.udid})`).join(', ') || 'none';
    throw new Error(`Pass udid: ${active.length} active devices are registered: ${list}`);
}

/**
 * Opens the phone (openPhone), unlocks it and opens the app for automation.
 * `launch` relaunches the app from cold (a doomscroll) and closes it again at
 * disconnect; otherwise it attaches to the app as it is on screen (e.g. to
 * comment on the Reel already showing) and leaves it open.
 */
export async function connectApp(
    device: RegisteredDevice, bundleId: string, { launch, open = openPhone }: { launch: boolean; open?: (device: RegisteredDevice) => Promise<Phone> },
): Promise<AppContext> {
    const coordinates = resolveDeviceCoordinates(coordinateProfile(device), device.coordinates);
    // On a WDA phone this runs the identity check before anything reaches the phone.
    const phone = await open(device);
    let app: AppSession;
    try {
        console.log(`[agent] unlocking ${device.udid}`);
        await unlockPhone(phone, (line) => console.log(`[agent] ${line}`));
        app = await phone.hands.openApp(bundleId, { launch });
    } catch (error) {
        await phone.close().catch(() => undefined);
        throw error;
    }
    try {
        if (launch) await sleep(appLaunchSettleMs()); // let a launch ad settle
        return appContext(phone, app, coordinates);
    } catch (error) {
        await disconnectApp({ app, phone });
        throw error;
    }
}

/** The app context of an open phone and app. */
export function appContext(phone: Phone, app: AppSession, coordinates: AppContext['coordinates']): AppContext {
    const { scale, screenSize } = phone.screen;
    return {
        app, phone, device: phone.device, coordinates, scale,
        touch: { udid: phone.udid, perform: (actions) => phone.hands.perform(actions) },
        window: { width: screenSize.width, height: screenSize.height },
        screenshot: () => phone.eyes.frame(),
    };
}

/**
 * Ends the app session (closing the app if connectApp launched it) and releases the phone.
 * `lock`: locks the screen first (the end of a doomscroll), so the phone doesn't sit with its screen on.
 * Only on phones the farm can unlock again by itself, or the next run would find a locked phone it can't
 * open. A failed lock is logged and never fails the disconnect.
 */
export async function disconnectApp(context: Pick<AppContext, 'app' | 'phone'>, { lock = false }: { lock?: boolean } = {}): Promise<void> {
    await context.app.close().catch(() => undefined);
    if (lock) await lockIfFarmCanUnlock(context.phone);
    await context.phone.close();
}

/**
 * Locks the screen when the farm can unlock it again by itself (else the next run finds a phone it can't open).
 * BLE hands press no button themselves but lend CoreDevice hands (side button over USB) for the lock screen.
 * A failed lock is logged, never thrown.
 */
async function lockIfFarmCanUnlock(phone: Phone): Promise<void> {
    const { hands } = phone;
    const canPressLock = hands.can.buttons || Boolean(hands.withLockScreenHands);
    if (!canPressLock || !hands.can.lockState || !hands.can.unlock) return;
    await phone.lock().then(
        () => console.log('[agent] screen locked'),
        (error: unknown) => console.log(`[agent] screen not locked: ${error instanceof Error ? error.message : String(error)}`),
    );
}

/**
 * After a doomscroll that failed before its app session existed (preflight failed, the app didn't open):
 * the preflight's bench run or the unlock left the screen on, so the phone is opened once more to lock it.
 * Never throws: the run's own error is the one that matters.
 */
export async function lockAfterFailedStart(device: RegisteredDevice, open: (device: RegisteredDevice) => Promise<Phone> = openPhone): Promise<void> {
    let phone: Phone | undefined;
    try {
        phone = await open(device);
        await lockIfFarmCanUnlock(phone);
    } catch (error) {
        console.log(`[agent] screen not locked: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
        await phone?.close().catch(() => undefined);
    }
}

/**
 * The frame-source label of a run (session.json `frames.source`) and of a PNG frame in the dataset:
 * 'mjpeg' (WDA stream frames, PNG fallback), 'dvt' (DVT PNG) or 'coredevice' (PNG from the CoreDevice helper).
 */
export function frameSourceLabel(eyesKind: PhoneEyesKind): 'mjpeg' | 'dvt' | 'coredevice' {
    return eyesKind === 'wda' ? 'mjpeg' : eyesKind === 'helper' ? 'coredevice' : 'dvt';
}

export class AgentSession {
    private current: CurrentVideo | undefined;
    private busy = false;
    private frameListener: ((frame: Frame) => void) | undefined;
    private closed: SessionSummary | undefined;
    /** Videos observed so far (numbers the screenshots). */
    private videos = 0;
    private onNiche = 0;
    private skips = 0;
    private likes = 0;
    private saves = 0;
    private comments = 0;
    private follows = 0;
    private feedVideos = 0;
    private feedOnNiche = 0;
    private place: FeedPlace = 'feed';
    private searchState: 'pending' | 'in' | 'done' | undefined;
    private searchVideos = 0;
    private searchOnNiche = 0;
    /** Likes, saves and follows done on search results (SEARCH_BOOST). */
    private searchEngagement = { likes: 0, saves: 0, follows: 0 };
    private searchError: string | undefined;
    /** Videos judged when the last comment was left. */
    private lastCommentAt: number | undefined;
    private ads = 0;
    private cardsInARow = 0;
    private verificationPhrase: string | undefined;
    private readonly swipes: SwipeGenerator | undefined;
    /** The app moved to the next video on its own: don't swipe past it. */
    private advancedOnItsOwn = false;
    /**
     * Video after which the account is checked (1 or 2), until it has been.
     * Until then nothing is liked, saved or commented: it may be the wrong account.
     */
    private accountCheckAfter: number | undefined;
    private accountCheck: AccountCheck | undefined;
    private readonly decisionMs: number[] = [];
    private readonly timeToDecisionMs: number[] = [];
    private readonly skipScreenMs: number[] = [];
    private readonly startedAt = Date.now();
    /** Frame files still being written; awaited before the report. */
    private readonly writes = new Set<Promise<void>>();

    private constructor(
        private readonly adapter: AgentAppAdapter,
        private readonly context: AppContext,
        private readonly deadline: number,
        private readonly logDirectory: string,
        readonly account: string | undefined,
        readonly niche: Niche,
        readonly personality: Personality,
        private readonly swipeStyle: SwipeProfile | undefined,
        private readonly extras: Pick<StartOptions, 'goal' | 'follows' | 'noComments' | 'comments' | 'maxComments' | 'search' | 'meta' | 'source'> & { lengthMs: number; bench?: boolean; exactPlan?: boolean },
    ) {
        if (account && adapter.ensureAccount) this.accountCheckAfter = 1 + Math.floor(Math.random() * 2);
        // Some hands have swipe limits (BLE: longer than the recorded flicks, and not from the bottom edge).
        const limits = context.phone.hands.limits;
        const minTravel = limits.minSwipeTravelPt !== undefined ? Math.max(adapter.minSwipeTravel ?? 0, limits.minSwipeTravelPt) : adapter.minSwipeTravel;
        const maxStartY = limits.maxSwipeStartYPt;
        this.swipes = swipeStyle ? new SwipeGenerator(swipeStyle, Math.random, minTravel, maxStartY) : undefined;
        if (extras.search) this.searchState = 'pending';
    }

    get goal(): ScrollGoal {
        return this.extras.goal ?? 'niche';
    }

    /** Follows allowed by now, paced over the session; 0 when the session doesn't follow. */
    private followsAllowed(): number {
        if (!this.adapter.follow || !this.extras.follows) return 0;
        if (this.extras.exactPlan) return this.extras.follows;
        return followAllowance(this.extras.follows, (Date.now() - this.startedAt) / this.extras.lengthMs);
    }

    private canComment(): boolean {
        if (!this.adapter.comment || this.extras.noComments || this.extras.maxComments === 0) return false;
        return !this.adapter.commentsOptIn || this.extras.comments === true;
    }

    get app(): AgentApp {
        return this.adapter.app;
    }

    /** Unlocks the phone, opens the app's feed, and observes the first video (the account is checked a video or two later). */
    static async start(options: StartOptions): Promise<{ session: AgentSession; observation: Observation }> {
        const { adapter } = options;
        const device = withBenchOverrides(resolveDevice(await loadRegisteredDevices(), options.udid), options.bench);
        const account = options.account ? normalizeHandle(options.account) : undefined;
        if (account) adapter.checkAccount?.(device, account);
        const steps = sessionStartSteps(options.bench !== undefined);
        const paused = steps.accountPauses ? pauseFor(await loadPauses(), device.udid, account) : undefined;
        if (paused) throw new AccountPausedError(paused);
        const niche = options.niche
            ?? (account ? nicheForAccount(device, account, adapter.pluginId) ?? nicheForAccount(device, account) : undefined);
        if (!niche) {
            throw new Error(account
                ? `${account} has no niche on this device: pass a niche, or save one for it (device page → Niches)`
                : 'Pass a niche, or an account that has one');
        }

        const swipeStyle = resolveSwipeStyle(options.swipeStyle, coordinateProfile(device));
        // Calibration and performance check before any app opens; throws PreflightFailedError with the reasons.
        // A failed preflight leaves the screen as its bench run left it (unlocked): lock it before giving up.
        const preflight = options.bench ? undefined : await ensurePreflight(device, { force: options.preflight === 'force' }).catch(async (error: unknown) => {
            await lockAfterFailedStart(device);
            throw error;
        });
        // A start that fails after the preflight counts as a failed session: the next run checks again.
        const startFailed = async () => {
            if (!options.bench) await recordSessionEnd(device.udid, 'error').catch(() => undefined);
        };
        console.log(`[agent] opening ${adapter.label}`);
        const connected = await (options.bench?.connect
            ? options.bench.connect(device, adapter.bundleId)
            : connectApp(device, adapter.bundleId, { launch: steps.relaunch })
        ).catch(async (error: unknown) => {
            // connectApp already released the phone; an app that didn't open leaves it unlocked.
            if (!options.bench) await lockAfterFailedStart(device);
            await startFailed();
            throw error;
        });
        const context = options.bench?.wrapContext?.(connected) ?? connected;
        let captures: CaptureLog | undefined;
        try {
            if (steps.openFeed) await adapter.openFeed?.(context);

            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            const logDirectory = options.bench
                ? path.resolve(options.bench.logDirectory)
                : path.resolve('.agent-runs', `${stamp}-${adapter.app}-${(account ?? 'current').replace(/^@/, '')}`);
            await mkdir(logDirectory, { recursive: true });
            // From here every screenshot is kept in the run folder (cap-*.jpg, captures.jsonl), with the ones since the phone opened.
            captures = startCaptureLog(device.udid, logDirectory);
            captures.setVideo(0);
            if (preflight) await writeFile(path.join(logDirectory, 'preflight.json'), JSON.stringify(preflight, null, 2)).catch(() => undefined);
            const lengthMs = options.lengthMs ?? sessionLengthMs(options.minutes);
            await writeFile(path.join(logDirectory, 'session.json'), JSON.stringify({
                app: adapter.app, udid: device.udid, ...(device.name.trim() ? { device: device.name.trim() } : {}), account, niche, personality: options.personality, minutes: options.minutes,
                ...(options.lengthMs !== undefined ? { lengthMs: options.lengthMs } : {}),
                frames: sessionFrames(context.phone),
                goal: options.goal ?? 'niche',
                ...(options.follows ? { follows: options.follows } : {}),
                ...(options.maxComments !== undefined ? { maxComments: options.maxComments } : {}),
                ...(options.search ? { search: options.search } : {}),
                ...(options.meta ? { meta: options.meta } : {}),
                ...(options.source ? { source: options.source } : {}),
                ...(options.bench ? { bench: true } : {}),
                // The latency settings, to compare runs (the MCP path has no model call of its own).
                settings: { settleMs: SETTLE_MS, ...(options.source === 'mcp' ? {} : { earlyDecide: earlyDecideEnabled() }) },
                startedAt: new Date().toISOString(),
            }, null, 2));
            const session = new AgentSession(
                adapter, context, Date.now() + lengthMs, logDirectory, account, niche, options.personality, swipeStyle,
                {
                    lengthMs, goal: options.goal, follows: options.follows, noComments: options.noComments, comments: options.comments, maxComments: options.maxComments, search: options.search,
                    meta: options.meta, source: options.source, bench: options.bench !== undefined, exactPlan: options.bench?.exactPlan === true,
                },
            );
            return { session, observation: await session.observe(Date.now()) };
        } catch (error) {
            if (captures) await stopCaptureLog(device.udid, captures);
            await disconnectApp(context, { lock: !options.bench });
            await startFailed();
            throw error;
        }
    }

    /** The session has scrolled long enough for a comment. */
    private commentsWarm(): boolean {
        return Date.now() - this.startedAt >= commentWarmupMs();
    }

    get remainingMs(): number {
        return Math.max(0, this.deadline - Date.now());
    }

    /** Writes a frame file without holding up the video; stop() waits for it. */
    private keep(file: string, data: Buffer): void {
        const write = writeFile(path.join(this.logDirectory, file), data).catch(() => undefined);
        this.writes.add(write);
        void write.finally(() => this.writes.delete(write));
    }

    /**
     * Called with each fresh frame as soon as the model's images are ready,
     * before the caption OCR and the adapter's checks: the runner starts the
     * model call here, alongside them. Several frames can come for one video
     * (a swipe that didn't move the feed is retried); the last one is observed.
     */
    onFrame(listener: ((frame: Frame) => void) | undefined): void {
        this.frameListener = listener;
    }

    private async capture() {
        const startedAt = Date.now();
        await sleep(SETTLE_MS);
        const settledAt = Date.now();
        const screenshot = await this.context.screenshot();
        const shotAt = Date.now();
        // The model's images first, and the model call with them: the OCR and
        // the adapter's checks run long synchronous pixel loops that would
        // hold these back (the resize itself takes ~20 ms).
        const { width = 0, height = 0 } = await sharp(screenshot).metadata();
        const modelInput = modelImageParams({ width, height }, this.adapter.captionCrop, { width: IMAGE_WIDTH, quality: IMAGE_QUALITY });
        const { image, captionImage } = await buildModelImages(screenshot, modelInput);
        const imagesAt = Date.now();
        this.frameListener?.({ video: this.videos + 1, image, captionImage, engagement: this.engagementFor(this.decisionMs.length + 1) });
        let ocrAt = imagesAt;
        let inspectAt = imagesAt;
        // What the checks below read off this frame, for its dataset row.
        const evidence = new FrameEvidence();
        const words = withEvidence(evidence, () => readCaptionWords(screenshot)).catch((): OcrWord[] => []).finally(() => { ocrAt = Date.now(); });
        const inspection = withEvidence(evidence, () => this.adapter.inspect?.(this.context, screenshot) ?? Promise.resolve<VideoInspection>({ isAd: false }))
            .finally(() => { inspectAt = Date.now(); });
        // Still rejects into the Promise.all below; this only stops an early failure counting as unhandled.
        inspection.catch(() => undefined);
        // Not awaited here: it only has to be done before the next tap (see step).
        // Its words are also what passAppScreens matches, when a screen's hint asks for them.
        const wholeScreen = withEvidence(evidence, () => readWholeScreen(screenshot));
        const verification = wholeScreen.then((read) => read.phrase);
        const screenWords = wholeScreen.then((read) => read.words);
        const [captionWords, inspected] = await Promise.all([words, inspection]);
        const caption = captionText(captionWords);
        const marks: CaptureMarks = { startedAt, settledAt, shotAt, imagesAt, ocrAt, inspectAt };
        const grabMs = shotAt - settledAt;
        return {
            screenshot, words: captionWords, image, captionImage, inspection: inspected, caption, marks, verification, screenWords,
            reelId: inspected.reelId, grabMs, evidence, modelInput,
            info: { width, height, scale: this.context.scale, grabMs, capturedAt: shotAt },
        };
    }

    /** AGENT_FRAME_COMPARE: a lossless screenshot of the same video, read exactly like the frame. */
    private async compareFrame(stem: string, mjpeg: FrameReading): Promise<FrameComparison> {
        const start = Date.now();
        const screenshot = await this.context.phone.eyes.lossless();
        const grabMs = Date.now() - start;
        const { width = 0, height = 0 } = await sharp(screenshot).metadata();
        const [{ image, captionImage }, words, inspection] = await Promise.all([
            buildModelImages(screenshot, modelImageParams({ width, height }, this.adapter.captionCrop, { width: IMAGE_WIDTH, quality: IMAGE_QUALITY })),
            readCaptionWords(screenshot).catch((): OcrWord[] => []),
            this.adapter.inspect?.(this.context, screenshot) ?? Promise.resolve<VideoInspection>({ isAd: false }),
        ]);
        const caption = captionText(words);
        const { isAd, autoSkip } = frameAutoSkip(inspection, adFromWords(words).isAd, caption);
        await writeFile(`${stem}-png.jpg`, image).catch(() => undefined);
        return {
            directory: this.logDirectory,
            mjpeg,
            png: {
                image, captionImage, caption, isAd, noControls: Boolean(inspection.noControls), kb: Math.round(screenshot.length / 1024), grabMs,
                ...(autoSkip ? { autoSkip } : {}),
            },
        };
    }

    /** Likes/saves/comments/follows done, and what the rate allows if this video gets one. */
    private engagementFor(judgedIncludingThis: number): Observation['engagement'] {
        const profile = PROFILES[this.personality];
        const followsAllowed = this.followsAllowed();
        const factor = this.place === 'search' ? SEARCH_BOOST.rateFactor : 1;
        return {
            likes: this.likes, likesAllowed: engagementAllowance(judgedIncludingThis, profile.likeChance * factor),
            saves: this.saves, savesAllowed: this.adapter.canSave ? engagementAllowance(judgedIncludingThis, profile.saveChance * factor) : 0,
            ...(followsAllowed > 0 ? { follows: this.follows, followsAllowed } : {}),
            ...(this.canComment()
                // The model only sees a comments line while one may be left now.
                ? {
                    comments: this.comments,
                    commentsAllowed: this.commentsWarm() && commentOpen(judgedIncludingThis, this.comments, this.lastCommentAt, commentChance(this.personality), this.extras.maxComments)
                        ? commentAllowance(judgedIncludingThis, commentChance(this.personality), this.extras.maxComments) : this.comments,
                }
                : {}),
        };
    }

    /** `previous` is the video swiped away, to notice a swipe that didn't move the feed on. */
    private async observe(arrivedAt: number, previous?: { caption: string; reelId?: string }): Promise<Observation> {
        // A swipe can fail to move the feed on (seen on TikTok Shop posts):
        // the same video is still there, so swipe again from higher up.
        const number = String(this.videos + 1).padStart(4, '0');
        const swiped = await captureAfterSwipe(previous, {
            capture: () => this.capture(),
            swipeAgain: () => this.swipe(true),
            saveStale: async (stale, n) => {
                const file = `${number}-stale${n > 1 ? `-${n}` : ''}.${imageExtension(stale.screenshot)}`;
                this.keep(file, stale.screenshot);
                return file;
            },
            wait: sleep,
            log: (message) => console.log(`[agent] ${message}`),
        });
        const { retrySwipes, staleRechecks, retriedAt } = swiped;
        if (retriedAt !== undefined) arrivedAt = retriedAt;
        // One-off prompts (TikTok's ads choice) before anything treats the frame as a video or an ad.
        // On the first frame the whole-screen words are always looked at; later only when the caption hints at one.
        const passed = await passAppScreens(swiped.frame, this.adapter.screens ?? [], {
            scale: this.context.scale,
            always: this.videos === 0,
            capture: () => this.capture(),
            tap: (target, label, radius) => tapCoordinate(this.context.touch, target.x, target.y, label, radius !== undefined ? { radius } : {}),
            wait: sleep,
            keep: (shown, screen) => {
                const file = `${number}-screen-${screen.name}.${imageExtension(shown.screenshot)}`;
                this.keep(file, shown.screenshot);
                return file;
            },
            log: (message) => console.log(`[agent] ${message}`),
        });
        const { frame, handled } = passed;
        if (handled.length) arrivedAt = Date.now();
        const { screenshot, words, image, captionImage, inspection, caption, marks, verification } = frame;
        const captionAd = adFromWords(words);
        const { isAd, autoSkip } = frameAutoSkip(inspection, captionAd.isAd, caption);
        if (inspection.noControls || inspection.autoSkip === 'card') {
            this.cardsInARow += 1;
            if (this.cardsInARow >= MAX_CARDS_IN_A_ROW) {
                throw new Error(`No video on ${this.cardsInARow} screens in a row; ${this.adapter.label} is probably showing another screen`);
            }
        } else {
            this.cardsInARow = 0;
        }
        this.videos += 1;
        captureLogFor(this.context.device.udid)?.setVideo(this.videos);
        // The full frame as captured: the model's images are rebuilt from it with `modelInput` (model-images.ts).
        const record = frameRecord(screenshot, String(this.videos).padStart(4, '0'), { ...frame.info, eyes: this.context.phone.eyesKind });
        this.keep(record.file, screenshot);
        this.current = {
            index: this.videos, arrivedAt, observedAt: Date.now(), caption, isAd, retrySwipes, staleRechecks, place: this.place, marks, verification,
            strictAd: isAd || !this.adapter.strictAd
                ? Promise.resolve(isAd)
                : withEvidence(frame.evidence, () => this.adapter.strictAd!(screenshot)).catch(() => false),
            ...(inspection.reelId ? { reelId: inspection.reelId } : {}),
            record: {
                frame: record, modelInput: frame.modelInput, evidence: frame.evidence, adapterAd: inspection.isAd,
                ...(captionAd.label ? { captionAdLabel: captionAd.label } : {}),
                ...(autoSkip ? { autoSkip } : {}),
                ...(inspection.noControls ? { noControls: true } : {}),
                arrival: previous ? { afterSwipe: true, feedMoved: !feedDidNotMove(previous, frame) } : { afterSwipe: false },
                ...(handled.length ? { handledScreens: handled } : {}),
            },
        };
        const stem = path.join(this.logDirectory, String(this.videos).padStart(4, '0'));
        const compare = FRAME_COMPARE
            ? await this.compareFrame(stem, {
                image, captionImage, caption, isAd, noControls: Boolean(inspection.noControls), kb: Math.round(screenshot.length / 1024),
                ...(autoSkip ? { autoSkip } : {}),
            }).catch((error: unknown) => {
                console.warn(`[agent] frame comparison failed: ${error instanceof Error ? error.message : String(error)}`);
                return undefined;
            })
            : undefined;
        return {
            video: this.videos, image, captionImage, caption, isAd, remainingMs: this.remainingMs, place: this.place,
            engagement: this.engagementFor(this.decisionMs.length + 1),
            ...(autoSkip ? { autoSkip } : {}),
            ...(compare ? { compare } : {}),
        };
    }

    /**
     * Carries out the plan for the current video, swipes, and observes the
     * next one. Returns a summary instead once the session time is up.
     * `logExtra` is added to this video's line in decisions.jsonl; `trace`
     * adds the caller's timings to its `spans`.
     */
    async step(plan: AgentPlan, logExtra: Record<string, unknown> = {}, trace: StepTrace = {}): Promise<{ observation: Observation } | { summary: SessionSummary }> {
        if (this.closed) return { summary: this.closed };
        if (this.busy) throw new Error('A step is already running');
        const video = this.current;
        if (!video) throw new Error('No video observed yet');
        this.busy = true;
        try {
            const blocker = await video.verification;
            if (blocker) return { summary: await this.stopForVerification(blocker) };
            this.advancedOnItsOwn = false;
            const decidedAt = Date.now();
            const canSave = this.adapter.canSave;
            const exact = this.extras.exactPlan === true;
            // A search result matching the niche: pushed up (SEARCH_BOOST). Its follows aren't paced
            // over the session like the feed's, only capped (the session's follows, maxFollows in search).
            const boost = video.place === 'search' && !exact && !video.isAd && isSearchMatch(plan);
            if (boost) plan = boostSearchPlan(plan, this.personality);
            const followOpen = boost
                ? this.follows < (this.extras.follows ?? 0) && this.searchEngagement.follows < SEARCH_BOOST.maxFollows && Boolean(this.adapter.follow)
                : this.follows < this.followsAllowed();
            const supported = {
                ...plan, ...(canSave ? {} : { save: false }), ...(this.canComment() && (exact || this.commentsWarm()) ? {} : { comment: null }),
                ...(plan.follow && plan.watch === 'full' && followOpen ? {} : { follow: false }),
                // Possibly the wrong account until it has been checked.
                ...(this.accountCheckAfter !== undefined ? { likeAtMs: null, save: false, comment: null, follow: false } : {}),
            };
            const timed = timePlan(supported, this.personality, {
                judged: this.decisionMs.length, likes: this.likes, saves: this.saves, comments: this.comments,
                ...(this.lastCommentAt !== undefined ? { lastCommentAt: this.lastCommentAt } : {}),
                ...(this.extras.maxComments !== undefined ? { maxComments: this.extras.maxComments } : {}),
            }, Math.random, { keepPlanned: exact, ...(video.place === 'search' ? { rateFactor: SEARCH_BOOST.rateFactor } : {}) });
            this.decisionMs.push(decidedAt - video.observedAt);
            if (logExtra.auto === undefined) this.timeToDecisionMs.push(decidedAt - video.arrivedAt);
            const actionSpans: NonNullable<VideoSpans['actions']> = [];
            // For the dataset row: taps, progress readings, and like/save states read after a tap.
            const taps: TapRecord[] = [];
            const progress: Array<[number, number]> = [];
            const after: { liked?: boolean; saved?: boolean } = {};
            const sinceArrival = () => Date.now() - video.arrivedAt;
            const seen = (state: { liked?: boolean | undefined; saved?: boolean | undefined }) => {
                if (after.liked === undefined && state.liked !== undefined && taps.some((tap) => tap.kind === 'like' && tap.result === 'tapped')) after.liked = state.liked;
                if (after.saved === undefined && state.saved !== undefined && taps.some((tap) => tap.kind === 'save' && tap.result === 'tapped')) after.saved = state.saved;
            };
            const observer = {
                tap: (tap: TapRecord) => taps.push(tap),
                controls: (state: { liked?: boolean | undefined; saved?: boolean | undefined }) => seen(state),
                progress: (reading: { progress?: number; liked?: boolean }) => {
                    if (reading.progress !== undefined) progress.push([sinceArrival(), Math.round(reading.progress * 1000) / 1000]);
                    seen({ liked: reading.liked });
                },
                sinceArrival,
            };

            const actions: Array<{ at: number; kind: 'like' | 'save' | 'comment' }> = [];
            if (timed.likeAtMs !== undefined) actions.push({ at: timed.likeAtMs, kind: 'like' });
            if (timed.saveAtMs !== undefined) actions.push({ at: timed.saveAtMs, kind: 'save' });
            if (timed.commentAtMs !== undefined) actions.push({ at: timed.commentAtMs, kind: 'comment' });
            actions.sort((a, b) => a.at - b.at);
            let liked = false;
            let saved = false;
            let commented: Awaited<ReturnType<AgentSession['leaveComment']>> | undefined;
            const shownAt = video.arrivedAt;
            let lastActionAt = -Infinity;
            const perform = async (kind: 'like' | 'save' | 'comment'): Promise<void> => {
                const actionStart = Date.now();
                if (kind === 'comment') commented = await this.leaveComment(timed.comment!);
                else if (await this.tapReaction(kind, video.reelId, observer)) {
                    if (kind === 'like') liked = true;
                    else saved = true;
                }
                lastActionAt = Date.now();
                actionSpans.push({ kind, at: [actionStart, lastActionAt] });
            };
            // Timed actions: like, save and comment count from the decision, as a
            // person reacts after making up their mind (counted from the appearance,
            // a fast decision would put likes ~1.5 s into a video). Never back to back.
            const runTimed = async (list: typeof actions): Promise<void> => {
                for (const action of list) {
                    await sleep(Math.max(decidedAt + action.at, lastActionAt + MIN_ACTION_GAP_MS) - Date.now());
                    await perform(action.kind);
                }
            };
            // A `full` watch without a comment likes and saves at a point in the
            // video, read off the progress bar while watching, so they land while it
            // plays however long it is. A comment keeps the timed path: its sheet
            // covers the video. The watch itself counts from the video appearing.
            const byProgress = plan.watch === 'full' && timed.commentAtMs === undefined;
            const points = byProgress ? reactionPoints(timed) : [];
            if (!byProgress) await runTimed(actions);
            let watched: WatchOutcome;
            if (commented) {
                // The video has been on screen a long while already, and it may have
                // stopped behind the sheet: a short look, then move on.
                await sleep(1500 + Math.random() * 3500);
                watched = { by: 'commented' };
            } else if (byProgress) {
                const outcome = await this.watchToEnd(shownAt, video.reelId, observer.progress, {
                    loops: boost && Math.random() < SEARCH_BOOST.rewatchChance ? 2 : 1,
                    points,
                    notBefore: decidedAt + REACTION_MIN_DELAY_MS,
                    readyAt: () => lastActionAt + MIN_ACTION_GAP_MS,
                    perform,
                });
                if (outcome.by === 'no-bar') {
                    // No bar to read: the timed like/save, then the timed watch.
                    await runTimed(actions);
                    await sleep(Math.max(shownAt + timed.watchMs, lastActionAt + MIN_ACTION_GAP_MS) - Date.now());
                    watched = { by: 'timer' };
                } else {
                    watched = outcome;
                }
            } else {
                await sleep(Math.max(shownAt + timed.watchMs, lastActionAt + MIN_ACTION_GAP_MS) - Date.now());
                watched = { by: 'timer' };
            }
            const watchedAt = Date.now();

            const isAd = await video.strictAd;
            if (isAd) this.ads += 1;
            const onNiche = plan.onNiche >= 0.5;
            if (onNiche) this.onNiche += 1;
            if (video.place === 'feed') {
                this.feedVideos += 1;
                if (onNiche) this.feedOnNiche += 1;
            } else {
                this.searchVideos += 1;
                if (onNiche) this.searchOnNiche += 1;
            }
            // After the watch, like someone who decides at the end: follow the creator.
            const followStart = Date.now();
            const followed = supported.follow && !isAd ? await this.followCreator(supported.followHow) : undefined;
            const followEnd = Date.now();
            if (followed) this.advancedOnItsOwn = false;
            if (plan.watch === 'skip') {
                this.skips += 1;
                this.skipScreenMs.push(Date.now() - video.arrivedAt);
            }
            // Only a video left playing a while can have moved on by itself; a skip has no time to.
            if (!this.advancedOnItsOwn && plan.watch !== 'skip' && video.reelId && this.adapter.currentReelId) {
                const now = await this.adapter.currentReelId(this.context).catch(() => undefined);
                if (now && now !== video.reelId) this.advancedOnItsOwn = true;
            }
            // Time is up: the last video is not swiped away; it stays on screen a
            // moment, like someone putting the phone down, then the app closes.
            const last = this.remainingMs <= 0;
            let accountCheck: AccountCheck | undefined;
            let accountCheckAt: Span | undefined;
            if (!last && this.accountCheckAfter !== undefined && video.index >= this.accountCheckAfter) {
                const checkStart = Date.now();
                accountCheck = await this.checkAccount();
                accountCheckAt = [checkStart, Date.now()];
                // Back on the feed: whatever was there is swiped on as usual.
                this.advancedOnItsOwn = false;
            }
            let swipe: SwipeRecord | null = null;
            const detourStart = Date.now();
            const detour = last || this.accountCheckAfter !== undefined ? undefined : await this.searchDetour();
            const detourEnd = Date.now();
            if (last) await sleep(finalLingerMs());
            else if (detour) console.log(`[agent] ${detour === 'opened' ? 'on the search results' : 'back on the main feed'}`);
            else if (this.advancedOnItsOwn) console.log('[agent] already on the next video; not swiping');
            else swipe = await this.swipe(isAd || SHOP_POST.test(video.caption));
            const arrivedAt = Date.now();
            const swipeAt: Span | undefined = swipe ? [detourEnd, arrivedAt] : undefined;

            const rel = (at: number) => at - video.arrivedAt;
            const span = ([start, end]: Span): Span => [rel(start), rel(end)];
            const { marks } = video;
            const spans: VideoSpans = {
                ...(SETTLE_MS > 0 ? { settle: span([marks.startedAt, marks.settledAt]) } : {}),
                screenshot: span([marks.settledAt, marks.shotAt]),
                images: span([marks.shotAt, marks.imagesAt]),
                ocr: span([marks.imagesAt, marks.ocrAt]),
                inspect: span([marks.imagesAt, marks.inspectAt]),
                observed: rel(video.observedAt),
                ...(trace.model ? { model: span([trace.model.start, trace.model.end]) } : {}),
                decided: rel(decidedAt),
                ...(actionSpans.length ? { actions: actionSpans.map(({ kind, at }) => ({ kind, at: span(at) })) } : {}),
                watched: rel(watchedAt),
                ...(followed ? { follow: span([followStart, followEnd]) } : {}),
                ...(accountCheckAt ? { accountCheck: span(accountCheckAt) } : {}),
                ...(detour ? { search: span([detourStart, detourEnd]) } : {}),
                ...(swipeAt ? { swipe: span(swipeAt) } : {}),
                end: rel(arrivedAt),
            };

            const { record } = video;
            const { decision: givenDecision, ...summaryExtra } = logExtra as Record<string, unknown> & { decision?: DecisionRecord };
            const auto = typeof logExtra.auto === 'string' ? logExtra.auto : undefined;
            const decision: DecisionRecord | undefined = givenDecision
                ?? (auto === 'model-error' ? { by: 'model-error', error: 'unknown' } : auto ? { by: 'rule', rule: auto } : undefined);
            const line = {
                video: video.index, caption: video.caption, isAd, ...(video.reelId ? { reelId: video.reelId } : {}),
                place: video.place, plan, timed, ...(points.length ? { reactionPoints: points } : {}), watched, liked, ...(canSave ? { saved } : {}), ...(commented ? { commented } : {}),
                ...(followed ? { followed } : {}), ...(detour ? { search: detour } : {}),
                ...(this.advancedOnItsOwn ? { advancedOnItsOwn: true } : {}),
                decisionMs: decidedAt - video.observedAt, screenMs: arrivedAt - video.arrivedAt, swipe,
                ...(video.retrySwipes.length ? { retrySwipes: video.retrySwipes } : {}),
                ...(video.staleRechecks.length ? { staleRechecks: video.staleRechecks } : {}),
                ...(accountCheck ? { accountCheck } : {}), ...summaryExtra,
                ...(last ? { last: true } : {}),
                spans,
            };
            const row = datasetRow(line, {
                frame: record.frame,
                modelInput: record.modelInput,
                evidence: record.evidence,
                checks: {
                    ad: {
                        isAd, adapter: record.adapterAd, strict: isAd && !video.isAd,
                        ...(record.captionAdLabel ? { captionLabel: record.captionAdLabel } : {}),
                    },
                    shop: SHOP_POST.test(video.caption),
                    ...(record.autoSkip ? { autoSkip: record.autoSkip } : {}),
                    ...(record.noControls ? { noControls: true } : {}),
                    ...(video.reelId ? { reelId: video.reelId } : {}),
                    verification: blocker ?? null,
                    ...(record.handledScreens ? { handledScreens: record.handledScreens } : {}),
                },
                ...(decision ? { decision } : {}),
                actions: {
                    watch: { plannedMs: timed.watchMs, actualMs: watchedAt - video.arrivedAt, by: watched.by },
                    ...(progress.length ? { progress } : {}),
                    ...(taps.length ? { taps } : {}),
                },
                outcome: {
                    ...(after.liked !== undefined ? { likedAfterTap: after.liked } : {}),
                    ...(after.saved !== undefined ? { savedAfterTap: after.saved } : {}),
                },
                arrival: record.arrival,
            });
            await appendFile(path.join(this.logDirectory, 'decisions.jsonl'), `${JSON.stringify(row)}\n`).catch(() => undefined);

            if (last) return { summary: await this.stop('completed') };
            // When we didn't swipe, the app moved on itself: no "same video" check.
            return { observation: await this.observe(arrivedAt, swipe ? video : undefined) };
        } finally {
            this.busy = false;
        }
    }

    /**
     * Opens the search results once the feed has been scrolled long enough,
     * and leaves them after enough result videos. Returns what it did, or
     * undefined to swipe on as usual. A failed search is logged and the
     * session stays on the main feed; AppStuckError stops it.
     */
    private async searchDetour(): Promise<'opened' | 'left' | undefined> {
        const search = this.extras.search;
        if (!search) return undefined;
        if (this.searchState === 'pending' && Date.now() - this.startedAt >= search.afterMs) {
            this.searchState = 'done';
            if (!this.adapter.openSearch || !this.adapter.leaveSearch) {
                this.searchError = 'unsupported';
                console.log(`[agent] search skipped: not supported on ${this.adapter.label} yet`);
                return undefined;
            }
            try {
                console.log(`[agent] searching ${JSON.stringify(search.query)}`);
                await this.adapter.openSearch(this.context, search.query);
                this.searchState = 'in';
                this.place = 'search';
                return 'opened';
            } catch (error) {
                if (error instanceof AppStuckError) throw error;
                this.searchError = error instanceof Error ? error.message : String(error);
                console.log(`[agent] search failed, staying on the main feed: ${this.searchError}`);
                return undefined;
            }
        }
        if (this.searchState === 'in' && this.searchVideos >= search.videos) {
            this.searchState = 'done';
            await this.adapter.leaveSearch!(this.context);
            this.place = 'feed';
            return 'left';
        }
        return undefined;
    }

    /** Follows the video's creator; a failure is logged and the session goes on, AppStuckError stops it. */
    private async followCreator(asked?: FollowHow): Promise<{ how: FollowHow; verified?: boolean; profileVideos?: number; ms?: number; error?: string }> {
        const modes = this.adapter.followModes ?? ['plus', 'profile'];
        // The plan names the way only on Farm Bench (the scripted decider); otherwise it's a draw.
        const preferred: FollowHow = asked ?? (Math.random() < PROFILE_FOLLOW_CHANCE ? 'profile' : 'plus');
        // In search results the profile's way back ends on the search player, not the main feed it checks for.
        const usable = this.place === 'search' && modes.includes('plus') ? ['plus' as const] : modes;
        const how: FollowHow = usable.includes(preferred) ? preferred : usable[0]!;
        try {
            const { verified, profileVideos, durationMs } = await this.adapter.follow!(this.context, how);
            this.follows += 1;
            if (this.place === 'search') this.searchEngagement.follows += 1;
            console.log(`[agent] followed (${how}${profileVideos ? `, watched ${profileVideos} of their videos` : ''})${verified ? '' : ' (not confirmed)'} in ${(durationMs / 1000).toFixed(1)} s`);
            return { how, verified, ...(profileVideos ? { profileVideos } : {}), ms: durationMs };
        } catch (error) {
            if (error instanceof AppStuckError) throw error;
            const message = error instanceof Error ? error.message : String(error);
            console.log(`[agent] follow failed: ${message}`);
            return { how, error: message };
        }
    }

    /** Checks (and if needed switches) the account; a failure stops the session rather than scroll on the wrong one. */
    private async checkAccount(): Promise<AccountCheck> {
        let check: AccountCheck;
        try {
            check = await this.adapter.ensureAccount!(this.context, this.account!);
        } catch (error) {
            // Keep the screen the check gave up on: without it a failed read can't be told from a popup or a wrong screen.
            const frame = await this.context.screenshot().catch(() => undefined);
            if (frame) {
                const file = path.join(this.logDirectory, `account-check-failed.${frame[0] === 0x89 ? 'png' : 'jpg'}`);
                await writeFile(file, frame).then(() => console.log(`[agent] account check failed: screen saved to ${file}`), () => undefined);
            }
            throw error;
        }
        this.accountCheck = check;
        this.accountCheckAfter = undefined;
        console.log(`[agent] account check: was ${check.from}${check.switched ? `, switched to ${this.account}` : ''} (${(check.durationMs / 1000).toFixed(1)} s)`);
        return check;
    }

    /**
     * Comments on the video on screen. A failed comment is logged and the
     * video goes on; a comment sheet that won't close stops the session.
     */
    private async leaveComment(text: string): Promise<{ text: string; verified?: boolean; ms?: number; steps?: Record<string, number>; error?: string }> {
        try {
            const { verified, durationMs, steps } = await this.adapter.comment!(this.context, text);
            this.comments += 1;
            this.lastCommentAt = this.decisionMs.length;
            const timing = durationMs !== undefined ? ` in ${(durationMs / 1000).toFixed(1)} s ${JSON.stringify(steps ?? {})}` : '';
            console.log(`[agent] commented ${JSON.stringify(text)}${verified ? '' : ' (not confirmed)'}${timing}`);
            return { text, verified, ...(durationMs !== undefined ? { ms: durationMs } : {}), ...(steps ? { steps } : {}) };
        } catch (error) {
            if (error instanceof AppStuckError) throw error;
            const message = error instanceof Error ? error.message : String(error);
            console.log(`[agent] comment failed: ${message}`);
            return { text, error: message };
        }
    }

    /**
     * Keeps a `full` video on screen until it has played to the end (the
     * progress bar loops back to the start), the app moves on, or the cap
     * (counted from `shownAt`, when the video appeared). Likes and saves in
     * `reactions` are done as the bar passes their point; any still pending
     * when the video ends are done in the moment before the swipe. Returns
     * `no-bar` (nothing done) when the video has no bar to read.
     */
    private async watchToEnd(
        shownAt: number,
        reelId: string | undefined,
        onReading: (reading: { progress?: number; liked?: boolean }) => void,
        reactions: {
            /** Times through the video before the swipe (2: watched again; still within the cap). */
            loops?: number;
            points: ProgressReaction[];
            /** No reaction before this (Date.now() time), however far the video is. */
            notBefore: number;
            /** When the next action may start (the gap after the last one). */
            readyAt: () => number;
            perform: (kind: 'like' | 'save') => Promise<void>;
        },
    ): Promise<WatchOutcome | { by: 'no-bar' }> {
        const capEnd = shownAt + FULL_WATCH_CAP_MS[this.personality];
        let tracker = new ReelWatchTracker();
        let loopsLeft = reactions.loops ?? 1;
        const pending = [...reactions.points].sort((a, b) => a.atProgress - b.atProgress);
        let lastProgress: number | undefined;
        let misses = 0;
        /** The rest of the reactions, a gap apart: the video is ending. */
        const finishReactions = async () => {
            for (const point of pending.splice(0)) {
                await sleep(reactions.readyAt() - Date.now());
                await reactions.perform(point.kind);
            }
        };
        while (Date.now() < capEnd) {
            const reading = await this.adapter.readProgress(this.context).catch(() => ({} as { progress?: number; reelId?: string; liked?: boolean }));
            onReading(reading);
            if (reelId && reading.reelId && reading.reelId !== reelId) {
                this.advancedOnItsOwn = true;
                if (pending.length) console.log(`[agent] ${pending.map((point) => point.kind).join(' and ')} skipped: the video moved on by itself`);
                return { by: 'advanced', lastProgress: lastProgress ?? 0 };
            }
            if (reading.progress === undefined) {
                misses += 1;
                // Two misses before any reading: this video has no bar.
                if (lastProgress === undefined && misses >= 2) return { by: 'no-bar' };
            } else {
                lastProgress = reading.progress;
                const state = tracker.add({ atMs: Date.now(), progress: reading.progress });
                if (state.kind === 'completed' || reading.progress >= 0.98) {
                    await finishReactions();
                    if (--loopsLeft > 0) {
                        // Watched again from the start: a fresh tracker for the next pass.
                        console.log('[agent] watching it again');
                        tracker = new ReelWatchTracker();
                        await sleep(Math.min(1500, capEnd - Date.now()));
                        continue;
                    }
                    // Swipe a moment after the loop starts, like a person would.
                    await sleep(Math.min(300 + Math.random() * 1200, capEnd - Date.now()));
                    const videoMs = state.kind === 'completed' ? state.durationMs : undefined;
                    return { by: 'progress', completed: true, lastProgress: reading.progress, ...(videoMs ? { videoMs } : {}) };
                }
                const next = pending[0];
                const now = Date.now();
                if (next && reading.progress >= next.atProgress && now >= reactions.notBefore && now >= reactions.readyAt()) {
                    pending.shift();
                    await reactions.perform(next.kind);
                    continue; // read the bar again right away: the tap took a while
                }
            }
            await sleep(Math.min(900, capEnd - Date.now()));
        }
        if (lastProgress === undefined) return { by: 'no-bar' };
        await finishReactions();
        return { by: 'progress', completed: false, lastProgress };
    }

    /**
     * Taps like or save on the current video, located right before the tap
     * (the rail moves, and Reels can move on by themselves). Heart and bookmark
     * are toggles: one already on is left alone. True when it tapped.
     */
    private async tapReaction(
        kind: 'like' | 'save', reelId: string | undefined,
        observer: { tap(tap: TapRecord): void; controls(state: { liked?: boolean; saved?: boolean }): void; sinceArrival(): number },
    ): Promise<boolean> {
        const atMs = observer.sinceArrival();
        const controls = await this.adapter.locateControls(this.context, reelId).catch((error: unknown) => {
            console.log(`[agent] control detection failed: ${error instanceof Error ? error.message : String(error)}`);
            return undefined;
        });
        // A state read here is also the outcome of an earlier tap on this video.
        observer.controls({
            ...(controls?.like ? { liked: controls.like.liked } : {}),
            ...(controls?.save ? { saved: controls.save.saved } : {}),
        });
        const radius = this.adapter.tapRadius !== undefined ? { radius: this.adapter.tapRadius } : {};
        const button = kind === 'like'
            ? controls?.like && { x: controls.like.x, y: controls.like.y, on: controls.like.liked }
            : controls?.save && { x: controls.save.x, y: controls.save.y, on: controls.save.saved };
        if (!button) {
            console.log(kind === 'like' ? '[agent] like skipped: button not found confidently (or the video changed)' : '[agent] save skipped: button not found confidently');
            observer.tap({ kind, atMs, target: null, result: 'not-found' });
            return false;
        }
        if (button.on) {
            observer.tap({ kind, atMs, target: button, result: 'already-on' });
            return false;
        }
        const point = await tapCoordinate(this.context.touch, button.x, button.y, kind === 'like' ? 'Like' : 'Save', radius);
        observer.tap({ kind, atMs, target: button, point, result: 'tapped' });
        if (kind === 'like') this.likes += 1;
        else this.saves += 1;
        if (this.place === 'search') this.searchEngagement[kind === 'like' ? 'likes' : 'saves'] += 1;
        return true;
    }

    /** `careful`: an ad, shop post or retry, where the app's ad swipe (if any) starts above the buttons. */
    private async swipe(careful = false): Promise<SwipeRecord> {
        if (careful && this.adapter.adSwipe) return swipeRecord('ad', await this.adapter.adSwipe(this.context));
        if (this.swipeStyle && this.swipes) {
            return swipeRecord(this.swipeStyle, await performSwipe(this.context.touch, this.swipes.next()));
        }
        return swipeRecord('fixed', await this.adapter.fixedSwipe(this.context));
    }

    /**
     * A verification screen is up: touch nothing more, pause the account on this phone, end the session.
     * `phrase` is what gave it away (the OCR'd phrase, or the model's call).
     */
    async stopForVerification(phrase: string): Promise<SessionSummary> {
        const udid = this.context.device.udid;
        if (!sessionStartSteps(Boolean(this.extras.bench)).accountPauses) {
            console.error(`[agent] verification screen ("${phrase}") on Farm Bench: stopping (no account is paused on the bench)`);
            this.verificationPhrase = phrase;
            return this.stop('verification');
        }
        console.error(`[agent] VERIFICATION SCREEN ("${phrase}") on ${this.adapter.label}: stopping and pausing ${this.account ?? 'this phone'} until you check it`);
        await pauseAccount({
            udid, app: this.adapter.app, phrase, at: new Date().toISOString(), logDirectory: this.logDirectory,
            ...(this.account ? { account: this.account } : {}),
        }).catch((error: unknown) => console.error(`[agent] could not save the pause: ${error instanceof Error ? error.message : String(error)}`));
        this.verificationPhrase = phrase;
        return this.stop('verification');
    }

    /** Ends the session (idempotent) and returns its summary. */
    async stop(reason: SessionSummary['reason'] = 'stopped'): Promise<SessionSummary> {
        if (this.closed) return this.closed;
        // Videos the model decided on; the last one observed may not have been.
        const judged = this.decisionMs.length;
        const rate = (count: number) => (judged ? Math.round((count / judged) * 100) / 100 : 0);
        const summary: SessionSummary = {
            reason,
            ...(this.verificationPhrase ? { verification: this.verificationPhrase } : {}),
            app: this.adapter.app,
            ...(this.context.device.name.trim() ? { device: this.context.device.name.trim() } : {}),
            udid: this.context.device.udid,
            ...(this.account ? { account: this.account } : {}),
            personality: this.personality,
            videos: judged,
            onNiche: this.onNiche,
            onNicheShare: rate(this.onNiche),
            skips: this.skips,
            likes: this.likes,
            saves: this.saves,
            comments: this.comments,
            follows: this.follows,
            feedVideos: this.feedVideos,
            feedOnNicheShare: this.feedVideos ? Math.round((this.feedOnNiche / this.feedVideos) * 100) / 100 : 0,
            ...(this.extras.search
                ? {
                    search: {
                        query: this.extras.search.query, videos: this.searchVideos, onNiche: this.searchOnNiche, ...this.searchEngagement,
                        ...(this.searchError ? { error: this.searchError } : this.searchState === 'pending' ? { error: 'session ended first' } : {}),
                    },
                }
                : {}),
            goal: this.goal,
            likeRate: rate(this.likes),
            saveRate: rate(this.saves),
            ads: this.ads,
            medianDecisionMs: median(this.decisionMs),
            medianTimeToDecisionMs: median(this.timeToDecisionMs),
            medianSkipScreenMs: median(this.skipScreenMs),
            elapsedMs: Date.now() - this.startedAt,
            logDirectory: this.logDirectory,
            ...(this.accountCheck ? { accountCheck: this.accountCheck } : {}),
            ...(this.extras.source ? { source: this.extras.source } : {}),
            ...(this.extras.meta ? { meta: this.extras.meta } : {}),
        };
        this.closed = summary;
        await Promise.all(this.writes);
        await stopCaptureLog(this.context.device.udid);
        await writeFile(path.join(this.logDirectory, 'summary.json'), JSON.stringify(summary, null, 2)).catch(() => undefined);
        // A doomscroll leaves the screen locked; Farm Bench runs back to back and leaves it on.
        await disconnectApp(this.context, { lock: !this.extras.bench });
        if (!this.extras.bench) {
            // A clean end keeps the preflight's pass good for another 30 min (any app); an error or a verification screen drops it.
            await recordSessionEnd(this.context.device.udid, reason === 'error' || reason === 'verification' ? 'error' : 'ok')
                .catch((error: unknown) => console.log(`[agent] preflight cache not updated: ${error instanceof Error ? error.message : String(error)}`));
        }
        console.log(`[agent] run report: ${runStatsLine(summary)}`);
        // A failed report never fails the session.
        await writeRunReport(this.logDirectory).then((file) => {
            if (file) console.log(`[agent] report ${file} · timeline ${path.join(path.dirname(this.logDirectory), 'timeline.html')}`);
        }).catch((error: unknown) => {
            console.log(`[agent] run report not written: ${error instanceof Error ? error.message : String(error)}`);
        });
        return summary;
    }
}
