# Handoff 2: finish Track 2 (BLE HID backend) — state on 2026-11-30 evening

> Note (2026-12-01): history. File and class names here are from that time. Since then the control classes
> (`WdaRemoteControl`, `CoreDeviceRemoteControl`, `BleRemoteControl`, `PhoneControl`, the `phoneControlFor`
> factory) were replaced by `Phone`, hands and eyes, and files moved. See "Hands, eyes, brain" in
> `docs/architecture.md`.

Read first: `docs/ble-handoff-prompt.md` (the original goals 1–7, hardware, limits) and `docs/ble-backend.md`.
Worktree `/Users/JR/VSCode/tiktok-farm-ble`, branch `ble-hid-backend`. Never touch `/Users/JR/VSCode/tiktok-farm`.
Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Rules from the user (important)
- **Ask before every TikTok (or IG/FB) batch on the phone**, saying what it does (videos, likes/comments), and
  wait for a go — even though the original handoff says "autonomous". Home screen / Farm Bench runs need no ask.
- Likes etc. are allowed in batches the user approves. Keep TikTok tests tiny (~6–8 videos). Watch videos by
  their progress bar (never loop a short video; ~40 % to the end, others to 30–80 %, cap 30 s).
- The user watches the phone and often answers in French. Before calling a batch good, **look at the frames**:
  the caption-OCR "moved" check in `runs/tiktok-swipes.ts` is unreliable (it said MOVED twice when the feed
  had not moved).
- Phone Wi-Fi must be on (a batch failed once because it was off).

## Goal status
1. **Dry-run tap-check: PASS.** 24/24 within 2 pt, max 1.48, mean 0.77 pt, 0 homings (`runs/tap-check-dry-3.log`,
   seed 4, after the detector fix). Earlier: 24/24 (seed 1), 23/24 (seed 2, one 2.74 pt miss: small corrections are noisy).
2. **Press tap-check: PASS.** 25/25 real clicks within 2 pt on the empty 3rd Home page (y 300–700), max 1.49,
   mean 0.81 pt, 0 homings, 2 serial hiccups recovered (`runs/tap-check-press-1.log`).
3. **Flows routed: DONE** (`8813559`). `src/devices/flow-control.ts` (`openFlowRemote`, `unlockPhone`,
   `openFlowApp`, `DevicectlAppSession`); agent session, TikTok doomscroll/post/detect-check, IG/FB reels use it.
   `test/flow-control.test.ts` proves WDA phones send identical WDA requests. Post refuses BLE (media import needs WDA).
4. **Swipes: IN PROGRESS** (see below).
5. Not started (needs: TikTok comment sheet confirmed on screen — `src/tiktok/comment.ts` says unconfirmed — and
   11 Pro Max keyboard references, see below).
6. typecheck OK; `npm test` 671 pass, only the 2 known Farm Bench failures.
7. Not started (tick the plan checklist, update `docs/ble-backend.md` with numbers + how to run).

## Commits this session (on top of 7ffb90e)
- `0711a3a` ring detector: colour tolerance 70→35 (pointer over the red Jeux icon was rejected) + full-res
  sub-pixel refinement (old centre was ~1 pt off; synthetic error now 0.01 pt).
- `8813559` flow routing (goal 3). `30f97f9` merge `farm-bench` (TikTok comments opt-in, swipe tuning).
- `0fb88a2` keyboard match skips keys under the pointer (`ScreenKeyboard.occluded`, `BleRemoteControl.pointerOcclusion`);
  `agent:scroll --comments` (TikTok comments are opt-in).
- `dd4ea5c` drags: start tolerance 15 pt, `swipeCorrectionPt` 8; `restOffRightShare` 0.72 (after a press right of
  72 % width the pointer glides to x 42–62 %, not while typing).
- `93e881b` BLE feed swipes ≥ 200 pt (`BLE_MIN_SWIPE_TRAVEL_PT`; `SwipeGenerator` minTravel above the recorded range).
- `33e1f2f` BLE swipe start y ≤ 600 (`BLE_MAX_SWIPE_START_Y_PT`; a low start opened a "Paris" location pill).
- Uncommitted → commit it: `BleRemoteControl.lastDrag` (planned ms, reports, sent ms, length of the last drag).

## New facts measured
- **iOS 27.2.1 DVT frames DO show the pointer** (red ring), visible ~2 s → ~15 s after the last move, then hidden.
  So flow screenshots are not pointer-free on BLE (handled for keyboard matching and the right rail).
- Gain probe `--write` gave planGain 0.942, restBonusPt 2.80 (in the worktree `devices.json`).
- Worktree `devices.json`: BLE phone now has `coordinateProfile: "iphonexr"` (same 414×896 pt; without it flows
  used iPhone 8 coords). Worktree `.env` has only OPENROUTER_API_KEY + TIKTOK_BUNDLE_ID (copied from main .env).
- TikTok on BLE: right-thumb flicks (110–190 pt) paged only ~80 %. ≥ 200 pt: A2 8/8 paged, B2 6/6 (likes 2/2
  confirmed red; a 3rd tap was lost because the video changed on its own as the script waited until 95 %).
  Fails seen afterwards: a swipe pressing the location pill (fixed by start y ≤ 600), the first swipe of A3
  (same TikTok Shop ad video stayed; cause unknown), one LIVE preview (swipe opened the LIVE side menu).
- **Farm Bench is installed on the 11 Pro Max** (built from `bench-app/`, team id = XCODE_ORG_ID in main .env).
  Replay launched with `xcrun devicectl device process launch --device <udid> --terminate-existing
  com.example.farmbench -- -replayAutostart YES -replayDrawings off -replayBoxes NO` (scenario pushed:
  `.bench-runs/scenarios/tiktok-2026-11-30T16-20-09-553`). `runs/bench-swipes.ts N` swipes and analyses the pulled
  results (`runs/bench/results-20261130-171950.json`).
- **Key finding from Farm Bench (8 BLE swipes, all `swipe_up`, starts within ~10–18 pt of plan):** iOS sees each
  swipe in **400–565 ms instead of the planned 141–194 ms**, with end speed **0.1–0.4 pt/ms** (no flick) and
  movement in bursts: 50–100 ms stalls with no movement, then 30 pt jumps. ESP32 notify_retries went 5855→5903
  during the run (0 drops); the link throttled itself ("48 notify retries -> report interval 25.5 ms"). Touches
  are `type direct`, radius 44.80 constant; Farm Bench also logged **578 hover events and mice=1** (a mouse is
  visible to apps — a detection tell to note in the docs). So TikTok gets slow drags without fling velocity: they
  page only when long, which explains the flaky swipes.

## Next steps
1. Commit `lastDrag`. Re-run `node --import tsx runs/bench-swipes.ts 6` on Farm Bench (no ask needed) to compare
   host-side send time (`lastDrag.sentMs`) with what iOS recorded. If the Mac sends in ~200 ms but iOS spreads
   it over 500 ms, it is BLE delivery (radio congestion / phone Wi-Fi coexistence / one notify per 15 ms
   connection event): try fewer, bigger reports (stay ≤ 24 units), a shorter connection interval in the
   firmware, or check notify pacing in `firmware/ble-hid/`. If the Mac itself is slow, fix `dragAndRelease`
   pacing (link `reportIntervalMs` throttling to 25.5 ms stretches drags).
2. Goal: Farm Bench swipes with real fling (end speed ≳ 0.8 pt/ms, duration close to plan), then ask the user
   for a TikTok swipe batch (A3: 6 swipes, no likes) and check frames by eye.
3. Batch C (ask first): open the TikTok comment sheet on one video, screenshot the empty box + keyboard
   (lower / upper / 123 layers), close without posting. Confirm `src/tiktok/comment.ts` (placeholder, red send
   button) and make 11 Pro Max keyboard references (`npm run keyboard:calibrate -- --scale 3 ...`; existing ones
   are XR 828 px and probably don't match iOS 27's keyboard). Farm Bench replay also has a comment box with the
   real keyboard — a no-ask way to test typing first.
4. Batch D (ask): tiny agent session with comments: `AGENT_COMMENT_CHANCE=1 AGENT_COMMENT_WARMUP_MIN=0 npm run
   agent:scroll -- --minutes 2 --niche "..." --comments --udid 00008030-00096C380238802E` (no --account: the
   phone's TikTok account is unknown; no pluginData for it). Consider `npm run bench:e2e -- --udid <11PM>
   --backend ble` as a no-ask rehearsal on Farm Bench first.
5. The full 10-minute session once, at the end (ask). Then goal 7 docs + checklist + final report.

## Open questions / caveats
- Scheduler `src/scheduler/executor.ts` and `src/devices/registration.ts` still build WDA clients (not routed).
- The LIVE-preview swipe failure and the A3 first-swipe failure are unexplained (maybe the slow drags above).
- The farm-bench merge brought the 2 known failing tests; they still fail the same way.
