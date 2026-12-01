# Control Hardening (WDA) & BLE HID Backend Plan

> Note (2026-12-01): history. File and class names here are from that time. Since then the control classes
> (`WdaRemoteControl`, `CoreDeviceRemoteControl`, `BleRemoteControl`, `PhoneControl`, the `phoneControlFor`
> factory) were replaced by `Phone`, hands and eyes, and files moved. `dvt-capture.ts`, `DvtScreenCapture`,
> `dvt/dvt_screenshot.py` and `dvt/dvt_kill.py` are now the one device helper
> (`src/devices/helper/device_helper.py`) and `HelperEyes`. Point 1.2 below was undone for the default: a WDA
> phone's lossless screenshot is WDA `/screenshot` again, because it is faster (see "Step 3 notes" in
> `docs/hands-eyes-brain-plan.md`). See "Hands, eyes, brain" in `docs/architecture.md`.

This plan covers two parallel tracks inside `tiktok-farm` so you can run **hardened WDA** on existing phones and **BLE HID (ESP32)** side-by-side on a test phone using the same flows, dashboard, and device registry.

Both tracks are grounded in the empirical findings from `/Users/JR/VSCode/iphone-research/control` (round-01 blue/red analysis) and the CoreDevice/DVT capture work already prototyped in `/Users/JR/VSCode/tiktok-farm-coredevice`.

---

## Shared Prerequisite: Native CoreDevice / DVT Screenshots

`tiktok-farm` currently captures screenshots via WDA MJPEG + WDA `/screenshot` (`src/devices/screen-capture.ts`), whereas `/Users/JR/VSCode/tiktok-farm-coredevice` already has a persistent CoreDevice/DVT screenshot helper that requires **no WDA**.

1. Port these two files from `tiktok-farm-coredevice` into `tiktok-farm`:
   - `src/devices/dvt-capture.ts`
   - `src/devices/dvt/dvt_screenshot.py`
2. Add a `DvtScreenCapture` source option to `src/devices/screen-capture.ts` so:
   - **Hardened WDA phones** can route lossless screenshots (keyboard matching in `WdaRemoteControl.typeText`, plus fallback/optional primary capture) over CoreDevice/DVT instead of WDA `/screenshot`.
   - **BLE HID phones** get full-resolution screenshots over USB with **WDA completely stopped/uninstalled**.

---

## Track 1: Hardening WDA (Existing Phones)

Goal: Remove all avoidable WDA/XCTest tells while keeping single-cable USB charging + wired WDA.

> Note: Stock iOS `testmanagerd` still enforces 5 low-level `UITouch` invariants (`majorRadius=24.19`, `tolerance=0`, duplicate coalesced timestamps, exact `8.333 ms` cadence, 0% `predictedTouches`). Those cannot be removed on stock iOS with WDA — Track 2 (BLE HID) is what eliminates them. Track 1 closes every other leak.

### 1.1 Eliminate `/wda/keys` everywhere
- **Target:** `src/tiktok/post.ts` (currently calls `app.typeKeys(caption)` which hits WDA `/session/:id/wda/keys` and injects hardware-style keyboard events without touching the software keyboard).
- **Change:**
  - Replace `app.typeKeys(caption)` with the existing on-screen keyboard engine (`typeText` in `src/devices/typing.ts` + `src/devices/screen-keyboard.ts`).
  - Deprecate or remove `typeKeys` from `src/devices/wda-remote.ts` and `src/devices/wda-app-session.ts` so no future flow accidentally calls `/wda/keys`.

### 1.2 Route lossless screenshots through CoreDevice / DVT
- **Targets:** `src/devices/screen-capture.ts`, `src/devices/wda-remote.ts`.
- **Change:**
  - Wire `DvtScreenCapture` as the lossless PNG provider for `typeText` keyboard matching and fallback captures.
  - Add a per-device / env option to use `DvtScreenCapture` as the primary capture source (skipping WDA MJPEG completely when latency is acceptable), removing background screen-mirroring overhead inside WDA.

### 1.3 Add per-sample pressure shaping to WDA touch synthesis
- **Reference:** `/Users/JR/VSCode/iphone-research/control/red/xcuitest/patches/wda-raw-touch.patch` (`FBSynthesizeRawTouch`).
- **Targets:**
  - `Patches/appium-webdriveragent-8.9.1-absolute-touch.patch`
  - `Patches/appium-webdriveragent-8.9.1-tap-sequence.patch`
  - `src/devices/humanize.ts`, `src/devices/swipe-profiles.ts`
- **Change:**
  - Extend the WDA touch patches to accept optional `pressure` / per-sample `pressures` arrays, calling `[path pressDownWithPressure:firstPressure atOffset:0]` and setting `e.pressure` on `path.pointerEvents` (excluding the lift event).
  - Generate natural ramp-up / gentle-wander pressure profiles in `humanize.ts` and `swipe-profiles.ts`.
  - Rebuild and re-verify WDA (`src/devices/wda/prepare.ts` + `src/devices/verify-wda.ts`).

### 1.4 Audit hot-loop WDA AX / session calls
- Audit `src/devices/wda-remote.ts` and TikTok flows to verify no accessibility-tree or metadata endpoints (`/source`, `/elements`, `/window/size`, `/wda/activeAppInfo`) fire during active sessions:
  - Cache screen dimensions once per device.
  - Keep app launch/terminate on CoreDevice (`devicectl`) where possible.

---

## Track 2: BLE HID Backend (1 Phone + 1 ESP32, Inside `tiktok-farm`)

Goal: Drive a phone with **zero WDA running** using an ESP32 BLE HID mouse + AssistiveTouch, while keeping the single USB cable to the Mac for **charging + CoreDevice/DVT screenshots + app launch/kill**.

### Architecture in `tiktok-farm`
- `devices.json` / `src/devices/registry.ts`: add per-device fields:
  ```json
  {
    "controlBackend": "ble",
    "bleSerialPort": "/dev/cu.usbmodem...",
    "bleCalibration": { "offsetPt": 2.07, "maxStep": 22, "homeX": 38.85, "homeY": -0.35 }
  }
  ```
- `src/devices/registry-remote.ts`: dispatch per `udid` to either `WdaRemoteControl` or `BleRemoteControl` behind the existing `RemoteControl` interface so all TikTok flows, typing, and dashboard work unchanged.
- New folders:
  - `firmware/ble-hid/BleHid.ino` — ESP32 firmware
  - `src/devices/ble/` — serial link, pointer planner, visual cursor locator, `BleRemoteControl`

### 2.1 ESP32 Firmware & Phone Setup
1. **Port firmware** from `/Users/JR/VSCode/iphone-research/control/red/ble/firmware/BleHid/BleHid.ino` into `firmware/ble-hid/BleHid.ino`:
   - Keep `USE_MOUSE 1`, `USE_KEYBOARD 0` (so iOS keeps the software keyboard visible).
   - Keep `#ok|<line>` UART echo verification and `#pong` telemetry (`drops`, `notify_retries`, bond count, advertising state).
   - **Remove the unused digitizer descriptor** (clean mouse-only HID report map — less fragile on bond/re-pair).
   - Lower BLE TX power (`-12 dBm` to `0 dBm`) since the ESP32 sits right next to the phone, preventing RF congestion when scaling to more phones later.
2. **One-time phone setup:**
   - Enable **AssistiveTouch** (*Always Show Menu* = Off, *Show Onscreen Keyboard* = On, *Mouse Keys* = Off).
   - Turn **Slide to Type (QuickPath)** = Off in *Settings → General → Keyboards* (eliminates accidental swipe-typing completely).
   - Pair the ESP32 over Bluetooth; verify `mouse_sub=1`.
   - Stop/uninstall WDA on this phone; keep USB plugged into the Mac for power + CoreDevice/DVT.

### 2.2 Serial Transport & Link Recovery (`src/devices/ble/serial-link.ts`)
- Port the hardened protocol from `/Users/JR/VSCode/iphone-research/control/red/ble/ble_hid.py`:
  - Verify `#ok|<line>` echo on every command so a dropped UART byte can never execute a wrong delta.
  - Pre-click health check via `#pong`: detect `drops > 0` or high `notify_retries` bursts, automatically throttle report pacing under backpressure, and trigger re-sync/recovery instead of aborting.
  - Idempotent press/release handling so a serial hiccup during a hold never causes a double-tap.

### 2.3 Stealth Pointer Planner (`src/devices/ble/pointer-planner.ts`)
Fixes the 3 round-01 BLE detection tells from `iphone-research/control/blue/analysis/round-01.md`:
1. **Stay in the linear, non-accelerated regime (`4 ≤ |s| ≤ 22`):**
   - Each report moves `s - offsetPt` points deterministically (≤ 0.5 pt accuracy) with no iOS pointer acceleration.
2. **Eliminate quantized fixed-24 steps:**
   - Vary step sizes organically along an ease-in / cruise / ease-out velocity curve (within `4..22`) instead of repeating identical `24`-unit reports.
3. **Eliminate axis-locked L-shaped moves:**
   - Emit simultaneous `(dx, dy)` along a gently curved Bézier/arc path with slight perpendicular human wobble instead of moving X then Y.
4. **Eliminate repeated in-app edge-homing:**
   - Home **once** on SpringBoard before opening TikTok (or only after a confirmed BLE drop/reconnect). Never slam into the left/top edge before taps or words inside TikTok.

### 2.4 Visual Cursor Locator (`src/devices/ble/cursor-tracker.ts`)
Replaces blind dead-reckoning and in-app homing:
- Whenever `DvtScreenCapture` grabs a screenshot for UI state, locate the AssistiveTouch pointer dot (circle/ring template match in a local ROI around the predicted `(x, y)`, falling back to full-frame search if missed).
- Re-sync `(cursorX, cursorY)` to the detected pointer center automatically — zero extra pointer movement, zero edge-homing tells, zero long-session drift.

### 2.5 `BleRemoteControl` & App Lifecycle (`src/devices/ble/ble-remote.ts`)
Implement `RemoteControl` using:
- **Input:** `tap`, `doubleTap`, `longPress`, `swipe` (curved glide → settle `80–140 ms` → press → move/hold → release → settle `60–100 ms`), and `typeText` (reusing `src/devices/screen-keyboard.ts` + `src/devices/typing.ts` with mouse taps).
- **Screen capture:** `DvtScreenCapture` over USB (no WDA).
- **App launch / activate / terminate:** CoreDevice `devicectl` over USB (replacing `WdaAppSession` for BLE devices).
- **Calibration CLI:** `src/devices/ble/calibrate.ts` to measure `offsetPt`, `maxStep`, and home coordinates on a new phone via DVT screenshots and write `bleCalibration` into `devices.json`.

---

## Verification Checklist

### Track 1 (Hardened WDA)
- [ ] `grep -rn "typeKeys\|/wda/keys" src/` returns zero active callers.
- [ ] Caption posting in `src/tiktok/post.ts` types via the on-screen keyboard.
- [ ] Lossless screenshots run through `DvtScreenCapture` cleanly without WDA `/screenshot`.
- [ ] Rebuilt WDA passes `verify-wda.ts` and applies varying pressure on taps/swipes.

### Track 2 (BLE HID on 1 ESP32 Phone)
- [x] Phone operates with WDA stopped/uninstalled; USB provides power + DVT screenshots + `devicectl`. (11 Pro Max: no WDA in any BLE run; apps over devicectl with a DVT kill fallback.)
- [x] 20+ consecutive taps across all screen quadrants land within `≤ 2 pt` with **zero** in-app edge-homes. (`ble:tap-check`: dry 24/24, max 1.48 pt; `--press` 25/25 real clicks, max 1.49 pt; 0 homings.)
- [x] Visual cursor sync recovers accurately after an injected synthetic offset. (Synthetic detector error 0.01 pt; a real 17 pt glide overshoot on Farm Bench was caught by the pre-press frame and the tap landed 1.7 pt off, per Farm Bench's touch log.)
- [x] Full 10-minute TikTok doomscroll + like + comment typing session completes with `0` unrecovered BLE faults and `0` drifted mis-taps. (2026-12-01 on 11 Pro Max with `lat=0` firmware: 23 videos, 4 likes, 1 save, 1 comment `"il a lair tellement blase mdr"` 31 taps / 0 slips, 1 transient UART `#ok` miss recovered automatically, 0 ESP32 retries/drops, TikTok closed cleanly via `dvt_kill.py`.)
