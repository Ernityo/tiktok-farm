# Handoff: finish Track 2 (BLE HID backend)

> Note (2026-12-01): history. File and class names here are from that time. Since then the control classes
> (`WdaRemoteControl`, `CoreDeviceRemoteControl`, `BleRemoteControl`, `PhoneControl`, the `phoneControlFor`
> factory) were replaced by `Phone`, hands and eyes, and files moved. `DvtScreenCapture` is now `HelperEyes`
> on the device helper (`src/devices/helper/`). See "Hands, eyes, brain" in `docs/architecture.md`.

You are finishing Track 2 of `docs/control-hardening-and-ble-plan.md` in the git worktree
`/Users/JR/VSCode/tiktok-farm-ble` (branch `ble-hid-backend`, 24 commits on top of farm-bench `af2c31d`).
Work only in this worktree. Never touch `/Users/JR/VSCode/tiktok-farm` (the main checkout has uncommitted work) or
its `devices.json`. Commit as you go, in small logical commits, each message ending with:
`Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`

## Goal (done = all of these pass, with the evidence written down)
1. `npm run ble:tap-check` dry run: 20+ consecutive targets within 2 pt, zero homings during the run.
2. The same with `--press` on an empty Home-screen page (or another screen where a click does nothing), so real
   clicks land within 2 pt.
3. The TikTok flows drive the BLE phone. Today `src/tiktok/*` (and the IG/FB scroll/post scripts) create their own
   WDA client, so they bypass `RegistryRemoteControl`. Route them through the per-device remote so a phone with
   `controlBackend: "ble"` works and WDA phones behave exactly as before (prove that with tests).
4. Swipes over BLE (press-drag through AssistiveTouch) change TikTok videos reliably.
5. The plan's final check: one TikTok doomscroll session with likes and comment typing completes with 0 unrecovered
   BLE faults and 0 drifted mis-taps. Keep every earlier TikTok test tiny (~5–10 videos: long sessions hurt the
   account's algorithm). Run the full 10-minute session once, only at the very end.
6. `npm run typecheck` passes, and `npm test` passes except the 2 known Farm Bench failures (one in
   `test/bench-finger.test.ts`, "finger reference: trainer gestures…" in `test/bench-scorecard.test.ts`).
7. Tick the Track 2 checklist in the plan doc and update `docs/ble-backend.md` with the final numbers and how to run
   everything.

You may use the BLE phone and the ESP32 autonomously, as much as needed, until the goal is reached. No need to ask
before each run. Limits: only the iPhone 11 Pro Max below; no purchases, posts, follows, account or settings changes;
stay off Instagram/Facebook; on TikTok only what goal 4/5 needs.

## Hardware
- BLE phone: iPhone 11 Pro Max, udid `00008030-00096C380238802E`, iOS 27.2.1, 414x896 pt, 3x, on USB. Its entry is in
  the worktree's gitignored `devices.json` (controlBackend `ble`, serial port, calibration, pointer style).
- ESP32 on `/dev/cu.usbserial-0001` (460800 baud), firmware `firmware/ble-hid/` (already flashed and bonded).
  Check with `npm run ble:ping -- /dev/cu.usbserial-0001`: expect `connected=1 mouse_sub=1 READY`.
  The serial port must be opened with DTR on and RTS off, then flushed (the link already does this).
- Pointer (Réglages → Accessibilité → Contrôle du pointeur): red ring, outer radius 36.7 pt, border 7.7 pt,
  rgb (175,34,14), bigger size, contrast on, auto-hide off.
- Pointer frames must come from the CoreDevice screenshot service (`DvtScreenCapture` service `coredevice`). DVT
  screenshots never show the pointer. CoreDevice needs the Developer Disk Image:
  `~/.local/share/uv/tools/pymobiledevice3/bin/pymobiledevice3 mounter auto-mount --udid 00008030-00096C380238802E`
  (lost on every phone reboot). If devicectl says "Failed to allocate RSD device", run `pkill CoreDeviceService`.
- A Python with pyserial: `/Users/JR/VSCode/iphone-research/control/.venv/bin/python`.

## What is built (read the code and `git log --oneline af2c31d..HEAD`)
- `src/devices/ble/serial-link.ts` — echo-checked link, pong health, idempotent press/release, `runGesture` retry.
- `src/devices/ble/pointer-planner.ts` — curved, size-varied moves, vector gain model, `planGain` / `restBonusPt`,
  gaps capped at 28 ms, `planSpringBoardHoming` (Home screen only, never in apps).
- `src/devices/ble/cursor-tracker.ts` — finds the pointer (stock grey disc or coloured ring), `correctionTo`.
- `src/devices/ble/ble-remote.ts` — `BleRemoteControl` (tap/doubleTap/longPress/swipe/typeText, devicectl apps,
  verify-before-press policy, correction loop of up to 3 with re-check).
- `src/devices/registry-remote.ts` — `RegistryRemoteControl` dispatches per udid (wda / ble).
- CLIs: `ble:ping`, `ble:move-check`, `ble:cursor-check`, `ble:calibrate`, `ble:gain-probe` (with `--write`),
  `ble:tap-check` (dry run by default, `--press` to click).

## Measured facts (don't rediscover them)
- Per report of s units (each non-zero component ≥ minStep): moves `gainPerUnit*|v| - offsetPt` along the report's
  vector ("vector" model; the axis model is 3–12% worse). Calibrated: gainPerUnit 1.10, offsetPt 2.83, linear 5..24 u,
  iOS accelerates above 24 u. Small reports were erratic once, during radio congestion.
- Same-size reports 17–25 ms apart match the model within 0.6%. Gaps of 35–50 ms move 10–20% MORE.
- After ≥1 s still, the first report moves about +4 pt extra; the extra fades over a burst (+4.3 pt at k=1, +1.0 at k=8).
- Whole planner moves fell a steady ~5.4% short (ratio 0.937–0.954 over 12 moves, 300–450 pt), even though single
  reports are exact. Likely iOS smooths velocity across varying report sizes. `planGain` + `restBonusPt` were added
  for this, but **not yet measured or verified**: run
  `npm run ble:gain-probe -- --udid 00008030-00096C380238802E --devices devices.json --skip pacing,angles --write --out gain-probe-write.json`
  then the tap-check dry run. If a flat bonus over-corrects long moves, model it as decaying.
- iOS hides an idle pointer even with auto-hide off, sometimes after the link reopens: wake it with an out-and-back
  nudge using reports ≥ minStep (e.g. (10,10) then (-8,-8)) and wait ~800 ms. One nudge isn't always enough.
- In the top-left corner the big ring is mostly off screen and can't be detected. Homing is not repeatable (6.7 pt
  between two runs). Prefer visual relocation; home only on SpringBoard as a last resort.
- Last tap-check (before the latest fixes): 8/24 within 2 pt. Long moves undershot 20–60 pt, and some
  "corrections" never ran (that bug is fixed in `d60bfbb`). The ESP32 drop counters stayed unchanged, so the error
  is iOS's response, not lost reports.
- A CoreDevice grab takes 0.5–1.5 s, so verifying every press is slow. Tune the verify policy for speed vs accuracy
  once taps are accurate.

## Suggested order
1. Mount the DDI, ping, `ble:gain-probe --write`, `ble:tap-check` dry run. Iterate on the model and the correction
   loop until goal 1 passes (store tap-check logs and stats under `docs/` or a gitignored `runs/` folder; quote the
   final numbers in the docs).
2. Goal 2 (`--press` on an empty Home page; swipe to a free page first or use a screen where clicks are harmless).
3. Goal 3 (route flows through the per-device remote), with tests.
4. Goals 4–5 on TikTok: tiny tests first, the full session once.
5. Goal 7 docs and checklist; a final report listing what passed, the numbers, and anything left open.
