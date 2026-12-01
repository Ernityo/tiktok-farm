# Hands / eyes / brain plan

Written 2026-12-01. Status: all steps (0 to 9, and 5b) are done on branch `hands-eyes-brain`. Steps 0 to 5, 5b, 7 and 3 were checked on the three phones; steps 6 and 8 are refactors covered by tests; step 9 is the report [backend-comparison.md](backend-comparison.md). What is still open is listed in "What is left" below.

The structure as it is now is described in `docs/architecture.md`, "Hands, eyes, brain".

## Goal

Keep the three backends for a mid-term test, one per phone, and decide later which to keep.
Split the code that touches a phone into three parts with clear borders:

- **Hands**: act on the phone. Same actions on every phone (tap, swipe, press a button, open an
  app), different tools underneath.
- **Eyes**: return images of the screen. Same calls on every phone, different tools underneath,
  as fast as the tool allows at a quality the brain can read.
- **Brain**: reads images from the eyes, decides, and tells the hands what to do. It never knows
  which tool is underneath.

## Phones

| Phone | Hands | Eyes | Apps (open / close) |
| --- | --- | --- | --- |
| iPhone XR (iOS 18) | WDA | WDA (MJPEG frame, lossless PNG) | WDA session |
| iPhone SE3 (iOS 27) | CoreDevice HID | DVT screenshot | `devicectl` |
| iPhone 11 Pro Max (iOS 27) | BLE mouse (ESP32) | DVT screenshot, plus CoreDevice pointer frames | `devicectl` |

On the 11 Pro Max the USB cable is used only for eyes and apps. All touches go through the mouse.

## Decisions taken

1. All three backends stay until the comparison in step 9 is done.
2. Screen reading (OCR, icon matching, pixel checks, keyboard matching) belongs to the brain.
   Eyes return images only.
3. Brain means every piece of code that drives a phone: the agent session, the scripted
   doomscroll flows (TikTok, Instagram, Facebook), posting, comments, typing, the MCP tools and
   the dashboard's "Take new frame".
4. The WDA registration wizard, `wda-service` and `agent:frame-check` stay WDA-only tools. They
   are not brain code and keep using WDA directly.

## Target structure

### Interfaces

```ts
// One phone, opened once per process. The only thing brain code receives.
interface Phone {
    readonly udid: string;
    readonly screen: ScreenInfo;        // points and scale, read once
    readonly eyes: Eyes;
    readonly hands: Hands;
    close(): Promise<void>;
}

interface Eyes {
    /** The screen now, full resolution, as fast as the tool allows. May be JPEG. */
    frame(): Promise<Buffer>;
    /** The screen now as a lossless PNG (keyboard matching, fixtures). */
    lossless(): Promise<Buffer>;
}

interface Hands {
    /** What this phone's hands can do, so the brain never tests the class. */
    readonly can: { buttons: boolean; lockState: boolean; unlock: boolean };
    /** Limits the brain must respect when it plans a gesture (BLE: minimum swipe travel, highest swipe start). */
    readonly limits: { minSwipeTravelPt?: number; maxSwipeStartYPt?: number };
    /** Plays one planned gesture (the PointerAction lists from humanize.ts). */
    perform(actions: readonly PointerAction[]): Promise<void>;
    button(name: 'home' | 'lock' | 'volumeUp' | 'volumeDown'): Promise<void>;
    isLocked(): Promise<boolean>;
    openApp(bundleId: string, options: AppSessionOptions): Promise<AppSession>;
    terminateApp(bundleId: string): Promise<boolean>;
    appState(bundleId: string): Promise<AppState>;
    openUrl(url: string, options?: { bundleId?: string }): Promise<void>;
}
```

Notes:

- Opening and closing apps sits in the hands: it is an action on the phone.
- BLE hands need to see the pointer to aim. They get a private pointer-frame source (CoreDevice
  screen capture) when they are built; the brain never asks for those frames.
- The brain's images are not pointer-free on the 11 Pro Max: with the red-ring pointer, DVT
  frames draw it too, from about 2 s to 15 s after the last move (measured 2026-11-30). So the
  hands expose `occlusion()` (where the pointer may cover the screen; empty on WDA and
  CoreDevice) and keep resting the pointer off the app's right rail after a press. Brain code
  that matches pixels (the keyboard) skips what `occlusion()` covers.
- Tap, swipe, double tap and long press are not hand methods. They are gesture plans
  (`planTouchGesture`, `humanize.ts`, swipe profiles) that end in `hands.perform`. That is the
  "same logic, different tools" border.
- Typing and unlocking read the screen and then tap, so they are **brain skills** built on eyes
  and hands: `typeText(phone, text)` and `unlock(phone, passcode)`. Today each backend class has
  its own copy of the wiring.

### Folders

```
src/devices/
  phone.ts            Phone, Eyes, Hands, AppSession, shared types
  open-phone.ts       the one factory: devices.json entry -> Phone
  gestures.ts         planTouchGesture, validateAction (moved out of wda-remote.ts)
  eyes/               wda-eyes.ts, helper-eyes.ts, last-frame.ts
  hands/              wda-hands.ts, coredevice-hands.ts, ble/ (planner, tracker, serial link)
  apps/               devicectl.ts (one copy), wda-app-session.ts
  helper/             device_helper.py + its Node link (touch, buttons, lock state, screenshots, kill)
  skills/             typing.ts, screen-keyboard.ts, unlock.ts
  wda/                wda-service, prepare, identity check (WDA-only tools)
```

Brain code (`src/agent`, `src/tiktok`, `src/instagram`, `src/facebook`, `src/bench`, the
dashboard's frame route) imports only `phone.ts`, `open-phone.ts`, `gestures.ts` and `skills/`.
A test enforces it, in the style of `test/no-accessibility-tree.test.ts`.

### devices.json

Two fields replace the current mix (`controlBackend`, `captureSource`, `CAPTURE_SOURCE`,
`DVT_SCREENSHOTS`, and the silent "is pymobiledevice3 installed" check):

```json
{ "hands": "wda" | "coredevice" | "ble", "eyes": "wda" | "dvt" }
```

`eyes` defaults to `wda` for WDA hands and `dvt` for the others. `controlBackend` is still read
as an alias of `hands` so existing entries keep working.

## Steps

One subagent per step, each on branch `hands-eyes-brain`. `npm run check` passes at the end of
every step. Hardware rules as usual: the SE3 can be driven freely outside social apps; any run in
TikTok, Instagram or Facebook needs a go first; test scrolls stay at 5 to 10 videos; the app is
closed after a run.

0. **Baseline.** Before any change, measure each phone as it is now: time per `frame()` and per
   `lossless()` (median and worst of 50), and one `bench:e2e` run in Farm Bench. These numbers are
   the reference for steps 2, 3 and 9. Extend `agent:frame-check` so it measures any eyes, not
   only WDA.
1. **Interfaces and neutral types.** Add `phone.ts` and `gestures.ts`. Move `RemoteAction`,
   `PhoneTouch`, `ScreenInfo`, `AppState`, `planTouchGesture`, `validateAction` and
   `unlockWithKeypad` out of `wda-remote.ts` (it re-exports them for now). No behaviour change.
2. **Eyes.** `WdaEyes` (today's `ScreenCapture`: MJPEG frame with size check and lossless
   fallback) and `DvtEyes`. Last-frame recording happens in one wrapper around any eyes.
   CoreDevice and BLE phones use `DvtEyes`. Replace the capture knobs with the `eyes` field.
   **Done in code** (see "Step 2 notes"); the hardware check is still open.
3. **One helper process per phone.** Merge `dvt_screenshot.py` and `dvt_kill.py` into the HID
   helper: flags turn touch on or off and add the pointer-frame service, and screenshots come
   back as raw bytes instead of base64. One process and one tunnel serve hands and eyes of a
   phone, shared through the existing lease. Check on the SE3 and the 11 Pro Max that taps,
   frames and pointer frames still work, and compare latency with step 0.
   **Done** (see "Step 3 notes"), checked on the three phones.
4. **Hands.** Three classes implementing `Hands`. Both non-WDA hands use the single
   `DevicectlApps` (so the SE3 gains the "Failed to allocate RSD device" recovery and the kill
   fallback) and one `AppSession` class. Add `can` and `limits`.
   **Done in code** (see "Step 4 notes"); the hardware check is still open.
5. **Skills.** `typeText` and `unlock` become functions over a `Phone`. The BLE pointer
   occlusion and key tolerance reach typing through an optional hint from the hands.
   **Done** (see "Step 5 notes"). 5b, the unlock of the BLE phone without a hand, is done too.
6. **One factory.** `openPhone(device)` builds eyes and hands, resolves the WDA URL and runs the
   WDA identity check. Add the `hands` / `eyes` fields. Remove every other `new ...RemoteControl`.
   **Done** (see "Step 6 notes").
7. **Move the brain.** The agent session, the three doomscroll scripts, posting, comments, the
   MCP tools, the executor and the dashboard frame route take a `Phone`. Remove the
   `instanceof BleRemoteControl` checks, fix the trace's frame-source label (a BLE run is
   recorded as `mjpeg` today), add the import-border test.
   **Done** (see "Step 7 notes"), checked on the three phones.
8. **Delete and document.** Remove `PhoneControl`, the old `RemoteControl`, `getMjpegStream`
   outside the WDA wizard, the CoreDevice fake MJPEG stream, the env knobs and the re-exports.
   Rewrite the capture and control sections of `docs/architecture.md`.
   **Done** (see "Step 8 notes").
9. **Comparison report.** Same `bench:e2e` scenario and the same latency measurement on the three
   phones, in one table: frame time, gesture timing against plan, typing speed, touch tells
   (contact size, cadence), setup effort, failures. This is the input for choosing a backend.
   **Done** (see "Step 9 notes"): [backend-comparison.md](backend-comparison.md).

Steps 1, 4, 5, 6 and 8 are refactors covered by tests. Steps 2, 3 and 7 change what reaches a
phone and end with a hardware check.

## What is left

Collected from the step notes and from step 9. Nothing here blocks the choice of a backend; the choice
itself is the user's.

Decisions for the user:

- Which backend, or backends, to keep. The input is [backend-comparison.md](backend-comparison.md).
- The XR lossless source. It is WDA `/screenshot` now (faster, no helper process). DVT is still there with
  `"eyes": "dvt"`. This undid point 1.2 of `control-hardening-and-ble-plan.md`; confirm or put DVT back.
- Whether the four real-app scripts should set the WDA stream like the agent session does (JPEG frames
  instead of PNG). It needs a run in the real apps first.

Never run on a phone:

- The real-app scripts since they moved to `Phone`: `doomscroll`, the two Reels scripts, `post`,
  `detect:check`. They compile, and their parts are the ones the session uses.
- The MCP tools (`phone_tap`, `type_text`, `unlock_phone`, ...) and the dashboard page ("Take new frame",
  last frame). Unit and route tests only.
- A bench run that starts from a locked phone with a passcode. The bench launches Farm Bench before the
  session unlocks, and iOS refuses.
- `"eyes": "dvt"` on the XR through `devices.json`, `ble:calibrate` and `ble:gain-probe` on the new helper,
  `ble:tap-check --press`.
- The "Failed to allocate RSD device" recovery with `-q`, and the DVT kill as the fallback inside
  `terminateApp`.
- CoreDevice hands on a phone below iOS 27 (the refusal), a French Home-button phone and an English Face ID
  phone on the lock screen, a wrong passcode.
- Typing in the bench on the SE3 (no comment sheet screen), and digits or symbols on its keyboard.

Open problems:

- **BLE scorer.** `src/bench/touch-match.ts` guesses the Mac / phone clock difference wrongly on BLE runs and
  scores only part of the gestures (8 to 11 of 11 to 15 in step 9). There is no saved `ble` or `coredevice`
  bench baseline, and CoreDevice has no limits of its own in the scorecard.
- **BLE accuracy.** `ble:tap-check` reached 11 to 15 of 24 targets within 2 pt (24 of 24 in
  `ble-handoff-2.md`). In step 9 one tap of 26 missed its button by 1.8 pt, and "still N pt off after 3
  corrections" was logged 9 times in 4 runs.
- **One disturbed BLE run** (step 9): Farm Bench lost the front for 3.3 s right after its launch. Cause not
  found.
- **usbmuxd on the Mac** dropped every phone once during step 9 and did not list them again. The XR's WDA
  stays down until the cable is plugged in again. Cause not found.
- **Background processes come back.** A Farm Bench process, and often a Settings process, are listed again
  minutes after a confirmed close, with the Home screen in front. Cause not found.
- **SE3 purple status bar** in every screenshot. What sets it is not known.
- **Accessibility reads** (42 to 48) whenever a comment is typed in Farm Bench, on WDA and on BLE. Cause
  not known.
- **Tap drawings seen in BLE captures** on the comment sheet (4 regions), not on WDA.
- **"comment failed: found no send button"** in every bench run that types (XR and 11 Pro Max). The typed
  text is exact.
- **Checks near a limit:** swipe speed on the SE3 and the 11 Pro Max, swipe curvature on the 11 Pro Max.
- **Keyboards without a reference:** Settings search on the 11 Pro Max, Spotlight on the SE3. The typing
  skill refuses them, as designed.
- **Unlock details:** whether an app sees one more mouse while the helper's touch service is open on the
  11 Pro Max; the red-ring pointer shown for some seconds after a button press; the "Device Hub" banner seen
  once on the SE3; the 7.4 s lock seen twice on the XR.
- **SE3 swipes** use the "fixed" style (no recorded style for its screen).

Small code leftovers:

- `controlBackend` and `captureSource` are still read as old names of `hands` and `eyes`.
- `PhoneTouch` could become `Pick<Hands, 'perform'>`. `AGENT_FRAME_QUALITY` is read in two places.
- The dashboard, the worker and the MCP server each start their own device helper for the same phone.
- `ble/` is not inside `hands/`.

## Open points

- **Eyes quality against latency.** DVT frames are lossless PNG. Earlier measurement on the
  11 Pro Max: about 0.9 s per DVT grab and 1.5 s per CoreDevice grab, against 40-70 ms for a WDA
  MJPEG frame. Step 0 measures all three phones again; whether a faster source is worth adding
  depends on those numbers. Nothing is changed before they exist.
- **Order.** Step 1 changes no behaviour, so it may run before step 0 when a phone or
  `wda-service` is not ready yet.
- **Unlock on the 11 Pro Max: required, without a hand (user, 2026-12-01).** In production nobody
  wakes the phone. No WDA; a CoreDevice / DVT connection that is open only for the unlock is
  accepted. Step 5b: before a session, open the USB helper, read the lock state, wake the phone
  with the side button, enter the passcode (first try: helper touches on the lock screen, same
  `unlock` skill as the SE3; second try: the BLE pointer on the keypad), check it is unlocked,
  close the helper, and only then open an app. To measure: that it works on the lock screen of
  a Face ID phone, and what the helper leaves visible afterwards. The older note was:
  Stays by hand. Reading lock state and pressing the side button
  over the USB helper is possible but could add a detectable signal; it is out of scope here.
- **XR lossless source.** WDA `/screenshot` or DVT. Step 0 measures both; `eyes` picks one.
  Decided in step 3: WDA `/screenshot` (see "Step 3 notes").

## Step 2 notes

Built (2026-12-01), in `src/devices/eyes/`:

- `WdaEyes`: the old `ScreenCapture` 'auto' logic. `frame()` is an MJPEG frame when it has the
  lossless size, else lossless (10 s back-off, one warning). `lossless()` is DVT when
  pymobiledevice3 is installed (live runs only), else WDA `/screenshot`. New: when a DVT grab
  fails, that call falls back to WDA `/screenshot`.
- `DvtEyes`: DVT PNG for both calls, with the `service` option ('dvt' or 'coredevice').
- `HelperEyes`: the SE3's PNG from the HID helper link, until step 3 merges the helpers.
- `withLastFrame(eyes, udid, store)`: the only place that records the last frame.
- `Eyes` has `close()`. The three controls expose `control.eyes`; `captureScreen` and
  `getLosslessScreenshot` call it. `PhoneControl` has `eyes` too.
- `devices.json` has `eyes: "wda" | "dvt"` (`eyesOf` in `registry.ts`). `captureSource` is still
  read. `CAPTURE_SOURCE` and `DVT_SCREENSHOTS` are gone.
- `ScreenCapture` and `DvtFrameSource` are gone. `screen-capture.ts` only keeps
  `imageExtension` and `imageMimeType`.

Left for later steps:

- The flows still pass `captureSource: device.captureSource` and read `wda.captureSource`
  (`src/agent/session.ts`, `src/tiktok/post.ts`). So that an `eyes` value in devices.json works
  there, `loadRegisteredDevices` copies it into `captureSource` in memory. Step 6 or 7 removes
  both.
- The BLE pointer eyes also record the last frame, as before. Step 4 can decide to stop that.

Small differences from before:

- On a WDA phone without DVT, `getLosslessScreenshot` now records the last frame and sets the
  size a stream frame must match (before, only `captureScreen` did).
- A failed DVT lossless grab on a WDA phone no longer throws; it uses WDA `/screenshot`.

The hardware check must still confirm (with `npm run eyes:check`, numbers against
`docs/hands-eyes-brain-baseline.md`):

- XR (WDA): `frame()` is a full-size JPEG at the baseline speed; `lossless()` is a PNG over DVT;
  with the DVT helper stopped, `lossless()` still returns a WDA `/screenshot` and warns once.
- SE3 (CoreDevice): `frame()` and `lossless()` are the helper PNG at the baseline speed.
- 11 Pro Max (BLE): clean frames (DVT) and pointer frames (CoreDevice, pointer drawn) both
  arrive, and a tap still finds the pointer.
- On each phone: the dashboard shows the last frame after a capture.

## Step 4 notes

Built (2026-12-01):

- `src/devices/hands/wda-hands.ts` `WdaHands`: gestures on `/wda/absolute-actions`,
  `performTapSequence` on the tap-sequence route, buttons, lock state, apps on WDA session routes.
- `src/devices/hands/coredevice-hands.ts` `CoreDeviceHands`: pointer actions to helper touch
  timelines (`pointerActionsToFrames`, 120 Hz with jitter, moved here), buttons and lock state
  through the helper, apps through `DevicectlApps`. It also reads the screen size (`screenInfo()`).
- `src/devices/ble/ble-hands.ts` `BleHands`: the old `BleRemoteControl` pointer code, unchanged
  (strokes, verify/press policy, corrections, drags, link, idle close, stats, private pointer
  eyes). It stays in `ble/` next to the planner and tracker. `limits` are `BLE_MIN_SWIPE_TRAVEL_PT`
  and `BLE_MAX_SWIPE_START_Y_PT`; `can` is all false; `occlusion()` is the old `pointerOcclusion()`.
- `src/devices/wda/wda-client.ts` `WdaClient`: the raw WDA HTTP client (request, sessions,
  settings, `/screenshot`, MJPEG). `WdaHands` and `WdaRemoteControl` share one.
- `src/devices/apps/devicectl.ts`: the only devicectl code (moved from `src/devices/devicectl.ts`).
  `src/devices/apps/devicectl-app-session.ts`: `DevicectlAppSession`, the one app session of both
  non-WDA phones (alive while the app's process runs).
- `WdaRemoteControl`, `CoreDeviceRemoteControl` and `BleRemoteControl` are thin: each holds
  `eyes` and `hands` and delegates. `PhoneControl` has `hands`. `typeText`, `unlock`, `lock` and
  `performAction` are still on the controls, built on `hands` and `eyes`.
- `Hands` gained `activateApp(bundleId)`: the plugin executor needs it, and on WDA `openApp`
  cannot stand in for it (it would replace the running session).

What the single devicectl module does now, for both phones:

- Runs every command with `--json-output <file> -q` and reads the file, so errors carry
  devicectl's own message. Timeout 60 s per command.
- "Failed to allocate RSD device": restarts CoreDeviceService and tries once more.
- `terminateApp`: SIGTERM to the app's main process (not its extensions), "no such process" is
  fine, then waits up to 3 s until it is gone. With the real devicectl, an error, a hang past
  25 s or a process that stays is answered by the DVT kill.
- `appState`: unknown (not installed), notRunning, runningForeground when this object opened the
  app last and nothing moved it since, else runningBackground.
- The apps listing uses `--include-default-apps` (Settings, Safari).

Differences from before:

- SE3 (CoreDevice): gains the RSD recovery and the DVT kill fallback (wanted). The apps listing
  and the process listing run one after the other, not at the same time. Devicectl's timeout is
  60 s, was 30 s. A bundle id with other characters than letters, digits, dot and dash is refused.
- 11 Pro Max (BLE): `terminateApp` no longer signals the app's extension processes, and it lists
  apps and processes again (every 250 ms, up to 3 s) until the app is gone. The apps listing has
  `--include-default-apps`. `appState` of an app that is not installed is `unknown`, was
  `notRunning`. An app session's `isAlive()` asks devicectl (two commands), was "not closed yet".
  Launch commands now also get `--json-output <file> -q`.
- XR (WDA): no difference in the requests sent.
- No gesture, button or typing path changed on any phone.

Not unit-testable, so unsure until the hardware check: that devicectl's JSON error still says
"Failed to allocate RSD device" when it runs with `-q` (the runner looks in stderr and in the
whole document).

The hardware check must confirm:

- XR (WDA): tap, swipe, typing (tap sequence), Home, wake, lock, unlock, volume, and an app
  session open / activate / close work as before.
- SE3 (CoreDevice): tap, swipe, typing, Home, lock, unlock; an app opens, `appState` says
  foreground, then background after Home; `terminateApp` closes it and returns true; closing an
  app session that launched the app closes the app. If it can be provoked: the RSD recovery and
  the DVT kill (kill CoreDeviceService during a close).
- 11 Pro Max (BLE): a tap finds the pointer and presses, a swipe pages, typing works; an app
  session opens and its close terminates the app (process gone, no DVT kill needed);
  `isAlive()` is true while the app runs.

For steps 5 to 8:

- Step 5 (skills): typing needs more than `Hands.perform` on BLE: the key tolerance and
  correction (`BleHands.performKey`), one lock on the hands for the whole text
  (`BleHands.exclusive`), and `occlusion()`. These are the "optional hint from the hands" to
  design. `performTapSequence` exists on WDA (may answer false) and CoreDevice (always true).
- Step 5 (unlock): on WDA `hands.button('home')` is a plain Home press (`/wda/pressButton`), the
  one unlock and wake use. The `home` action uses `WdaHands.goHome()` (`/wda/homescreen`). On
  CoreDevice `hands.button('home')` also marks the front app as moved away; unlock and wake use
  `CoreDeviceHands.pressButton('home')`, which does not. A skill that calls `button('home')` on
  the lock screen changes what `appState` answers afterwards.
- Locking is not one button press: WDA presses the side button in one session, checks, and
  presses again; CoreDevice does the same loop over `button('lock')`. It is still `control.lock`.
- A tap or swipe from `performAction` on BLE uses `BleHands.performWith(actions, tolerance)`
  (swipe start tolerance). `Hands.perform` uses the tap tolerance, and a stroke that moves gets
  the swipe tolerance anyway, so step 7 can use `perform` for both.
- Gesture plans for a BLE phone should use `BleHands.random` to stay reproducible in tests.
- The screen size: `CoreDeviceHands.screenInfo()` reads it from the helper; `BleHands` gets it
  from the control (`readScreen`, a DVT frame); WDA reads `/wda/screen` through `WdaClient`.
  Step 6 reads it once in `openPhone` and passes it in.
- Step 6: `DevicectlApps` takes options (`run`, `fallbackKill`, `terminateTimeoutMs`, `sleep`).
  A custom `run` (tests) turns the DVT kill off.
- Step 7: `Hands.limits` replaces the `instanceof BleRemoteControl` checks in
  `src/agent/session.ts`; `Hands.can.unlock` replaces the one in `src/agent/mcp.ts`.
- Step 8: `ble-remote.ts`, `coredevice-remote.ts` and `wda-remote.ts` re-export the moved names
  (`export * from './ble-hands.js'`, `pointerActionsToFrames`, `DevicectlAppSession`); remove
  them with the controls. `WdaAppSession.remote` is now the `WdaClient` (the agent session reads
  session settings through it). `wda-app-session.ts` was not moved to `apps/`.
- The BLE pointer eyes still record the last frame (left as it was).

## Step 5 notes

Built (2026-12-01), in `src/devices/skills/`:

- `typing.ts`: `typeText(eyes, hands, text, { screen, field, wpm, typoRate })`. The three controls'
  `typeText` are one call to it. `typing.ts` and `screen-keyboard.ts` did not move (step 8 can move them).
- `unlock.ts`: `unlock(eyes, hands, { passcode, screen, keypad, homeButton })` and `lock(hands)`. The three
  controls' `unlock` and `lock` call them. `unlockWithKeypad` is gone.
- `lock-screen.ts`: `readLockScreen(image, scale)` says what a lock screen image shows: `dark`, `keypad`
  (with the key centres), `usePasscode` (with the place of the line) or `other`.

New in `Hands` (`phone.ts`):

- `perform(actions, hint?)`. The hint `{ press: 'key' }` is for keyboard keys. Only BLE uses it (key
  tolerance and correction, no rest glide).
- `exclusive?(fn)`. Runs `fn` alone and gives it the hands to use meanwhile. Only BLE has it (typing holds
  the pointer for a whole text). `fn` must use the hands it is given.
- `goHome()`. WDA: `/wda/homescreen`. CoreDevice: the Home button. BLE: throws. `button('home')` is the
  button press only; on WDA it does nothing inside an app. Brain code that wants the Home Screen calls `goHome()`.
- `withLockScreenHands?(fn)`. Lends hands that can work the lock screen for the time of `fn`. Only BLE has it.
- `can.unlock`: true when the phone can be unlocked without a human. BLE: true (and `can.lockState` too) when
  the hands have a lock screen helper, which is the default. `can.buttons` stays false on BLE.

How the unlock works:

- It reads the screen before every action (`eyes.lossless()`, then OCR of the white text). It taps only a
  passcode key that was read at its place, or the "Use Passcode" line that was read. It never taps blind.
- The keypad is found by its keys: the digits and the letters under them ("ABC" to "WXYZ") must sit on one
  3 x 4 grid, at least 8 of the 10 keys. The key centres come from that grid, not from the profile. The
  profile's `passcodeKeypad` is only compared with it; a difference above 12 pt prints a warning.
- Home-button phones (screen shorter than 2:1): Home, Home, tap "Use Passcode", the keys. No swipe at all.
- Face ID phones: Home (wakes the screen), one swipe straight up from the bottom edge, the keys.
- When the keypad does not show after 10 looks (at most 5 Home presses, 3 swipes, 2 "Use Passcode" taps) it
  throws "Could not unlock ... Nothing else was tapped".
- The passcode is entered once per call. Still locked after it: an error, no second try.
- A keypad on a phone without a saved passcode: an error, nothing tapped.
- `lock`: one side-button press, checked through the lock state, pressed once more when it did not take.

The `iphonese3` keypad in `coordinates.ts` is now the measured one: columns 84, 188, 291 pt, rows 244, 332,
420, 508 pt. The 11 Pro Max keypad was measured too (columns 91.5, 206.5, 322 pt, rows 371, 471, 570.5,
670 pt) but is not in a profile: that phone has no `coordinateProfile`, and the skill does not need one.

### Step 5b: unlock of the BLE phone

- `BleHands` gets a lock screen helper: `src/devices/coredevice/lock-screen-helper.ts` starts the CoreDevice
  HID helper (the one `CoreDeviceHands` uses) and wraps it in a `CoreDeviceHands`. `withLockScreenHands` opens
  it, runs the work, closes it and waits until the helper process is gone (`CoreDeviceHidLink.stop()`).
- `BleRemoteControl.unlock`, `lock` and `isLocked` work through it. The passcode comes from `devices.json`.
- The digits are helper touches. They work on the lock screen of the 11 Pro Max (4 unlocks of 4). The
  fallback with the BLE pointer was not needed and is not built.
- `isLocked()` on BLE opens and closes the helper each time: 0.7 s.
- After the helper closes, the hands forget where the pointer is, so the next press looks for it in a frame first.
- `lockScreenHelper: null` builds BLE hands without a helper (tests): `can.unlock` is false and
  `control.unlock` only logs, as before.

### Measured on the phones (2026-12-01)

Each phone was locked with the side button and unlocked by the skill. No passcode entry failed on any phone.

| Phone | Flow (steps) | Unlocks | Time per unlock | Lock | Unlock when already unlocked |
| --- | --- | --- | --- | --- | --- |
| SE3 (CoreDevice, passcode) | Home, Home, "Use Passcode", 6 keys; 4 looks | 4 of 4 | 7.3 to 7.4 s | 0.5 to 0.7 s | 3 ms, nothing done |
| 11 Pro Max (BLE, passcode, through the helper) | Home, swipe up, 6 keys; 3 looks | 4 of 4 | 8.5 to 8.6 s | 1.4 s | 0.7 s (helper opened and closed), nothing done |
| XR (WDA, no passcode) | Home, swipe up; 2 looks | 13 of 13 | 3.8 to 4.5 s | 0.6 to 0.9 s (twice 7.4 s, see below) | 4 to 6 ms, nothing done |

The XR unlock took 2.6 s before this step. The difference is the two screen reads (a lossless image and OCR each).

What the helper leaves visible on the 11 Pro Max (DVT screenshots, Home screen, phone unlocked):

- Before the helper, while it was connected (2 frames) and 5 s and 15 s after it closed: the five frames are
  the same picture (0 pixels differ by more than 24 levels). No purple status bar, no banner, no extra pointer.
- After an unlock, the frame taken right after the helper closed and the one 5 s later show the red-ring
  pointer near the middle of the screen. The frame 15 s later does not. The lock screen frames show the same
  ring as soon as the screen wakes. It has the look of the BLE mouse's AssistiveTouch pointer. Whether
  the wake alone shows it, or the helper's touches do, was not separated.
- No banner "Device Hub: This device was viewed remotely" was seen on the 11 Pro Max after an unlock (the
  SE3 showed one in the step 4 check).
- Not measurable from screenshots: whether an app sees one more mouse (GCMouse) while the helper is
  connected. Farm Bench counts 1 mouse on this phone anyway (the BLE mouse). The helper is closed before
  any app is opened.
- After every run `pgrep` found no helper process left.

### Differences from before

- XR (WDA): the unlock reads the screen twice, so it takes about 1.3 s more. The `home` action is unchanged
  (`/wda/homescreen`). `WdaHands.button('lock')` now checks the lock state and presses a second time in the
  same WDA session (the old `control.lock` loop moved into it). With one session per press, 2 of 7 locks
  took 7.4 s; with the loop in one session, 6 of 6 took 0.84 to 0.88 s.
- SE3 (CoreDevice): the unlock works now (it did not before). `button('home')` on a locked phone no longer
  marks the front app as left; it asks the lock state first (one more helper command per Home press).
- 11 Pro Max (BLE): `unlock`, `lock` and `isLocked` work instead of logging or throwing. Every session start
  calls `unlock`, so the helper is now opened for 0.7 s at each start even when the phone is unlocked.
- Typing: same requests as before on the three phones. On WDA the keyboard reader is now also given
  `occlusion()` (always empty there).
- The skill imports the OCR from `src/tiktok/ocr.ts` (a `devices` file importing a `tiktok` one).

### For steps 6 to 8

- Step 6: `openPhone` should pass the passcode and the profile's keypad to whatever calls `unlock`, and read
  the screen once (`unlock` and `typeText` take `screen`). The BLE helper needs nothing from devices.json but the udid.
- Step 7: `src/agent/mcp.ts` still refuses `unlock_phone` on a BLE phone (`instanceof BleRemoteControl`).
  Replace it with `hands.can.unlock`. Flows can call `unlock(phone.eyes, phone.hands, ...)`,
  `lock(phone.hands)` and `typeText(phone.eyes, phone.hands, ...)` directly; the controls' methods are one line each.
- Step 7: brain code that goes to the Home Screen uses `hands.goHome()`, never `button('home')`.
- Step 8: move `typing.ts`, `screen-keyboard.ts` and the OCR (`src/tiktok/ocr.ts`) where the plan wants them;
  remove `passcodeKeypadLayout` from the controls if nothing else needs it.
- The lock screen reader knows English and French ("Use Passcode", "Utiliser le code", "Saisir le code").
  Only the English line was seen on a phone (SE3); the French ones are a guess until a French Home-button phone is tried.
- The `iphonexr` and `iphone8` keypads in `coordinates.ts` were not measured (the XR has no passcode). They
  are only used for the warning.
- A passcode keypad is also what the "Emergency" dialer and some apps show. The skill only looks while the
  phone says it is locked.

## Step 6 notes

Built (2026-12-01):

- `src/devices/open-phone.ts`: `openPhone(device, options?)` and `openPhoneByUdid(udid, options?)`. A
  devices.json entry in, a `Phone` out. It builds the eyes and the hands itself; it uses none of the three
  control classes. `openWdaPhone`, `openCoreDevicePhone` and `openBlePhone` are the three parts (they return a
  `Phone` whose hands type is known, for a tool like `ble:tap-check`).
- WDA: `wdaUrlsFor(device, env)` is the one function for the URLs. The order is the one `connectApp` has:
  env `WDA_URL`, else the entry's `wdaLocalPort`, else env `WDA_LOCAL_PORT`, else 8100 (the same for
  `MJPEG_URL`, `mjpegLocalPort`, `MJPEG_LOCAL_PORT`, 9100). Then `verifyWdaTarget` runs, before the first
  request. Then one `WdaClient` for `WdaHands` and `WdaEyes` (or `DvtEyes` with `eyes: "dvt"`).
- CoreDevice: one HID helper per phone and process (`RestartingHidLink`, `CoreDeviceHands`, `HelperEyes`),
  shared. Each `Phone` is a lease; `phone.close()` gives it back and the helper stops with the last one. There
  is no Proxy.
- BLE: `BleHands` from `bleSerialPort`, `bleCalibration` and `blePointer`; `DvtEyes` for the brain. The hands
  build their private pointer eyes and the lock screen helper of step 5 themselves, as before.
- The screen size is read once, in `openPhone`: WDA `/wda/screen`; CoreDevice the helper's display info (once
  per helper); BLE the pixel size of one DVT frame, given to the hands. `phone.screen` holds it and the skills get it.
- `phone.close()` releases everything, returns a promise, and a second call does nothing more.
- `phone.typeText(text, options)`, `phone.unlock()` and `phone.lock()` call the skills. The passcode is the
  entry's `passcode`, then env `IOS_PASSCODE` (`passcodeFor`).
- The MJPEG stream settings of a run (`mjpegScalingFactor` 100, quality from `AGENT_FRAME_QUALITY` or 80, 30
  frames per second) are in `src/devices/wda/stream-settings.ts` (`WdaStreamTuning`). `openPhone` gives one to
  the `WdaHands`. `hands.openApp` reads the old values and sets the new ones on the app session it opened, and
  the session's `close()` puts the old values back before it ends. These are the same requests in the same
  order as `connectApp` and `disconnectApp` send today (a test compares them). `phone.close()` puts them back
  too when an app session was never closed. Option `wda.stream`: `'app'` (default), `'now'` (set while the
  phone is open, for `eyes:check`) or `'off'`. Nothing is set with `eyes: "dvt"`.
- `src/devices/eyes-check.ts` and `src/devices/ble/tap-check.ts` use `openPhone` / `openBlePhone`.

Added to `Phone` (`phone.ts`): `device` (the devices.json entry), `backend` (`'wda' | 'coredevice' | 'ble'`,
for logs and traces), `eyesKind` (`'wda' | 'dvt' | 'helper'`, for the trace's frame-source label of step 7),
and the three skill calls `typeText`, `unlock`, `lock`. Not added: the coordinates. Brain code keeps
`resolveDeviceCoordinates(coordinateProfile(phone.device), phone.device.coordinates)`, because the profile
has an old fallback in the plugin data that `src/devices` does not know.

The `hands` field in devices.json:

- `hands` is `"wda"`, `"coredevice"` or `"ble"`. `controlBackend` is its old name and is still read.
- The rule: `hands` wins (`controlBackendOf`, also exported as `handsOf`). A devices.json where both are set
  and differ is refused at load and at save, with the phone's name.
- Loading copies `hands` into `controlBackend` in memory, so code that reads the old field itself still
  works (`wda/target-device.ts`, the dashboard's status). Saving does not write that copy.
- The API (`POST /api/devices`, `PATCH /api/devices/:udid`) accepts `hands` and `controlBackend`. `hands` wins
  when a request has both. The entry keeps one field, the one the request named. `null` or `"wda"` removes both.
- The user's `devices.json` was not edited.

Wrapped, not moved:

- Nothing in `openPhone` wraps a control class.
- `BleHands` still builds its own pointer eyes and lock screen helper (options of `openPhone` replace them in tests).
- The old factory and `RegistryRemoteControl` are unchanged. They do not share the CoreDevice helper with
  `openPhone`: a process that opened one phone both ways would start two helpers. No process does that now
  (`eyes:check` and `ble:tap-check` are their own processes). Step 7 must not leave a process half moved.

Small differences from before:

- `eyes:check` on a WDA phone reads and sets the stream settings in one WDA session (before: two short
  sessions, one to read and one to set). `AGENT_FRAME_QUALITY` outside 30..100 is now an error there.
- `ble:tap-check` builds the hands through `openBlePhone`. The serial port, calibration, pointer look, policy
  and random seed are the same.
- `phone.unlock()` gives the skill the profile's keypad only when the entry names a `coordinateProfile`. The
  keypad is only compared with the keys seen on screen (a warning), so no tap changes.
- Messages that named `"controlBackend"` now name `"hands"`.

### For step 7: call sites to move to `openPhone`

- `src/agent/session.ts` `connectApp`: `new WdaRemoteControl(...)`, its own URL lines, `verifyWdaTarget`,
  `phoneControlForDevice` for the other phones, `openAppSession`. Then delete `currentMjpegSettings`,
  `restoreMjpegSettings`, `MJPEG_SETTING_KEYS`, `FRAME_QUALITY`, `FRAME_RATE`, `AppContext.restoreCapture`
  and the `restoreCapture` call in `disconnectApp`: `hands.openApp` and the app session do this now.
- `src/agent/session.ts` `withControlBackend`: it sets only `controlBackend`. On an entry that has `hands`,
  `hands` wins and the bench's forced backend is ignored. Make it set `hands`.
- `src/agent/session.ts`: the unlock at connect. `phone.unlock()` throws when `hands.can.unlock` is false
  (the old BLE control only logged). Ask `hands.can.unlock` first.
- `src/tiktok/post.ts`: `new WdaRemoteControl(...)` (and its own `WDA_URL` line).
- `src/tiktok/doomscroll.ts`, `src/instagram/reels-doomscroll.ts`, `src/facebook/reels-doomscroll.ts`,
  `src/tiktok/detect-controls-check.ts`: `phoneControlForDevice` with their own `WDA_URL` lines.
- `src/scheduler/executor.ts` `deviceAutomation`: `phoneControlForDevice` and three URL lines (the `WDA_URL`
  it gives a script can come from `wdaUrlsFor`).
- `src/agent/mcp.ts` and `src/api/app.ts`: `new RegistryRemoteControl()`. A cache of open `Phone`s per udid
  replaces it. `RegistryRemoteControl` repeats the identity check at most once a minute for a cached WDA
  client; `openPhone` checks once, at open. Keep the repeat (close and reopen the phone, or call
  `verifyWdaTarget` again). Its URLs ignore `WDA_URL` (right for several phones): pass `wda.wdaUrl` or an
  `env` without `WDA_URL` there.
- `src/devices/registry-remote.ts`: `new WdaRemoteControl()` for a phone that is not registered, and
  `passcodeForDevice` (it also reads the old `IOS_PASSCODE_<UDID>` variable; `openPhone` does not).
- `src/bench/e2e.ts` and `src/bench/e2e-agent.ts`: they pass `controlBackend` to the session.
- Stay as they are (WDA-only tools): `src/devices/registration.ts`, `src/agent/frame-check.ts`,
  `wda-service`, `verify-wda.ts`.

### For step 8: what can be deleted

- `src/devices/phone-control-factory.ts` (keep `requireWdaBackend`, `backendOfDevice` and
  `UnsupportedControlBackendError` somewhere if still used), `src/devices/registry-remote.ts`,
  `src/devices/phone-control.ts`.
- `CoreDeviceRemoteControl` and `BleRemoteControl`; `WdaRemoteControl` shrinks to what the WDA-only tools use.
  The CoreDevice fake MJPEG stream goes with its control.
- `openAppSession` in `wda-app-session.ts`, once registration calls `hands.openApp`.
- `captureSource` (field, the copy at load, the control option) once the flows read `phone.eyesKind`.
- The copy of `hands` into `controlBackend` at load, once nothing reads the old field itself
  (`wda/target-device.ts`, `connection-manager.ts` status, the dashboard's `device.ts`). The API can then stop
  accepting `controlBackend`.
- `test/control-backend-wiring.test.ts` and `test/ble-phone-control.test.ts` test the old factory; their
  cases move to `test/open-phone.test.ts` or go.

## Step 7 notes

Built (2026-12-01). Every piece of brain code gets a `Phone` from `openPhone` and uses only its eyes, its
hands and the skills. Nothing in brain code imports a control class or the old factory any more.

What moved:

- `src/agent/session.ts`: `connectApp` opens the phone with `openPhone`, unlocks it when `hands.can.unlock`
  says so, and opens the app with `hands.openApp`. Its own URL lines, the identity check, the MJPEG settings
  code and `restoreCapture` are gone (`openPhone` and the WDA app session do this). `AppContext` has `phone`
  instead of `remoteControl`. `context.touch` stays: it is `phone.hands.perform`, and the bench wraps it.
  `appContext(phone, app, coordinates)` builds a context (the fake Farm Bench uses it too).
- Swipe limits come from `hands.limits`. No `instanceof` is left in brain code.
- `src/agent/comment-flow.ts` types with `phone.typeText`. `src/agent/explore.ts` and the frame comparison
  take their PNG from `phone.eyes.lossless()`.
- `src/tiktok/doomscroll.ts`, `src/instagram/reels-doomscroll.ts`, `src/facebook/reels-doomscroll.ts`,
  `src/tiktok/detect-controls-check.ts`, `src/tiktok/post.ts`: `openPhone`, then `unlockPhone(phone)` and
  `touchOf(phone)` (two small helpers in `src/tiktok/actions.ts`). `switchTikTokAccount` takes
  `{ udid, touch, scale, screenshot }` instead of a control (the registration wizard gives it the same from WDA).
- `src/tiktok/post.ts` stays WDA-only: `requireWdaBackend` refuses other phones, and the media import is still
  a request to WDA's `/wda/import-media`, at the URL from `wdaUrlsFor`. Taps, frames and typing go through the `Phone`.
- `src/scheduler/executor.ts`: `deviceAutomation` is built on a `Phone` (opened on first use, closed with the
  task). The wait for a phone asks `phoneNotReady(device)` (new in `open-phone.ts`: the WDA check for a WDA
  phone, nothing for the others). The `WDA_URL` and `MJPEG_URL` a task script gets come from `wdaUrlsFor`.
- `src/devices/phone-pool.ts` (new): `PhonePool`, one open `Phone` per udid for a process with several phones.
  It replaces `RegistryRemoteControl` in the MCP tools and the dashboard. Kept from it: the cache per udid, the
  WDA identity check at most once a minute (`REVERIFY_AFTER_MS`), URLs that ignore `WDA_URL` and `MJPEG_URL`,
  `forget(udid)`. A phone that is not registered is refused with the old message. A failed open is not cached.
- `src/agent/mcp.ts`: `type_text` and `unlock_phone` use the pool, through `src/agent/phone-tools.ts` (so they
  have unit tests). `unlock_phone` asks `hands.can.unlock`: it now works on the BLE phone (through the lock
  screen helper of step 5), and its text says so. It calls `phone.unlock()` once and reads the report, instead
  of asking the lock state before and after (on BLE each question opens the helper).
- `src/api/app.ts`: "Take new frame" and the screen-info routes use `phoneRemote(new PhonePool())`.
- `src/bench/e2e.ts`: the recorder wraps `phone.typeText`. `withControlBackend` sets `hands` (and the old
  field), so a forced bench backend also wins on an entry that has `hands`.
- `src/devices/skills/actions.ts` (new): `performAction(phone, action)`, one `RemoteAction` on any phone.
  `home` is `hands.goHome()`. No brain code presses `button('home')` to reach the Home screen (`wake` presses it
  on a locked phone only, which is what the button is for).
- `src/devices/skills/ocr.ts` (new): the OCR itself (`recognizeWords`, `parseTsv`, `OcrWord`). `src/tiktok/ocr.ts`
  keeps the dataset evidence and the handle matching and re-exports the rest. `src/devices` no longer imports
  from `src/tiktok` (the WDA registration wizard still imports `switchTikTokAccount`; listed in the test).
- `src/devices/require-wda.ts` (new): `requireWdaBackend` and `UnsupportedControlBackendError`, moved out of the
  old factory (which re-exports them).
- Brain files no longer import the package's own name (`@git-agni/phone-farm-core`, which re-exports the
  backend classes); they import the files.

The plugin facade:

- A task (`TaskExecutionContext.automation`, `DeviceAutomation` in `src/plugin.ts`) was already a small
  facade: `activateApp`, `terminateApp`, `pause`, `screenshot`, `tap`, `swipe`. It is unchanged for plugins and
  is now built on a `Phone`. Taps and swipes stay exact.
- Plugin routes get `PluginRouteContext.remote`. Its type was the WDA file's `RemoteControl`; it is now
  `PhoneRemote` (`phone-pool.ts`): `getScreenInfo`, `getScreenshot` (lossless), `captureScreen`,
  `performAction`, `isLocked`, `forget`, each by udid, the same on every phone. `getMjpegStream` is not in it:
  no plugin, route or doc used it, and it has no meaning on a phone without WDA. `src/example-plugin.ts` and
  `PLUGIN_DEVELOPMENT.md` needed no change; `docs/plugins.md` names the calls.
- `docs/plugins.md` still shows `WdaRemoteControl` and `openAppSession` for a subprocess. Both still exist.
  Step 8 must rewrite that part to `openPhone` before it deletes them.

The trace label:

- `session.json` `frames`: `source` is `mjpeg` (WDA eyes), `dvt` (DVT eyes: the BLE phone, a WDA phone with
  `"eyes": "dvt"`) or `coredevice` (the helper's PNG, as before). New fields `eyes` (`phone.eyesKind`) and
  `hands` (`phone.backend`). `quality` is only written for `mjpeg`. A BLE run said `mjpeg` before.
- A dataset row's `frame.source`: `mjpeg`, `screenshot` (a WDA phone's PNG fallback), and new `dvt` and
  `coredevice`. A PNG was always `screenshot` before. Old rows read as before; `docs/dataset.md` lists the values.
  The schema version is still 2 (values were added, nothing else changed).

The import-border test (`test/brain-imports.test.ts`):

- Brain code is `src/agent`, `src/tiktok`, `src/instagram`, `src/facebook`, `src/bench`, `src/scheduler`,
  `src/api`, `src/plugin.ts` and `src/*-plugin.ts`.
- It may import from `src/devices/` only: `phone.ts`, `open-phone.ts`, `phone-pool.ts`, `gestures.ts`,
  `skills/`, `humanize.ts`, `swipe-profiles.ts`, `swipe-profile-data.ts`, `coordinates.ts`, `registry.ts`,
  `secrets.ts` (the passcode for a task script's environment), `last-frame.ts`, `screen-capture.ts` (image
  extension and MIME type), `screen-keyboard.ts` (reading a keyboard off an image: bench prefill and
  capture-leak), `discovery.ts` (which phones are plugged in), `require-wda.ts`. Each has its reason in the test.
- It may not import the package's own name or `src/index.ts`.
- Exceptions, each listed with its imports: `src/agent/frame-check.ts` (`verify-wda.ts`, `wda-remote.ts`: a
  WDA-only tool); `src/api/app.ts` (`registration.ts`, `wda-service-client.ts`, `connection-manager.ts`,
  `coredevice/hid-link.ts`: the registration wizard and the connection status, which shows wda-service's state
  and the lowest iOS for CoreDevice control); `src/api/server.ts` (`registration.ts`). An exception that is no
  longer used fails the test. `src/tiktok/post.ts` needs none.
- Two more tests in the file: brain code has no `instanceof` on a hands, eyes or control class and names no
  control class; `src/devices` imports nothing from the apps, the agent or the bench (listed tools: the
  registration wizard, and four BLE check scripts that use the bench's `seededRandom`).

Tests: `test/fake-phone.ts` is the one fake `Phone` for brain tests (it records calls). `test/brain-phone.test.ts`
covers `connectApp`, the labels, the pool, the plugin remote, `performAction`, the two MCP tools and the plugin
automation on it. `test/fake-farm-bench.ts` uses it. 818 tests (802 before).

Small differences from before:

- The four scripts (`doomscroll`, the two Reels scripts, `post`) and `detect:check` now need the phone in
  devices.json (before, an unregistered phone ran on WDA with `WDA_URL`). On a WDA phone they now run the
  identity check, and they find the port in the entry when `WDA_URL` is not set. They open the phone with
  `wda.stream: 'off'`, so the stream settings stay untouched, as before. Only the agent session sets them.
- The plugin automation and the pool also open a WDA phone with `stream: 'off'`, and read `/wda/screen` once
  at open.
- A PNG saved by `phone_screenshot` and the PNG of `AGENT_FRAME_COMPARE` come from `eyes.lossless()`. On a WDA
  phone that is a DVT screenshot when pymobiledevice3 is installed, else WDA `/screenshot` (it was always
  `/screenshot`). Both are lossless.
- `PhonePool` reads the passcode from the entry, else `IOS_PASSCODE`. The old per-phone variable
  `IOS_PASSCODE_<UDID>` is no longer read by the MCP tools and the dashboard. It is still read for task
  scripts (`passcodeForDevice` in the executor) and `docs/getting-started.md` still names it, so it was not
  removed there.
- `performAction`'s `wake` asks the lock state first and presses Home only on a locked phone (the old WDA
  control pressed it without asking). Only the plugin remote can reach it.
- A phone whose hands cannot unlock is not an error at session start: one log line, as before.

Found in the hardware check, not changed: `bench:e2e` launches Farm Bench with devicectl before the session
starts, and iOS refuses to launch an app on a locked phone that has a passcode. So a bench run cannot start
from a locked SE3 or 11 Pro Max. The session's own connect does unlock them (checked with `connectApp` on
Settings). If the bench should start from a locked phone, it has to unlock before its launch.

### For step 8

- Nothing in brain code imports `phone-control.ts`, `phone-control-factory.ts`, `registry-remote.ts`,
  `wda-remote.ts` (but `agent:frame-check`), `coredevice-remote.ts` or `ble-remote.ts`. They can go, with the
  tests that are about them (`remote-cache.test.ts`, `control-backend-wiring.test.ts`,
  `ble-phone-control.test.ts`, parts of `coredevice-remote.test.ts`, `ble-remote.test.ts`, `phone-touch.test.ts`).
- `src/index.ts` still exports the old classes; `docs/plugins.md` still shows them for a subprocess. Rewrite
  that part, then remove the exports.
- `registration.ts` still builds a `WdaRemoteControl` and calls `switchTikTokAccount` with a small object made
  from it. It is a WDA-only tool; it can stay on `WdaClient` / `WdaHands`.
- `captureSource` is no longer read by brain code (`src/types.ts` still declares it). `AGENT_FRAME_QUALITY` is
  read twice: by `openPhone` (to set it) and by the session (for the label).
- `PhoneTouch` (`{ udid, perform }`) is still what the flows' tap and swipe helpers take. It could become
  `Pick<Hands, 'perform'>`.
- The four scripts could let the app session set the stream (`stream: 'app'`, the default) like the agent
  session does. That changes what their detectors read (JPEG frames instead of PNG), so it needs a run in the
  real apps first.

## Step 8 notes

Built (2026-12-01). The old control classes and their factory are gone. No request to a phone changed.
No hardware check (a refactor covered by tests).

### Deleted

- `src/devices/phone-control.ts` (`PhoneControl`), `src/devices/phone-control-factory.ts` (`phoneControlFor`,
  `phoneControlForDevice`, `bleControlForDevice`, `backendOfDevice`, `coreDeviceLeases`),
  `src/devices/registry-remote.ts` (`RegistryRemoteControl`, `RegistryWdaRemoteControl`).
- `src/devices/wda-remote.ts`: `WdaRemoteControl`, the old `RemoteControl` interface, `WdaEyesKind`, and its
  re-exports of `phone.ts` and `gestures.ts`.
- `src/devices/coredevice/coredevice-remote.ts`: `CoreDeviceRemoteControl` and the fake MJPEG stream it built
  from helper screenshots. `src/devices/ble/ble-remote.ts`: `BleRemoteControl`.
- `getMjpegStream` everywhere. The one reader of WDA's raw MJPEG stream is the registration wizard, through
  `WdaClient.mjpegStream()`.
- `openAppSession` in the WDA app session file. Callers use `hands.openApp`.
- `src/devices/screen-capture.ts`. `imageExtension` and `imageMimeType` are in `phone.ts` (9 importers updated).
- The `captureSource` option and getter (they were on `WdaRemoteControl`), and the two copies made when
  devices.json is loaded: `eyes` into `captureSource`, and `hands` into `controlBackend`. Code reads `eyesOf`
  and `controlBackendOf` (`wda/target-device.ts` did not; it does now).
- The `parseTsv` re-export in `src/tiktok/ocr.ts`.
- `IOS_PASSCODE_<UDID>`: no longer read anywhere (`passcodeEnvironmentKey` is gone from `secrets.ts`). The
  passcode is the entry's `passcode`, else `IOS_PASSCODE`, the same in `passcodeForDevice` (task scripts) and
  `passcodeFor` (`openPhone`). The user's `.env` has no such variable.

### What the WDA-only tools use now

There is no second control class. The tools use `WdaClient` (`src/devices/wda/wda-client.ts`) and, where they
need them, `WdaHands` and `WdaEyes` built on it.

- `src/devices/registration.ts`: `client.screenInfo()`, `hands.openApp`, `client.mjpegStream()` (its video
  check), `hands.perform` for the two taps, `eyes.frame()`. It does not use `openPhone`: the phone is not in
  devices.json yet. The passcode and keypad it gave the old control were never used there and are not passed.
- `src/agent/frame-check.ts`: `client.screenInfo()`, `client.screenshot()`, `client.streamFrame()`, and the
  settings through `client.withSession`. Its URLs come from `wdaUrlsFor` (the same order as its own lines had).
- `wda-service`, `verify-wda.ts`, `wda:prepare`: unchanged; they never used the control class.
- `wdaFrameSources(client)` in `eyes/wda-eyes.ts` is the one place that ties `WdaEyes` to a `WdaClient`
  (`openPhone` and the wizard use it).

### Moved

| From | To |
| --- | --- |
| `src/devices/wda-app-session.ts` | `src/devices/apps/wda-app-session.ts` |
| `src/devices/typing.ts` (the typing engine) | `src/devices/skills/typing-engine.ts` |
| `src/devices/screen-keyboard.ts` | `src/devices/skills/screen-keyboard.ts` |
| `src/devices/last-frame.ts` | `src/devices/eyes/last-frame.ts` |

The engine is `typing-engine.ts` because `skills/typing.ts` is already the skill (`typeText`).

Not moved, and why:

- `helper/` (one helper process): that is step 3.
- `ble/` into `hands/ble/`: `ble-hands.ts` sits next to the planner, the tracker, the serial link and six
  `ble:*` tools with npm scripts and docs that name the paths. A move would only change paths.
- `coredevice/` (`hid-link.ts`, `hid_helper.py`, `lock-screen-helper.ts`) and `dvt/`, `dvt-capture.ts`: step 3
  rewrites them.
- `wda-service*.ts`, `verify-wda.ts`, `registration.ts`, `connection-manager.ts` into `wda/`: `package.json`
  scripts, the brain-imports exceptions and docs name these paths, and nothing gets simpler.
- `keyboards/` and `keyboard-calibrate.ts` stay in `src/devices/` (an npm script and the docs name them).

### Kept, and why

- `controlBackend` and `captureSource` in devices.json: still read, as the old names of `hands` and `eyes`
  (`controlBackendOf`, `eyesOf`). The API still accepts `controlBackend`. The user's file uses it.
- `ControlBackend` (type) in `registry.ts`: the type of the `hands` field; the same values as `PhoneBackend`.
  The connection status and the dashboard still have a `controlBackend` field (their own API).
- `export type { OcrWord }` in `src/tiktok/ocr.ts`: it is the type of what that file's `recognizeWords`
  returns, and 16 files import it from there.
- `PhoneTouch` (`{ udid, perform }`): the flows' tap and swipe helpers still take it.
- `require-wda.ts` (`requireWdaBackend`, `UnsupportedControlBackendError`): `frame-check` and the TikTok post
  use it.
- `passcodeKeypad` in the coordinate profiles: the unlock skill compares it with the keys it sees.
- `HelperEyes`: until step 3.
- `AGENT_FRAME_QUALITY` is still read twice (`openPhone` to set it, the session for the trace label).

### Breaking changes of the package's exports (`src/index.ts`)

Removed, with what replaces each:

| Removed | Use instead |
| --- | --- |
| `WdaRemoteControl` | `openPhone(device)` / `openPhoneByUdid(udid)` → `Phone`. WDA-only code: `WdaClient`, `WdaHands` |
| `RemoteControl` (interface) | `PhoneRemote` (`phone-pool.ts`), or `Phone` |
| `PhoneControl` (interface) | `Phone`, `Eyes`, `Hands` |
| `phoneControlFor`, `phoneControlForDevice`, `PhoneControlOptions`, `WdaControlOptions` | `openPhone`, `openPhoneByUdid`, `OpenPhoneOptions` |
| `bleControlForDevice` | `openBlePhone` |
| `backendOfDevice` | `controlBackendOf` / `handsOf` (now exported) |
| `coreDeviceLeases` | `coreDevicePhoneLeases` |
| `openAppSession(remote, udid, bundleId, options)` | `phone.hands.openApp(bundleId, options)` |
| `WdaEyesKind` | `EyesKind` (now exported) |
| `getMjpegStream` on any object | none for brain code. WDA only: `WdaClient.mjpegStream()` |
| the `captureSource` constructor option and getter | the `eyes` field of the devices.json entry; `phone.eyesKind` |

Changed without a new name: `ControlBackend` is now exported from `registry.ts` (same values). The exports
of the old `wda-remote.ts` that were only passed on (`AppState`, `RemoteDeviceError`, `RemoteAction`,
`ScreenInfo`, `PhoneTouch`, `planTouchGesture`, `validateAction`, ...) are still exported, from `phone.ts`
and `gestures.ts`.

New in the exports: everything in `phone.ts` (`Phone`, `Eyes`, `Hands`, `PhoneBackend`, `PhoneEyesKind`,
`imageExtension`, ...), `gestures.ts`, the skills (`typeText`, `unlock`, `lock`, `performAction`), `WdaHands`,
`CoreDeviceHands`, `BleHands`, `BleRemoteError`, `WdaClient`, `wdaFrameSources`, `controlBackendOf`,
`handsOf`, `eyesOf`.

Other changes someone outside may see:

- `IOS_PASSCODE_<UDID>` is not read any more (see above).
- A loaded devices.json entry with `hands` no longer has `controlBackend` set in memory, and one with `eyes`
  no longer has `captureSource`. `GET /api/devices` returns the entry as the file has it.
- The plugin interfaces in `src/plugin.ts` did not change in this step.

### Small differences from before

- The registration wizard closes the eyes it built at the end of its check (this stops the DVT screenshot
  helper a lossless image may have started on the Mac). The old control was never closed there. The requests
  to WDA are the same, in the same order.
- `wda:prepare` and `wda:start` now read `hands` themselves, so an entry with `"hands": "ble"` is refused
  without going through the registry's copy.

### Tests

818 before, 805 after: 14 removed, 1 added. All other tests of the old classes were rewritten onto `Phone`,
hands, eyes or `test/fake-phone.ts` and still test the same behaviour.

| File | Before | After | What happened |
| --- | --- | --- | --- |
| `coredevice-remote.test.ts` → `coredevice-hands.test.ts` | 25 | 22 | On a `Phone` from `openCoreDevicePhone`. Removed 3: two tests of the fake MJPEG stream (behaviour deleted), "every method refuses another phone" (the udid argument is gone; a `Phone` is one phone). |
| `ble-remote.test.ts` → `ble-hands.test.ts` | 16 | 16 | On a `Phone` from `openBlePhone`. Removed 1: "RegistryRemoteControl: WDA phones go to..." (class deleted; the same routing is tested on `PhonePool` in `brain-phone.test.ts`). Added here: the app sessions test from `ble-phone-control.test.ts`. |
| `ble-phone-control.test.ts` | 4 | 0 | 1 moved (above). Removed 3: "unregistered phone keeps the WDA path" (behaviour deleted in step 7; the refusal is tested in `open-phone.test.ts` and `brain-phone.test.ts`), "no unlock attempt" (the control's log-only unlock is deleted; `open-phone.test.ts` tests that `phone.unlock()` and `lock()` say so, `brain-phone.test.ts` that the session asks `can.unlock`), "the default factory reads the BLE fields" (factory deleted; same test on `openPhone` in `open-phone.test.ts`). |
| `control-backend-wiring.test.ts` | 7 | 4 | Removed 3 tests of the old factory and registry: which control per backend, the shared CoreDevice lease, WDA-only verification. `open-phone.test.ts` and `brain-phone.test.ts` test the same on `openPhone` and `PhonePool`. One part is deleted behaviour: "a new passcode builds a new control" (the passcode is in the `Phone` now, the helper is shared). The 4 kept tests now also cover `hands` in `requireWdaBackend` and the WDA build commands. |
| `remote-cache.test.ts` → `phone-pool.test.ts` | 2 | 2 | The same two cases on `PhonePool` with a real devices.json. |
| `phone-touch.test.ts` | 5 | 4 | On `WdaHands`. Removed 1: "touch() only hands out the device the remote control is for" (udid argument gone). |
| `hands.test.ts` | 6 | 5 | BLE tests on `BleHands`. Removed 1: "WdaRemoteControl is a thin wrapper" (class deleted). |
| `wda-app-session.test.ts` | 19 | 17 | On `WdaClient` and `WdaHands`. Removed 2: "app commands only target the configured phone" (udid argument gone), "getScreenInfo caches" (the control's cache is deleted; `open-phone.test.ts` tests that the screen is read once). |
| `mjpeg-stream.test.ts` | 4 | 4 | On `WdaClient` (`mjpegStream`, `streamFrame`). |
| `eyes.test.ts` | 13 | 13 | `WdaEyes` on a `WdaClient`; the two `WdaRemoteControl` tests are on `openWdaPhone` (also the old `captureSource` name). |
| `eyes-check.test.ts`, `last-frame-routes.test.ts` | 7, 5 | 7, 5 | One test each moved to `HelperEyes` and to `phoneRemote(new PhonePool(...))`. |
| `brain-imports.test.ts` | 3 | 4 | Added: the old classes, files, `getMjpegStream` and the env knobs are gone from `src`; `captureSource` only in `registry.ts` and `types.ts`; `mjpegStream(` only in the WDA client and the wizard. |

`test/brain-imports.test.ts` is tighter: `screen-capture.ts` and `screen-keyboard.ts` left the allowed list
(the first is gone, the second is in `skills/`), `last-frame.ts` is `eyes/last-frame.ts`, the
`agent/frame-check.ts` exception names `wda/wda-client.ts` instead of `wda-remote.ts`, and that file is no
longer skipped by the "never tests which backend class" test.

### Left over on purpose (grep)

- `controlBackend`: the old field name (registry, API, tests of the alias), the connection status field, and
  the bench's `controlBackend` option.
- `captureSource`: `registry.ts` and `types.ts` (the alias), tests of the alias.
- `RemoteControl`, `PhoneControl`, `phoneControlFor`, `getMjpegStream`: only in the guard test, in this
  plan's notes, in "Breaking change" parts of `docs/plugins.md`, and in history docs (each has a note at the top).
- `BleRemoteError`, `RemoteAction`, `RemoteDeviceError`, `PhoneRemote`: current names, not the old classes.

### For step 3 and step 9

- Step 3 can delete `HelperEyes` and `dvt-capture.ts` once one helper serves touches and screenshots, and
  then move `coredevice/` to `helper/`. (Done: see "Step 3 notes".)
- `PhoneTouch` could become `Pick<Hands, 'perform'>`.
- The four scripts could let the app session set the stream (see "For step 8" above); that needs a run in the
  real apps first.

## Step 3 notes

Built (2026-12-01), after step 8. Checked on the three phones ("Step 3 check" in
`docs/hands-eyes-brain-baseline.md`).

### What was built

- `src/devices/helper/device_helper.py`: the one Python helper. Commands: `ping`, `info`, `touch`, `button`,
  `lockstate`, `screenshot` (`service: dvt | coredevice`), `kill` (DVT process control), `release` and `open`
  (close or open named services inside the live process). It never opens a media stream.
- `src/devices/helper/device-helper-link.ts`: the one Node link. `DeviceHelperLink` is one helper process;
  `RestartingHelperLink` starts it on first use and starts a new one after it exits or after a timeout.
- `src/devices/helper/shared-helper.ts`: `leaseDeviceHelper(udid)`. One helper per phone and Node process.
  Everything that needs it takes a lease; the process starts with the first command and stops when the last
  lease is given back (the release waits until the process is gone).
- `src/devices/eyes/helper-eyes.ts`: `HelperEyes`, the one eyes class on the helper (`service` option). It
  replaces the old `HelperEyes` and `DvtEyes`.
- `src/devices/helper/lock-screen-helper.ts`: the BLE phone's lock screen hands, now on the phone's shared helper.
- `dvtKillApp` (`src/devices/apps/devicectl.ts`) is the helper's `kill` command, through a lease.
- Deleted: `coredevice/hid_helper.py`, `coredevice/hid-link.ts`, `dvt/dvt_screenshot.py`, `dvt/dvt_kill.py`,
  `dvt-capture.ts`, `eyes/dvt-eyes.ts`. The folders `coredevice/` and `dvt/` are gone.
- Different Node processes (dashboard, worker child, MCP) still each start their own helper. Not changed.

### The protocol

- Requests: one JSON object per line on stdin, each with an `id`. End of stdin stops the helper.
- Replies: one JSON line per request. A screenshot reply says `"bytes": N`, and the N raw PNG bytes follow
  its newline. No base64.
- A screenshot reply also says `deviceMs`: the time of the call to the phone inside the helper. The link keeps
  it with its own total in `lastScreenshot`.
- Node side: one command is sent at a time (a queue in the link). The timeout of a command starts when it is
  sent: 10 s, a touch adds the length of its timeline, a kill has 20 s. A command that times out fails and the
  helper is given up on; the next command starts a new one. A failed command is not sent again by the link.
- `HelperEyes` asks for a failed screenshot once more.
- Errors kept: "the Developer Disk Image is probably not mounted" for a CoreDevice screenshot without the
  capture service, and "CoreDevice control needs iOS 27+" for touches and buttons (in the link before anything
  is sent, and in `CoreDeviceHands.screenInfo()`, so `openPhone` refuses such a phone at open). Screenshots
  work on any iOS.

### What each phone's helper opens

The helper opens nothing on the phone at start but the tunnel. A service opens the first time a command needs it.

| Channel | Service on the phone | Opened by |
| --- | --- | --- |
| `dvt` | Instruments DVT (screenshot, process control) | `screenshot` with `dvt`, `kill` |
| `capture` | `com.apple.coredevice.screencaptureservice` | `screenshot` with `coredevice` |
| `touch` | `com.apple.coredevice.hid.universalhidservice` | `touch` |
| `buttons` | `com.apple.coredevice.hid.indigo` | `button` |
| `lockstate` | RemoteXPC notification proxy | `lockstate` |
| (none) | CoreDevice device info, one short request | `info`, `touch` |

| Phone | Helper processes | What is open |
| --- | --- | --- |
| XR (WDA) | none | Nothing: `lossless()` is WDA `/screenshot` now. With `eyes: "dvt"` or the `wda.dvt` option: one process, `dvt` only. |
| SE3 (CoreDevice) | one, while a `Phone` is open | `dvt` and one device info request at open. `touch` from the first touch, `buttons` from the first button press, `lockstate` from the first lock question. Seen in a session: `touch, buttons, lockstate, dvt`. |
| 11 Pro Max (BLE) | one, while a `Phone` is open | `dvt` (the brain's frames) and `capture` (the hands' pointer frames, from the first pointer look). `touch`, `buttons` and `lockstate` only inside an unlock, a lock or a lock question, and closed again before it returns. Seen in a session after the unlock: `dvt` only. |

Before this step the 11 Pro Max had two screenshot processes for a whole session (one `dvt`, one
`coredevice`), and a third short one for each lock question, with its own tunnel, HID touch service and DVT
channel. The eyes of the XR and of the 11 Pro Max never send `touch`, so they never open the HID touch service
(a test checks it on the fake helper; on the 11 Pro Max `info` listed `dvt` only).

### The lock screen helper shares the eyes' process

Services can be closed inside the live process, so the lock screen helper is not a process of its own any more.
`withLockScreenHands` takes a lease, works, sends `release` for `touch`, `buttons` and `lockstate`, and gives the
lease back. Measured on the 11 Pro Max (Home screen, unlocked):

- Network sockets of the helper process (`lsof`): 2 with `dvt` only, 4 with `touch` and `lockstate` open, 5
  with `buttons` too, 2 again after `release`. `info` then lists `dvt` only.
- DVT frames before, with `touch` and `lockstate` open (2 frames, 2 s apart), right after the release, 5 s and
  15 s after: the same picture. 0 pixels differ by more than 24 levels in the first three; the last two differ
  in 854 pixels, the clock (14:16 became 14:17). This is the step 5 result.
- New fact: opening the `buttons` service alone (no press) shows the red-ring pointer. It is in the frame 3 s
  after the service opens and gone 15 s after. Opening `touch`, `lockstate`, `dvt` or asking `info` shows nothing
  (0 pixels each). This explains the pointer step 5 saw after an unlock. `buttons` only opens for a real button
  press (the wake of an unlock, a lock), as before.
- `hands.isLocked()` on the BLE phone inside a session: 17 to 18 ms (0.7 s before, a process per question). It
  opens `lockstate` only.
- Lock: 0.85 s (1.4 to 1.7 s before). The session's connect from a locked phone: 8.7 s (9.7 s in step 7).

### Where the time of a screenshot goes

Measured on the Home screen, medians of 20 to 30 grabs. "First bytes" is the time from the request until the
first kilobyte of the PNG reaches the Mac: the phone renders and encodes. "Rest" is the time until the last
byte: the PNG crosses the cable.

| Phone, source | PNG | First bytes | Rest | Device call | Old helper, on top | New helper, on top |
| --- | --- | --- | --- | --- | --- | --- |
| SE3, DVT | 2.2 MB, 16-bit RGB | 150 ms | 82 ms | 230 ms | 43 ms (7 ms base64 and 18 ms JSON in Python, the rest in the pipe and Node) | 4 ms |
| 11 Pro Max, DVT | 7.2 MB, 16-bit RGB | 637 ms | 350 ms | 970 to 988 ms | already raw bytes; total 1007 ms | 9 ms |
| 11 Pro Max, CoreDevice capture (pointer frames) | 8.5 MB, 16-bit RGBA | 799 ms | 527 ms | 1327 ms | already raw bytes | 3 ms |
| XR, DVT | 2.8 MB, 16-bit RGB | not split | not split | 369 ms | already raw bytes; total 380 to 390 ms | 5 to 8 ms |

`eyes:check`, 50 grabs, Home screen, the old code (`86f83bf`, in a worktree) and the new code one after the other:

| Phone | `frame()` before | `frame()` after | `lossless()` before | `lossless()` after |
| --- | --- | --- | --- | --- |
| SE3 | 275 ms | 234 ms | 273 ms | 234 ms |
| 11 Pro Max | 1007 ms | 955 ms | 1007 ms | 974 ms |
| XR | 45 ms (JPEG) | 45 ms (JPEG) | 380 ms (DVT) | 244 ms (WDA `/screenshot`) |

What this says:

- Raw bytes instead of base64 is a real gain on the SE3 only (40 ms of 275), because only the SE3's helper
  used base64. The other two paths were raw already.
- On the 11 Pro Max about 640 ms of each frame pass on the phone before the first byte, and 350 ms are the
  7 MB crossing the cable (about 20 MB/s). Neither can be removed on the Mac. The 30 to 50 ms it gained may be
  the spread between runs (the new link joins the pieces of a frame once; the old one copied the buffer at
  every piece).
- **Nothing faster was found without a new signal on the phone.** DVT `takeScreenshot` takes no argument.
  CoreDevice capture only accepts `png`: `jpeg`, `jpg`, `heic`, `public.jpeg`, `tiff`, `bmp` and `raw` are
  refused ("Cannot initialize ScreenshotImageFormat"), tried on the SE3. A smaller or JPEG image from the phone
  would need the media stream, which sets `UIScreen.isCaptured`. Nothing is scaled or re-encoded on the Mac:
  that would add time, not remove it.
- CoreDevice capture is slower than DVT on the 11 Pro Max (1327 against 980 ms) and the same on the SE3
  (234 against 232 ms).

### XR lossless source: WDA `/screenshot`

`WdaEyes.lossless()` is WDA `/screenshot` by default now. Before, it was DVT when pymobiledevice3 was installed.

- Speed, same Home screen, 30 grabs each, two runs each: `/screenshot` 236 and 247 ms, DVT 376 and 373 ms.
  The first grab of a process: 262 ms against 963 ms.
- What each means on the phone: `/screenshot` is one more request to the WDA that already takes every touch
  and serves the MJPEG frames. DVT is a second connection (developer services) held open for the whole
  session, and a helper process on the Mac. With `/screenshot` an XR session starts no helper at all.
- Both are reliable: `/screenshot` was the fallback of every run so far, and the XR bench passed with it
  (typing reads the keyboard from `lossless()`: 22 taps, exact).
- The two PNGs are not the same pixels. `/screenshot` is 8-bit sRGB (1143 KB). DVT is 16-bit with a colour
  profile (2754 KB). Decoded to 8 bits, 78% of the colour values differ and 14% differ by more than 8 levels.
  So a reference image made from one source should not be compared with the other.
- This undoes point 1.2 of `docs/control-hardening-and-ble-plan.md` (lossless screenshots over DVT on a WDA
  phone), which wanted fewer WDA requests. To get DVT back for a phone: `"eyes": "dvt"` in its entry (every
  image over DVT), or the `wda.dvt: true` option of `openPhone` (lossless only). The `live` option of `WdaEyes`
  is gone.

### Small differences from before

- SE3: the HID touch service opens at the first touch, not when the helper starts. In the bench the first
  gesture took 42 ms beyond the touch, the others 0 to 5 ms.
- A phone below iOS 27 with `hands: "coredevice"` is refused when it is opened (it was refused when the helper
  started). Eyes on the helper work on any iOS.
- `phone.close()` waits until the helper process is gone. `eyes:check` no longer leaves a `.tmp` last-frame
  file behind on the 11 Pro Max.
- The eyes of a CoreDevice phone ask once more after a failed screenshot (they did not before).
- On the 11 Pro Max the brain's frames and the pointer frames come from one process, one after the other
  (two processes before). Capture p90 in the bench: 1167 ms (1176 to 1211 ms before).
- The DVT kill inside a session reuses the helper: 533 ms on the SE3 (1099 ms as a process of its own).
- `ble:cursor-check` prints the time of its first frame in place of "capture setup".
- Package exports removed: `DvtScreenCapture`, `DvtCaptureHandle`, `DvtCaptureOptions`, `DvtService`,
  `DvtTransport`, `DvtEyes`, `DvtEyesOptions`, `defaultPymobiledevice3Python`, `explainCaptureError`.
  `HelperEyes` takes `{ udid, service?, link? }` now.

### Seen, not changed

- The SE3's screenshots show a purple status bar (known from `docs/ios27-coredevice-control-plan.md`). It is
  there with only a screenshot service open (`dvt` or `capture`, no HID touch service), also in a new helper
  20 s after the last one closed. So it does not come from the touch service. What sets it was not found.

### Tests

805 before, 813 after.

| File | Before | After | What happened |
| --- | --- | --- | --- |
| `coredevice-hid-link.test.ts` → `device-helper-link.test.ts` | 15 | 23 | 12 kept (new names in the messages). 3 rewritten: "decodes the base64 screenshot" is now raw bytes after the reply line; "matches replies by id, even out of order" is now "commands are sent one at a time" (the link no longer sends two commands at once); "refuses phones below iOS 27" is now "touches and buttons are refused, screenshots are not". 8 added: a screenshot in pieces; services open only when needed, `release` and `open`; `kill`; the Developer Disk Image message; leases share one helper; the lock screen helper closes its three services and leaves the eyes; the DVT kill reuses the helper; one Python helper, one link, no media stream. |
| `eyes.test.ts` | 13 | 13 | "WdaEyes picks DVT only when asked or in a live run" is now "lossless from WDA /screenshot unless DVT is asked for" (the live rule is deleted). The two `DvtEyes` tests are `HelperEyes` tests (lease at the first grab, given back by close; one more try after a failed grab). The start of a new helper after a failure is tested on `RestartingHelperLink`. |
| `eyes-check.test.ts`, `open-phone.test.ts`, `coredevice-hands.test.ts`, `ble-cursor-tracker.test.ts`, `brain-imports.test.ts` | | same counts | New import paths; the fake links have `kill`, `release` and `stop`. |

The fake helper is `test/fixtures/helper/fake-device-helper.mjs`. It speaks the new protocol (raw bytes, also
in pieces) and counts a request that arrives while another one is still being answered.

### For step 9

- Frame times to use: XR 45 ms (JPEG) and 244 ms (PNG), SE3 234 ms, 11 Pro Max 955 to 975 ms.
- The `open` command of the helper is only for measuring what an open service shows on the phone
  (`RestartingHelperLink.open`). No flow uses it.

## Step 9 notes

Done 2026-12-01 at `8fd4fac`. No product code changed. The report is
[backend-comparison.md](backend-comparison.md); it gives numbers and no recommendation.

- `npm run check`: 813 tests, all pass, before the runs.
- `eyes:check --count 50` on the Home screen of each phone, then `bench:e2e --app tiktok --videos 6`:
  3 runs on the XR (all PASS), 3 on the SE3 (FAIL on contact radius and radius tolerance only), 4 on the
  11 Pro Max (FAIL; a fourth run because the third was disturbed at its start). Run folders are in the report.
- Typing outside the bench: "wallpaper and sounds" in Settings search, 3 times, exact, on the SE3. The
  11 Pro Max refused (no keyboard reference there). The XR could not be reached (see below).
- Unlock, once each: SE3 7.4 s, 11 Pro Max 7.8 s.
- Per-run numbers that the scorecard does not hold (swipe duration against the plan, release speed, request
  times, own pairing of requests and gestures on BLE) were computed from `timings.json`, `results/` and
  `agent/decisions.jsonl` of each run with a script that is not in the repo. The definitions are in the report.
- At 21:04:45 local time the Mac's `usbmuxd` dropped every phone. From then on `wda-service` reports the XR
  as disconnected. The SE3 and the 11 Pro Max do not use `usbmuxd` and kept working.
- State left: the three phones unlocked on the Home screen, Farm Bench and Settings closed, no helper process
  on the Mac. The XR's WDA is down.
