# iOS 27+ control without WDA (CoreDevice HID)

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
  dot. That is a remaining tell; step 5 measures it and tries ways to avoid it.
- CoreDevice `getlockstate` is "not implemented" on iOS 27.2.1. Use the notification proxy state
  `com.apple.springboard.lockstate` instead (pymobiledevice3 `cli/developer/accessibility/__init__.py`
  `_read_lock_state` shows how).
- Touch coordinates are 0–65535 across the screen in portrait.

## Steps (coordinator + 1 subagent per step)

1. **HID helper** — `src/devices/coredevice/hid_helper.py` + `src/devices/coredevice/hid-link.ts`.
   One process per phone under pymobiledevice3's Python (like `dvt/dvt_screenshot.py`), native tunnel.
   Keeps `UniversalHIDServiceService` open (no media stream) and a DVT screenshot channel.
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
