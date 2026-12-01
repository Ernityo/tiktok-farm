# iOS 27+ control without WDA (CoreDevice HID)

> Note (2026-12-01): this plan is done and on `main`. Names changed since: the devices.json field is now
> `hands` (`controlBackend` is its old name and still works), and `PhoneControl`, `CoreDeviceRemoteControl`,
> `phone-control-factory.ts` and `registry-remote.ts` are gone. The code is `CoreDeviceHands`
> (`src/devices/hands/coredevice-hands.ts`), `HelperEyes` and `openPhone` (`src/devices/open-phone.ts`); the
> dashboard has no MJPEG live view. The HID helper (`coredevice/hid_helper.py`, `hid-link.ts`) and
> `dvt/dvt_screenshot.py` are now one helper, `src/devices/helper/device_helper.py` with
> `device-helper-link.ts`; it opens the HID touch service at the first touch, not at its start. See "Hands,
> eyes, brain" in `docs/architecture.md`. The text below is kept as it was written.

Branch `coredevice-control`, worktree `../tiktok-farm-ios27`, based on `af2c31d`.
Phones: SE3 `00008110-0004189901FB801E` and 11 Pro Max `00008030-00096C380238802E` (both iOS 27).

Goal: a phone with `controlBackend: "coredevice"` in `devices.json` is driven entirely over the
USB cable — no WDA, no Xcode build, no re-signing — through the same flows, typing and dashboard.

## Step 0 findings (SE3, iOS 27.2.1, 2026-11-30)

Measured with ScreenGuard (`iphone-research/capture/blue-app`) and DVT screenshots.

| Setup | `isCaptured` / `sceneCaptureState` | GCMouse | pointer dot | taps land |
|---|---|---|---|---|
| nothing open | false / inactive | 0 | no | – |
| HID service only (`UniversalHIDServiceService`) | **false / inactive** | **1** | **yes** | **yes** (also cold, 5 min after any stream) |
| HID + video media stream (pymobiledevice3 `touch_session`) | **true / active** | 1 | yes | yes |

- pymobiledevice3's "a media stream must be open or touches are dropped" is **not true on iOS 27.2.1**.
  The stream is what sets `isCaptured`, so **we never open it**. (Not re-checked after a phone reboot:
  step 5 does that.)
- While the HID service is connected, iOS shows a virtual mouse (`GCMouse.mice` = 1) and a grey pointer
  dot. That is a remaining tell; step 5 measures it and tries ways to avoid it. **Fixed 2026-11-30**: the
  helper now removes dtuhidd's mouse surface (1281) on connect, so there is no GCMouse to count — see step 5 and its
  "touchscreenGesture surface" section. The grey dot itself was AssistiveTouch's pointer, so it only
  existed with AssistiveTouch on.
- CoreDevice `getlockstate` is "not implemented" on iOS 27.2.1. Use the notification proxy state
  `com.apple.springboard.lockstate` instead (pymobiledevice3 `cli/developer/accessibility/__init__.py`
  `_read_lock_state` shows how).
- Touch coordinates are 0–65535 across the screen in portrait.

## Steps (coordinator + 1 subagent per step)

1. **HID helper** — `src/devices/coredevice/hid_helper.py` + `src/devices/coredevice/hid-link.ts`.
   One process per phone under pymobiledevice3's Python (like `dvt/dvt_screenshot.py`), native tunnel.
   Keeps `UniversalHIDServiceService` open (no media stream), removes dtuhidd's mouse surface 1281 on
   connect (so no GCMouse), and keeps a DVT screenshot channel.
   JSON-line commands on stdin, JSON replies on stdout (screenshots as base64 or length-prefixed):
   `touch` (a timeline of `{x, y, t, down}` samples in 0–65535 space, played by the helper with its own
   clock, up to 5 contacts), `button` (home / lock / volume via `IndigoHIDService.send_button`),
   `screenshot`, `lockstate`, `ping`. Node side restarts the helper on exit, with a timeout per command.
   Unit tests with a fake helper process.
2. **Shared control interface** — pull a `PhoneControl` interface out of what flows use on
   `WdaRemoteControl` (`touch()`, `performAction`, `captureScreen`, `getLosslessScreenshot`, app
   launch/activate/terminate/state, `openUrl`, `typeText`, `unlock`, `isLocked`, `getScreenInfo`, …) and
   make the 16 files that import the class depend on the interface. No behaviour change; tests stay green.
   Add `controlBackend?: 'wda' | 'coredevice' | 'ble'` to `RegisteredDevice` (same field as the BLE plan).
3. **`CoreDeviceRemoteControl`** implementing `PhoneControl` on top of step 1:
   pointer actions / humanized swipes → helper timelines (points → 0–65535 with the screen size);
   typing through the existing on-screen keyboard code (`typing.ts`, `screen-keyboard.ts`);
   home/lock/wake/unlock (passcode keypad taps); app lifecycle and `openUrl` via `xcrun devicectl`;
   screenshots from the helper; refuses phones below iOS 27.
4. **Wiring** — `registry-remote.ts` picks the backend per device; `wda-service`, `verify-wda`, WDA
   startup and the dashboard skip WDA for `coredevice` phones; dashboard live view serves helper
   screenshots as MJPEG at a few fps (HEVC live view is a later phase).
5. **Hardware checks** (SE3 only without asking; ask before any TikTok/IG/FB use):
   taps in all quadrants, swipes, long press, typing in Notes/Settings search; contact radius with the
   Farm Bench contact-size check; ScreenGuard signals during a long session; does the GCMouse / pointer
   dot go away if the HID service is opened only around each gesture, and is that worse (flicker
   correlated with touches)?; taps after a phone reboot with no stream ever opened.

## Step 4 notes (wiring)

- Turn a phone into a CoreDevice phone with `"controlBackend": "coredevice"` on its devices.json entry
  (or `controlBackend` in `POST /api/devices` / `PATCH /api/devices/:udid`; `null` puts it back on WDA).
- `phone-control-factory.ts` is the one place that picks the backend. CoreDevice controls are shared per
  phone and process (one HID helper); each user holds a lease and the helper stops with the last lease.
  Separate processes (dashboard, worker child, MCP) each open their own helper; two helpers on the SE3 at
  once worked (screenshots and taps from both).
- wda-service never launches, forwards or probes WDA for a CoreDevice phone; it reports it `ready` while it
  is plugged in (`controlBackend: "coredevice"` in the status). The dashboard says "Phone connected
  (CoreDevice, no WDA)" and the device card shows "· CoreDevice".
- Still WDA-only: the guided registration wizard (prepare/verify WDA), `agent:frame-check`, TikTok posting
  (media import goes through WDA's `/wda/import-media`); the last two refuse CoreDevice phones.
- The SE3 keyboard reference (`keyboards/iphone750-en-qwerty-light`) has the letter layers only; typing digits
  or symbols needs its numbers/symbols layers calibrated. The CoreDevice pointer dot sits at a fixed place
  (375, 1000 px on the SE3; touches don't move it), so it is part of the reference.
- Seen on the SE3 while the HID helper is connected: a purple status bar with a screen icon and an
  AssistiveTouch-like floating button at the top left (both in every screenshot): step 5 should measure them.

## Out of scope for now

- HEVC live view from the media stream (it sets `isCaptured`).
- The virtual HID keyboard (iOS hides the on-screen keyboard when a hardware keyboard is attached).

## Step 5 findings (SE3, iOS 27.2.1, 2026-11-30)

Measured with Farm Bench replay (`results-*.json`; same UITouch fields as the contact size check plus
coalesced/predicted touches), ScreenGuard telemetry (its usbmux TCP 47800 link, no screenshots), and
screenshots from the CoreDevice screen capture service and DVT. Evidence (not committed) is in the step 5
scratchpad.

### What an app reads from CoreDevice HID touches (10 taps, 5 swipes, `CoreDeviceRemoteControl`)

| UITouch value | CoreDevice HID | WDA (XR) | Finger (XR) |
|---|---|---|---|
| `majorRadius` | **3335.00 pt**, every sample | 24.19 | 40.11 |
| `majorRadiusTolerance` | **0.00** | 0.00 | 6.69 |
| `type` | direct | direct | direct |
| `force` / `maximumPossibleForce` | none / 0 (the SE3 has no pressure sensor) | – | none |
| altitude / azimuth | 1.571 / 0 | | |
| coalesced touches per sample | 1–2 (126 total, 0 duplicates) | | |
| predicted touches | on 80 % of moves | | |
| sample cadence (coalesced) | median 8.47 ms (6.3–9.4), 2 % exact multiples | | |

Bench scorecard (strict `ble` thresholds, finger reference = the XR finger recording):
**fail** `radius-range` (3335 vs 34–46 pt), **fail** `tolerance` (0 %), **fail** `mice` (1, since fixed —
the mouse surface is removed on connect now), fail `swipe-speed`/`swipe-curvature` (swipe planner, not the
transport); pass cadence-exact, coalesced-duplicates, predicted-share, touch-type, tap-down, action-gaps,
accessibility-reads, screen-captured.

The 58-byte mainTouchscreen report carries no size or pressure field that pymobiledevice3 knows about;
iOS fills `majorRadius` with 3335 pt (larger than the screen), which is a stronger tell than WDA's 24.19.
Not investigated further in this step.

### Timing

The helper's send offsets were within 0.21 ms of plan (max `lateMs`). On the phone, the samples arrive
at the jittered ~8.3 ms grid the timeline asks for (median 8.47 ms); the tap length recorded by the app
matched the plan to < 1 ms (e.g. planned 70/77/84/91/98 ms → recorded 70.8/77.6/84.3/91.2/98.2 ms).
The Mac and phone clocks differ by 0.1–0.5 s between runs, so absolute delivery latency could not be measured.

### ScreenGuard over a session (AssistiveTouch off)

| Phase | `screen_isCaptured` / `scene_captureState` | `hid_devices` mice | `uplink_egress` | `loopback_traffic` / `uplink_strong_candidate` | verdict |
|---|---|---|---|---|---|
| idle, nothing connected | false / inactive | 0* | normal | normal / no | CLEAR* |
| HID service connected, idle 60 s | false / inactive | **+1** (0 after the 1281 removal) | normal | normal / no | **SUSPICIOUS** |
| burst: 8 taps + 5 swipes | false / inactive | +1 (0 after the 1281 removal) | normal | normal / no | SUSPICIOUS |
| HID closed | false / inactive | back to 0* | normal | normal / no | CLEAR* |
| DVT screenshots (1 every ~2 s) | false / inactive | 0 | **tunnel ~180–190 KB/s per shot (dev tunnel utun)** | normal / no | **SUSPICIOUS** |
| CoreDevice screen-capture shots | false / inactive | 0 | **tunnel ~180–195 KB/s per shot** | normal / no | SUSPICIOUS |
| 1 s after the last shot | false / inactive | 0 | normal | normal / no | CLEAR |

- The HID service alone never sets `isCaptured`/`sceneCaptureState`. The only HID tell is the GCMouse.
- Each screenshot, from either channel, sends a ~180 KB burst over the developer tunnel, and ScreenGuard sees it
  as `uplink_egress` (weak), so the verdict flips to SUSPICIOUS for as long as screenshots go on. Pure HID traffic
  didn't trip it.
- \* In the second run (after the user turned AssistiveTouch off), an extra mouse showed before and after the
  run (mice 1 → 2 while connected → 1), and no process on this Mac was holding a HID helper. Its source is unknown
  (a leftover session on the phone, or another client).

### Visible artifacts

| Artifact | Source |
|---|---|
| Grey pointer dot at (375, 1000) px | **AssistiveTouch's pointer for the CoreDevice mouse.** With AssistiveTouch on (it was on, with "Always Show Menu", probably left by earlier BLE work), the dot showed while the HID service was connected and lingered a few seconds after. After the user turned AssistiveTouch off, connecting shows no dot. |
| Floating button top left | AssistiveTouch's menu button ("Always Show Menu"); gone with AssistiveTouch off. Farm Bench's `UIAccessibility.isAssistiveTouchRunning` and ScreenGuard's `assistive_tech` both said off/none while it was on. |
| Purple status bar with a screen icon | In every screenshot from both channels, with or without the HID service, including the first one after a long idle. Screenshots alone can't tell whether it is shown only while capturing or for the whole developer session. Apps can't read the status bar. |

With AssistiveTouch off, typing "wallpaper" in Settings search over the CoreDevice backend came out exact:
the `iphone750-en-qwerty-light` reference still matches without the dot (no recalibration needed).

### The touchscreenGesture surface (the GCMouse)

- While a client is connected, dtuhidd registers five surfaces: 257 touchscreen (Digitizer), 512 keyboard,
  1026 mainScreenButtons, 1280 avpCustom, and **1281 "CoreDevice touchscreenGesture"**: usage page 1 / usage 2
  (Generic Desktop Mouse), `DeviceTypeHint: Trackpad`, `_CoreDevice_suppressMousePointer: true`. That surface is
  the GCMouse. dtuhidd (DDI) holds a "pointer hide assertion" for it, which hides the system pointer but not
  AssistiveTouch's.
- A guessed `disconnect` request made dtuhidd reset the stream; the real request is `removeService`, which
  takes the surface ID: payload `{"removeService": {"_0": <uint64 serviceID>}}`
  (`CoreDeviceUtilities.DDIUniversalHIDServicePayload.Request` has `createService`, `removeService`, `send`,
  `resetGestureState`, `connectedServices` and `changeOrientation`). Connected services expose no
  descriptor, so the built-in 58-byte layout cannot be changed in place.
- **Fixed 2026-11-30** (`hid_helper.py`, `remove_touchscreen_gesture_surface`): the helper sends
  `removeService` for 1281 right after connecting and before anything else, so the mouse surface exists for
  about 5 ms per session instead of the whole session. dtuhidd logs `Removed HID service
  touchscreenGesture(0x501)` and backboardd `Service removed`, so `GCMouse.mice()` has nothing to count.
  Removal is **per connection**: dtuhidd registers 1281 again on every connect, so it must be re-sent after
  every (re)connect, and every helper holder (dashboard, worker, MCP) needs to run the new code — an old
  helper process keeps its own surface and the phone keeps a GCMouse.
- Send it **fire-and-forget** (`send_request`, no reply). `removeService` sends no reply body; with
  `send_receive_request` the reply stream is reset (`RST`, error_code 5), with `send_request` nothing is
  disturbed. Requests are ordered on the one channel, so the removal is handled before any later touch.
  `removeService` returns without an ack: `removedGestureSurface` in the ready line only means the request
  was written, not that the surface went — verify 1281 against `connectedServices` and retry once instead.
- 1281 is not needed for input. Three taps at +2 s, +8 s and +14 s all landed after the removal, and pinch
  and multi-finger gestures run on 257 as multitouch reports anyway. The "Resetting gesture state then
  canceling" in the dtuhidd log is the surface's own teardown.
- Opening the service only around each gesture (the pre-fix alternative): connecting takes 40–45 ms (closing
  < 1 ms), and mice toggles 0 → 1 → 0 around every gesture (21 changes over 10 gestures), so the GCMouse becomes
  a flicker that lines up with each touch. All 10 + 10 gestures landed with or without a 150 ms settle. It is
  superseded by the 1281 removal: the helper keeps one long-lived HID service and mice stays 0 for the session.
  Twice during those runs, Farm Bench lost the foreground to Settings 2–4 s after a gesture (once with two swipes
  not delivered), but this didn't happen again in two more runs or in connect-only cycles, so the cause is unknown.

### Contact size: measured, not fixable on this backend

- The 58-byte mainTouchscreen report has no size or pressure field. Filling every reserved byte (28–39,
  40–43, 50–57) with a non-zero value and appending trailing bytes past 58 leaves `majorRadius` at
  **3335.00 pt** and `majorRadiusTolerance` at **0.00** on every sample. `3335 = 750 px × 667 pt ÷ 150`: it is
  the panel width as a fallback, because dtuhidd's descriptor for 257 declares no `Width`/`Height` and no
  units, which is also why the tolerance is 0.
- A host-declared surface (`createService` with a real Digitizer descriptor carrying TipSwitch / InRange /
  X / Y / Width / Height / ContactId, as the BLE firmware does) registers and backboardd logs `digitizer
  attached`, but always as `eventSource: externalAccessory` / `verifiedExternalAccessory`, and every event is
  dropped: `ignoring digitizer event for display <main> from unsupported service`. `BuiltIn`, `Built-In`,
  `Authenticated`, `EventSource: builtin`, `UniversalControlBuiltIn`, `DeviceTypeHint: Digitizer`, and
  re-registering the same descriptor under `_ServiceID` 257 after removing the built-in one all changed
  nothing; only the surfaces dtuhidd creates at session start are accepted. Opening the media stream does not
  help either (the built-in 257 turns `authenticated; builtIn`, the created surface stays
  `verifiedExternalAccessory`) and would cost `isCaptured` on top.
- So 3335/0 is structural for the CoreDevice DDI on 27.2.1. Treat `radius-range` and `tolerance` as known
  fails until a newer iOS/dtuhidd routes host digitizers; the BLE path gets finger-like 40.11/6.69 because its
  own descriptor declares Width/Height.

### Not done

- Taps after a phone reboot with no stream ever opened: not done (no reboot allowed without a passcode on file).
- `mice` read with Farm Bench after the 1281 removal, and a long session (lock/unlock, display reconfiguration):
  not done; only 20 s with three taps was exercised.

## TODO

- [ ] Lock and unlock on hardware. Needs a phone with a passcode registered in devices.json; the SE3 has none and won't get one for now.
- [ ] Taps after a phone reboot with no media stream ever opened (confirms iOS 27 really needs no stream). Needs someone to unlock the phone after the reboot.
- [ ] Smoke-test the 11 Pro Max (`00008030-00096C380238802E`, iOS 27) with `controlBackend: "coredevice"`.
- [ ] Register the SE3 as a CoreDevice phone in the real devices.json (`"controlBackend": "coredevice"`). User's decision.
- [ ] The guided registration wizard still builds and checks WDA; make it accept CoreDevice phones.
- [ ] TikTok posting uses WDA's `/wda/import-media`; find a CoreDevice way to put media on the phone (or keep posting on WDA phones).
- [ ] `bench:e2e --backend coredevice` drives the phone over CoreDevice (no WDA) but uses the strict BLE thresholds and has no baseline yet: measure its own thresholds and known fails.
- [ ] SE3 keyboard reference only has the lowercase and uppercase layers; calibrate the numbers and symbols layers.
- [ ] `devicectl` sometimes fails with "Failed to allocate RSD device" (seen 2026-11-30 on the SE3 after many helper sessions): add a retry, or report it clearly to the user.
- [ ] The fix for "Failed to allocate RSD device" is `pkill -x CoreDeviceService` on the Mac (it relaunches by itself); replugging the cable doesn't help. The backend could do this automatically, or at least suggest it in its error.
- [ ] `mice` with the 1281 removal: read it in a Farm Bench replay (expect 0) and confirm a long session keeps it at 0.
- [ ] `removedGestureSurface` is only "request written": verify 1281 against `connectedServices` and retry once, or it fails silently for the session with one warning.
- [ ] Unexplained: once a second GCMouse appeared before any helper connected (a leftover client session is the likely source); twice Farm Bench lost the foreground to Settings 2–4 s after a gesture.
- [ ] Dashboard, worker and MCP server each start their own helper for the same phone; consider one shared helper per phone.
- [ ] Later: HEVC live view from the media stream (sets `isCaptured`, so only for watching, not during app sessions).

### SE3 as a farm and Farm Bench phone (2026-11-30)

- [x] `iphonese3` coordinate profile (`src/devices/coordinates.ts`, product types iPhone14,6 / iPhone12,8, picked
  automatically at registration). Feed targets measured from SE3 TikTok screenshots (English app, 7 swipes, a comment
  sheet, a creator profile, the own Profile tab); create/post flow, picker and passcode keypad copied from `iphone8`,
  unverified. New per-profile `profileBack` / `playerBack` (the SE's status bar is 20 pt, the XR's 44).
- [x] TikTok detectors on the SE3: rail, Follow +, creator name, profile and own profile work as they are. Fixed: the
  progress bar (the SE's tab bar is see-through, so the divider has video under it, not black) and the English "Ad" pill.
- [x] Farm Bench device `iphone-se3` (375 × 667): 10 SE3 TikTok screens added **unconfirmed**; `bench:scenario
  --device iphone-se3` (or `--udid` of an SE) and `bench:e2e` pick the SE3 screens and the `iphonese3` profile.
  Farm Bench takes the image scale from the scenario (built, not reinstalled: the old build already works at 375 × 667).
- [ ] User: confirm the SE3 screens on the dashboard's Screens page. Leave `tiktok-se3-ad-amazon` (the rail detector
  misses its icons) and `tiktok-se3-feed-ai-popcorn` (the Follow + detector misses it) unconfirmed, or the offline suite
  fails every bench:e2e run until the detectors are fixed.
- [ ] Test run on the SE3, not done (another process was using the phone): `bench:scenario --app tiktok --device
  iphone-se3 --allow-unverified`, then `bench:e2e --backend coredevice --udid 00008110-0004189901FB801E --allow-unverified
  --videos 5` with a temp devices.json (DEVICES_CONFIG_PATH) that lists the SE3; check scenario-ok, decisions, tap hits and
  no `screenSizeMismatch`.
- [ ] Measure the unverified `iphonese3` values (create/upload/picker/caption/draft/finish, playerBack, passcode keypad)
  when posting from the SE3 is allowed.
- [ ] The first tap after the HID helper connected was dropped once (TikTok comment bubble, 2026-11-30); the retry landed.
  Check whether the first touch of a fresh helper connection is lost.
- [ ] `src/tiktok/coordinates.ts` duplicates `src/devices/coordinates.ts` and has drifted: the swipe durations of commit
  641b4fc (400 / 540 ms) only went into the tiktok copy, which only the swipe-speed test reads; the farm still swipes
  450 ms on iphone8 and iphonexr.
