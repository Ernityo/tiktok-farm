# Hands / eyes / brain plan

Written 2026-12-01. Status: steps 0 to 2 done in code (step 2 still needs its hardware check).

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
