# Hands / eyes / brain plan

Written 2026-12-01. Status: steps 0, 1, 2 and 4 done in code (step 4 still needs its hardware check; step 3 is skipped for now and done later).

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
  eyes/               wda-eyes.ts, dvt-eyes.ts, last-frame.ts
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
4. **Hands.** Three classes implementing `Hands`. Both non-WDA hands use the single
   `DevicectlApps` (so the SE3 gains the "Failed to allocate RSD device" recovery and the kill
   fallback) and one `AppSession` class. Add `can` and `limits`.
   **Done in code** (see "Step 4 notes"); the hardware check is still open.
5. **Skills.** `typeText` and `unlock` become functions over a `Phone`. The BLE pointer
   occlusion and key tolerance reach typing through an optional hint from the hands.
6. **One factory.** `openPhone(device)` builds eyes and hands, resolves the WDA URL and runs the
   WDA identity check. Add the `hands` / `eyes` fields. Remove every other `new ...RemoteControl`.
7. **Move the brain.** The agent session, the three doomscroll scripts, posting, comments, the
   MCP tools, the executor and the dashboard frame route take a `Phone`. Remove the
   `instanceof BleRemoteControl` checks, fix the trace's frame-source label (a BLE run is
   recorded as `mjpeg` today), add the import-border test.
8. **Delete and document.** Remove `PhoneControl`, the old `RemoteControl`, `getMjpegStream`
   outside the WDA wizard, the CoreDevice fake MJPEG stream, the env knobs and the re-exports.
   Rewrite the capture and control sections of `docs/architecture.md`.
9. **Comparison report.** Same `bench:e2e` scenario and the same latency measurement on the three
   phones, in one table: frame time, gesture timing against plan, typing speed, touch tells
   (contact size, cadence), setup effort, failures. This is the input for choosing a backend.

Steps 1, 4, 5, 6 and 8 are refactors covered by tests. Steps 2, 3 and 7 change what reaches a
phone and end with a hardware check.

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
