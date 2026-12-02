# BLE HID backend (ESP32 mouse + AssistiveTouch, no WDA)

A BLE phone is driven by an ESP32 that the iPhone sees as a Bluetooth mouse (firmware:
[firmware/ble-hid/README.md](../firmware/ble-hid/README.md)). AssistiveTouch turns the mouse pointer into
taps and drags. The USB cable to the Mac stays plugged in for power, screenshots (CoreDevice / DVT) and app
launch / kill (`xcrun devicectl`). WebDriverAgent is not used on this phone at all.

Plan: [control-hardening-and-ble-plan.md](control-hardening-and-ble-plan.md), Track 2.

## 1. Phone setup (once)

Menu paths in English / French.

1. AssistiveTouch: Settings > Accessibility > Touch > AssistiveTouch (Réglages > Accessibilité > Toucher >
   AssistiveTouch): **on**. *Always Show Menu* (Toujours afficher le menu) off, *Show Onscreen Keyboard*
   (Afficher le clavier à l'écran) on, *Mouse Keys* (Touches souris) off.
2. Pointer: Settings > Accessibility > Pointer Control (Réglages > Accessibilité > Contrôle du pointeur):
   - *Automatically Hide Pointer* (Masquer automatiquement le pointeur): **off**.
   - *Color* (Couleur): red, *Border Width* (Largeur de la bordure): the widest, *Pointer Size* (Taille du
     pointeur): bigger. The tracker then finds the coloured ring exactly. Measured on the iPhone 11 Pro Max:
     outer radius 36.7 pt, border 7.7 pt, colour rgb(175, 34, 14).
   - Even with auto-hide off, iOS hides an idle pointer (and after the link reopens). The tools and
     `BleHands` wake it with a tiny out-and-back nudge before they look for it.
3. Settings > General > Keyboard (Réglages > Général > Clavier): *Slide to Type* (Balayer pour taper) off.
4. Pair the ESP32 ("RB HID") in Settings > Bluetooth; `npm run ble:ping` must show `mouse_sub=1`.
5. Stop / uninstall WDA on this phone. wda-service skips phones whose `hands` is `"ble"`.

## 2. Developer Disk Image (after every reboot)

CoreDevice screenshots (the only capture that draws the pointer) and DVT screenshots need the Developer Disk
Image mounted. It is lost when the phone reboots:

```sh
pymobiledevice3 mounter auto-mount --udid <UDID>
```

## 3. Register the phone in devices.json

Add (or edit) the phone's entry by hand. `devices.json` is git-ignored and `0600`:

```json
{
  "name": "iPhone 11 Pro Max (BLE)",
  "udid": "00008030-00096C380238802E",
  "hands": "ble",
  "bleSerialPort": "/dev/cu.usbserial-0001",
  "bleCalibration": { "offsetPt": 2.8, "gainPerUnit": 1.09, "maxStep": 22, "minStep": 8, "homeX": 38.85, "homeY": -0.35, "gainModel": "vector" },
  "blePointer": { "radiusPt": 36.7, "border": { "color": [175, 34, 14], "widthPt": 7.7 } },
  "pluginData": {}
}
```

| Field | Meaning |
| --- | --- |
| `hands` | `"ble"` for this backend (`"wda"` is the default when missing, `"coredevice"` the third value). `controlBackend` is the old name of this field and still works. |
| `bleSerialPort` | The ESP32's serial port on the Mac. Missing: env `BLE_SERIAL_PORT`. |
| `bleCalibration` | Written by `npm run ble:calibrate` (`planGain` / `restBonusPt` by `ble:gain-probe --write`). One report of s units moves `gainPerUnit * s - offsetPt` points for `minStep <= s <= maxStep` (s is the report's vector length with the `vector` model; with `axis`, each non-zero component is also >= `minStep`). Missing: the iPhone 11 Pro Max numbers above. A calibration without `gainPerUnit` uses slope 1; without `minStep`, 8. |
| `blePointer` | The pointer look from step 1 (`radiusPt` = outer radius; `border.color`, `border.widthPt`, optional `border.tolerance`). Missing: the stock pointer. |

The fields are checked when devices.json is loaded or saved. WDA ports are ignored for BLE phones.

## 4. Hardware checks, in this order

Each step needs the phone unlocked on the **Home screen** (except ping). All of them only move the pointer,
except `ble:tap-check --press`.

```sh
# 1. Serial + Bluetooth link (no movement at all)
npm run ble:ping -- /dev/cu.usbserial-0001

# 2. Planned moves you can watch on the phone (no clicks)
npm run ble:move-check -- /dev/cu.usbserial-0001

# 3. Pointer found in CoreDevice frames, drift and correction (no clicks)
npm run ble:cursor-check -- --udid <UDID> --port /dev/cu.usbserial-0001 \
  --radius 36.7 --border 175,34,14 --border-width 7.7 --correct

# 4. Calibration: prints only with --dry-run; without it writes bleCalibration (+ blePointer) to devices.json
npm run ble:calibrate -- --udid <UDID> --port /dev/cu.usbserial-0001 --devices devices.json \
  --radius 36.7 --border 175,34,14 --border-width 7.7 --dry-run

# 5. Accuracy: 24 targets, all quadrants; dry run (no press) by default
npm run ble:tap-check -- --udid <UDID> --devices devices.json
#    ... then really click, only on a screen where taps are harmless (empty Home page, Farm Bench canvas)
npm run ble:tap-check -- --udid <UDID> --devices devices.json --press
```

Diagnostics: `npm run ble:gain-probe -- --udid <UDID> --devices devices.json --out gain-probe.json` (moves
only, ~3-4 min) measures the per-report gain at different report gaps, for mixed-angle reports, for whole
planner moves against their plan, and for short bursts after the pointer was still (start loss).

`ble:calibrate` homes the pointer into the top-left corner twice to measure `homeX` / `homeY` (Home screen
only; pass `--no-home` to keep the current values). `ble:tap-check` passes with 20+ consecutive targets within
2 pt and no homing during the run.

## Measured pointer model (11 Pro Max, 2026-11-30)

- Reports under 8 units are erratic: the same size moves differently in each direction and between runs
  (4 units: 1.48-1.93 pt, 6 units: 0.88-3.19 pt). So `minStep` is 8 and every non-zero component is >= 8; short
  corrections are out-and-back pairs such as (10, 10) then (-8, -8), and wake nudges are (10, 10) / (-8, -8).
- 8 to ~24 units are stable (directions agree within ~0.1 pt) with a slope of ~1.05-1.10 pt per unit; from
  ~28 units the pointer accelerates.
- `ble:calibrate` fits slope + offset over the stable range, reports erratic small sizes instead of failing, and
  fails only if 8-20 units are not linear. With minStep 8 the planner lands within ~0.55 pt (was 0.5) and a
  1-6 pt move can take up to 6 reports.

Gain probe (2026-11-30): constant same-size reports 17-25 ms apart follow the model exactly; at 35-50 ms
apart iOS moves them up to ~20 % further, so the planner keeps report gaps <= 28 ms inside a move. Whole planner
moves (varied sizes, curved) landed 5.4 % short, and the first report after >= ~1 s still moves ~4 pt further.
Two optional calibration fields absorb that, written by `npm run ble:gain-probe -- --skip pacing,angles --write`:
`planGain` (multiplier on the model for planned moves, default 1) and `restBonusPt` (extra points on a move's
first report when the pointer was still >= 1 s, default 0). `ble:calibrate` keeps them when it rewrites the rest.

### Update 2026-12-02: the 8-unit limit is on the report's length, not on each component

Seen on the phone: the pointer trembled along every glide. Cause: every non-zero component had to be >= 8 units,
so sideways movement came only in ~6 pt jumps (half of all consecutive reports turned by more than 30 degrees,
and 88 % of glides ended on an out-and-back pair).

Measured with the gain probe's `minor` part (`npm run ble:gain-probe -- --skip pacing,angles,moves,rest`): reports
with a small sideways part, (2,12) (4,12) (6,12) (3,18) (6,18) and their mirror images, move as the vector model
says (ratio 0.998-1.022, 0.00-0.03 pt off sideways). So with the `vector` model a report is legal when its length
is between `minStep` and `maxStep`, whatever its components; glides and swipe drags follow their curve (6 % of
consecutive reports turn by more than 30 degrees), and a glide hands its last ~15 pt to two forward reports
instead of an out-and-back pair (21 % of glides still end with a return: the deliberate overshoot).

The smoother glides travel further than the zigzag ones, so `planGain` was measured again: 0.942 -> 0.96. Keep
`restBonusPt` at 2.8 on this phone: the probe proposes 4.39 (one 12-unit report after 1.5 s still), but with it the
small corrections before a press fell short (tap-check 13/24 within 2 pt; with 2.8: 24/24, max 1.5 pt, 17
corrections instead of 28, glides 2.2 pt off on average before any correction instead of 9.2).

## Swipe timing and radio rationing (Farm Bench, 2026-11-30/12-01)

`runs/bench-swipes.ts N` (gitignored) swipes N times on Farm Bench replay and compares what the Mac sent
(`BleHands.lastDrag`) with what iOS recorded.

| | Mac sent / planned | iOS duration / planned | release speed (iOS) |
| --- | --- | --- | --- |
| one report per USB round trip (before) | 1.5-1.8 x | 1.6-3.1 x (352-703 ms for 152-242 ms) | 0.0-0.4 pt/ms |
| batched, ESP32-paced | ~1.1 x | median 1.11-1.33 x | ~0.5-0.7 pt/ms |
| + planned from the end, release in the batch | 1.03 x | median 0.90 x, max 1.16 x | median 1.26 pt/ms (cap ~1.5) |

Before: each report waited for its USB echo plus the link's report interval (which throttles itself to
25.5 ms on notify retries), and every drag ended on a small remainder report with the release one round trip
later. TikTok A4 after the fix (2026-12-01, 6 swipes >= 200 pt): 6/6 paged, checked frame by frame.

Radio rationing: at times iOS served the link in clumps of ~3 connection events 15 ms apart, then an ~85 ms
gap (~112.5 ms cycle; Farm Bench hover events; bluetoothd's per-link stats showed 16-19 packets/s during a
66 reports/s burst, rssi -47, `coex 0`, `F=0`, `time 36-39`). Root-cause check (2026-12-01): ~350 ms after
connect, iOS `BTLEServer` overrode the firmware's `onConnect` request (`latency=0, timeout=2000 ms`) to
`latency=4, timeout=1000 ms, CE 2-6` (allowing 4 skipped 15 ms events = 75 ms, quantized to 83 ms on the 60 Hz
display; decoded `bluetoothd` `time` = 37-39 ms at `lat=4` vs 20 ms at `lat=0`). `BleHid.ino` now re-requests
`15 ms, latency=0, timeout=2000 ms` 250 ms after `BTLEServer`'s override (capped at 3 tries per connection),
and adds `i` / `C` serial telemetry/override commands. Keep the 4 %/pt drift in the verify policy until longer
runs confirm no non-latency gaps remain. `runs/hover-gaps.ts` measures it.

## How BleHands works

`src/devices/ble/ble-hands.ts` (`BleHands`) is the hands of a BLE phone. `openPhone` (`src/devices/open-phone.ts`)
builds them for an entry with `"hands": "ble"`, with `HelperEyes` (DVT screenshots) as the phone's eyes. See "Hands, eyes, brain" in
`docs/architecture.md`.

- **Gestures.** Every tap / swipe / key press is a list of `humanize.ts` pointer actions, the same lists WDA
  plays. Button up: a curved glide in linear-range reports (`pointer-planner.ts`). Press: settle 80-140 ms,
  link health check, button down. Button down: the path is resampled on a 15 ms clock and sent as relative
  reports in one batched serial line the ESP32 paces itself (`m ..;t 15;m ..;...;t 3;b 0`), ending with the
  release. Settle 60-100 ms.
- **Swipes are press-drags.** AssistiveTouch turns "button held + movement" into a finger drag, so lists and
  the TikTok feed scroll with it. Drag reports stay in the linear range (<= maxStep, ~21.2 pt per report with
  the defaults), so a drag is at most ~1240 pt/s; a faster requested swipe is stretched to fit
  (`policy.dragMaxStep` raises the cap, but never past 26 units: iOS accelerates the pointer from ~28 units).
  The finger lifts while still moving, like a flick: drag reports are planned from the END backwards, so the
  rounding remainder lands at the slow start and the drag ends on full-size reports, and the release goes out
  in the same connection event as the last move. Since 2026-12-02 both components are simply rounded (the
  report's length stays >= minStep), so a bowed swipe follows its curve (no 3 identical reports in a row is
  still kept).
- **Verify / press policy.** The pointer estimate carries an uncertainty: +2 pt + 1 % of the distance per
  glide (4 %: see "Radio rationing" below), +5 % of the length per drag, back to 1 pt when the pointer is seen in a frame. A CoreDevice frame
  (0.5-1.5 s) is grabbed before a press only when the position is lost (link opened / reconnected / report
  dropped), the uncertainty exceeds the press tolerance (taps 6 pt, keys 8 pt, swipe starts 15 pt), or 6 moves
  went unchecked. Then: re-sync, and a small corrective move if the pointer is more than 2 pt off (5 pt for
  keys: the typing engine aims +-5 pt around the key centre anyway). A pointer
  that is not found is nudged awake and looked for again; if the position is lost the gesture fails
  (`cursor-lost`) rather than press blind. All numbers are in `DEFAULT_BLE_VERIFY_POLICY`.
- **No homing in apps.** Homing runs only from `relocate({ onSpringBoard: true })` (the caller states the
  Home screen is showing) after visual relocation failed. The automatic path never homes.
- **Link errors.** A recovered hiccup (`BleLinkError`, nothing pressed) re-runs the stroke after finding the
  pointer again. `BlePressUncertainError` is never retried: `BleRemoteError` kind `press-uncertain`.
  `BleLinkDownError`: kind `link-down`, the port is closed and reopened on the next call.
- **Screens.** The phone's eyes (`phone.eyes.frame()` / `lossless()`: flows, keyboard matching) are DVT; the
  hands' private pointer frames come from CoreDevice. Neither needs WDA. On iOS 27.2.1 DVT frames DO show the pointer from ~2 s to ~15 s after
  the last move, so keyboard matching leaves the keys under the pointer out, and taps right of 72 % width glide
  the pointer back toward the middle afterwards. `BLE_FRAME_DIR=<dir>` keeps every pointer frame (debugging),
  `BLE_VERIFY_LOG=1` logs each pre-press check (miss vs expected uncertainty).
- **Typing** is the typing skill (`src/devices/skills/`: `typing.ts`, `typing-engine.ts`, `screen-keyboard.ts`); each key is a mouse press. References for iOS 27's
  glass keyboard on the 11 Pro Max: `keyboards/iphone1242-fr-azerty-glass` (system keyboard, bottom row
  123 | emoji | espace | envoyer, calibrated on Farm Bench) and `...-glass-tiktok` (TikTok's comment box: no
  emoji key in the bottom row). After a layer toggle the engine looks again up to 3 x 300 ms if the frame
  still shows the old layer (a DVT frame grabbed right after a BLE release can predate the switch). Speed:
  ~2.3 s per character (21-22 characters in 47-55 s), because a frame check is due every 1-2 keys while key
  glides miss by 1.5-12 pt (median ~5) on a rationed radio.
- **Typing results.** Farm Bench: "trop bien cette video" exact (Farm Bench's own text log). Real TikTok
  (2026-12-01, not sent): "j'adore cette ambiance" typed with every key right (iOS capitalized the J), the
  pink send button found at (376, 552), the text deleted with a held delete key, the sheet closed by a swipe.
- **Apps.** `openApp`, `launchApp` (cold), `activateApp`, `terminateApp`, `openUrl` over `xcrun devicectl`
  (`src/devices/apps/devicectl.ts`). "Failed to allocate RSD device" restarts CoreDeviceService and retries once.
  `terminateApp` gives devicectl 25 s, then kills the app over DVT (the `kill` command of the phone's device helper, `src/devices/helper/device_helper.py`): a hung
  devicectl once left TikTok playing for minutes after a test.
- **Serial port.** Opened on the first input, closed after 20 s without input, so only the process that is
  driving the phone holds it.

## Not available on a BLE phone

- Home / wake / volume (hardware buttons; a mouse can't press them): `hands.can.buttons` is false.
- Unlock, lock and `isLocked` do work since 2026-12-01, but not through the mouse: the touch, button and
  lock-state services of the phone's device helper (the process its eyes use, over the USB cable) are opened
  only for them and closed after (`src/devices/helper/lock-screen-helper.ts`, "Step 5 notes" and "Step 3
  notes" in `docs/hands-eyes-brain-plan.md`). The passcode must be saved in `devices.json`.
- A video stream (no WDA). The dashboard shows the last frame, and "Take new frame" works.
- Posting (the media import needs WDA) and the registration wizard (a WDA-only tool). The doomscroll
  scripts, the agent session, the task executor, the dashboard and the MCP tools all get the phone from
  `openPhone` and work on it.
- Detection tells Farm Bench sees on BLE: a mouse is connected (`mice=1`), hover events (~400-700 per run),
  touch radius constant (44.80, tolerance 0), no predicted touches, and 42 accessibility reads during typing
  (not a tell: iOS makes them at each change of the text box, for a finger too; the scorecard sets them apart since
  2026-12-01, see docs/bench-replay.md).
