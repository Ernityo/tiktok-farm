# Brief: BLE radio gaps between the ESP32 mouse and the iPhone 11 Pro Max

> Note (2026-12-01): history. The worktree and branch named here are gone (the work is on `main`),
> `src/devices/ble/ble-remote.ts` is now `src/devices/ble/ble-hands.ts`, the devices.json field is `hands`
> (old name `controlBackend`), and the phone can now be unlocked without a hand (lock screen helper).

For an agent picking up this investigation cold. Written 2026-12-01.

## Where you are

- **Work only in the git worktree `/Users/JR/VSCode/tiktok-farm-ble`, branch `ble-hid-backend`.**
  Its latest commit when this was written was `bae4d0c`.
- **Never touch `/Users/JR/VSCode/tiktok-farm`.** That is the main checkout (branch `farm-bench`), and it has
  uncommitted work. Don't edit, run, or read its `devices.json` / `.env` for this work either.
- The worktree has its own gitignored `devices.json` (the BLE phone's entry: `controlBackend: "ble"`, serial
  port, calibration, pointer look) and `.env`.
- `runs/` in the worktree is gitignored: the probe scripts named below are local files on disk, not in git.
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Commit only in this
  worktree.
- Background reading, in this order: `docs/ble-backend.md` (how the backend works, all measured numbers),
  `docs/ble-handoff-3.md` (current state of the track), `firmware/ble-hid/README.md` (firmware + serial
  protocol).

## Hardware

| | |
| --- | --- |
| Phone | iPhone 11 Pro Max, udid `00008030-00096C380238802E`, iOS 27.2.1, 414 x 896 pt, 3x, on USB to the Mac |
| Mouse | ESP32 Dev Module (classic ESP32, BLE 4.2 controller) on `/dev/cu.usbserial-0001`, 460800 baud |
| Firmware | `firmware/ble-hid/BleHid.ino`: NimBLE-Arduino 2.5.x, ESP32 core 3.3.x, relative HID mouse only, report = 4 bytes (buttons, dx, dy, wheel), device name "RB HID", already flashed and bonded |
| Phone side | AssistiveTouch on; the pointer turns mouse input into touches (button held + move = a finger drag) |
| Python | pyserial: `/Users/JR/VSCode/iphone-research/control/.venv/bin/python`; pymobiledevice3: `~/.local/share/uv/tools/pymobiledevice3/bin/` |

How the stack works: the Mac (`src/devices/ble/serial-link.ts`) sends ASCII lines over USB serial to the ESP32
(`m <dx> <dy>`, `b <mask>`, `t <ms>`, `;`-batched). The ESP32 turns each `m` into a BLE HID notification. The
phone (BLE central) receives it and moves the AssistiveTouch pointer.

Firmware connection settings: on connect it asks for a 7.5-15 ms interval, latency 0, timeout 2 s
(`updateConnParams(handle, 6, 12, 0, 200)`). The ESP32 reports a 15 ms interval in use. TX power defaults to
-9 dBm and can be changed live with the serial command `P <dBm>` (-12..9, lost on reboot).

## The problem

**At times the iPhone stops serving the BLE link regularly.** Instead of one connection event every 15 ms, it
serves about 3 events 15 ms apart, then nothing for ~70-100 ms (usually ~85), and this repeats (a cycle of
roughly 100 ms). During those gaps the ESP32 holds its reports, then they arrive in a bunch.

It comes and goes. Swipe runs at ~23:45 on 2026-11-30 showed no gaps; from ~00:00 on 2026-12-01 it was present
for over an hour in every probe. We don't know what turns it on.

### Why it matters

1. **Taps drift.** iOS applies pointer acceleration to relative reports. A bunch of 3-4 reports arriving at
   once looks like a fast flick, so the pointer moves further than the model predicts. Measured: a 209 pt
   glide from rest landed 17 pt past its target (~8 %), and the tap missed TikTok's Comment button. With quiet
   radio, glides were within ~1-6 pt.
2. **Typing is slow.** Key-to-key glides miss by 1.5-12 pt (median ~5) during gaps, so the code grabs a screen
   frame (0.5-1.5 s each) to check the pointer every 1-2 keys: ~2.3 s per character.
3. **Swipes stall.** A swipe that should take 150-200 ms gets 50-150 ms holes in it. iOS sees a slower, jerkier
   drag, and TikTok may not page.

## Evidence

### 1. Farm Bench hover events (what iOS actually delivered to an app)

Farm Bench (`bench-app/`, bundle `com.example.farmbench`, installed on the phone) records every hover event
of the pointer with a timestamp. A 209 pt glide, ESP32 sending a report every ~17 ms (columns: time ms, gap
since the previous event ms, x, y, distance moved pt):

```
12697    -  220.5 404.5
12704    7  224.5 409.1   6.1
12719   15  232.4 418.7  12.4
12734   15  235.1 422.2   4.4
12805   71  238.3 426.3   5.2     <- gap
12821   16  261.1 452.9  35.0     <- bunched reports arrive: big jump
12837   16  267.3 459.1   8.8
12921   84  282.6 474.2  21.5     <- gap
12937   16  293.5 483.5  14.3
12954   17  301.3 491.3  11.0
13037   83  324.7 510.7  30.4     <- gap
13053   16  344.3 525.7  24.7
...
```

A dedicated probe (`runs/hover-gaps.ts`): 30 reports sent by the ESP32 itself at exactly 15 ms apart (435 ms
of sending), no screenshots before or during. iOS spread them over 922-1094 ms, with 7-9 gaps > 40 ms:
`[83 83 83 86 83 83 66 83 99]`.

### 2. The phone's own Bluetooth log

`pymobiledevice3 syslog live --udid <udid>` shows a per-link line from bluetoothd once a second. During a
30-report burst:

```
00:01:41.830  Le [0x57]: time  39, coex   0, rssi -48, tx [S=  0:F=  0], rx [S=  0:F=  0], 1M {rx 0, tx 0}
00:01:42.837  Le [0x57]: time  37, coex   0, rssi -48, tx [S=  0:F=  0], rx [S= 19:F=  0], 1M {rx 0, tx 19}
00:01:43.839  Le [0x57]: time  36, coex   0, rssi -48, tx [S=  0:F=  0], rx [S= 16:F=  0], 1M {rx 0, tx 16}
```

- Only 16-19 packets per second were received, against the ~66/s sent. **0 failures** (`F=0`), **strong signal**
  (rssi -47/-48), `coex 0`, 1M PHY. So packets are not lost or retried on air; the phone just isn't asking
  for them often enough.
- We don't know what the `time` field means (36-39, it moves a little with traffic). Worth decoding.
- At the same time the phone was BLE-scanning (`BLEScanStat: ... duty cycle Medium Low ... window 48 interval
  480`, i.e. 30 ms per 300 ms) and Wi-Fi was busy (`LQM-WiFi: (HighBand)`, `awdl0` messages). The scan duty
  cycle doesn't match the ~85/100 ms pattern. Wi-Fi / AWDL is not ruled out.

### 3. ESP32 counters

`npm run ble:ping -- /dev/cu.usbserial-0001` prints `#pong`: `drops` stayed at 0. `notify_retries` sometimes
jumps by 200-400 in a run: the ESP32's notify buffer fills while the phone isn't polling. With pacing at
17 ms the queue usually absorbs the gaps without a retry, so retries are not a reliable gap detector.

## Ruled out

| Suspect | Test | Result |
| --- | --- | --- |
| Mac/USB pacing jitter | Reports batched in one serial line and timed by the ESP32 (`t 15`) | Gaps still there |
| Screenshots (CoreDevice/DVT grabs) | Probe bursts with no grab, after a CoreDevice grab, after a DVT grab | Same gaps in all three |
| TX power / weak signal | -9, +3, +9 dBm, 10 swipes each | No difference; rssi -47, 0 failures |
| Lost packets | bluetoothd `F=0`, ESP32 `drops=0` | Nothing lost; just delayed |

## What the code already does about it (mitigation, not a fix)

- Drags are sent as one batched line paced by the ESP32, planned from the end, with the release in the same
  line (`a0029ba`). With a quiet radio this brought swipes to plan timing (median 0.90x).
- The pointer-uncertainty model assumes 4 % drift per point (`driftPerPt` in `DEFAULT_BLE_VERIFY_POLICY`,
  `src/devices/ble/ble-remote.ts`), so taps after glides over ~100 pt check a frame first (`bb45c53`).
- Debug switches: `BLE_FRAME_DIR=<dir>` keeps every pointer frame; `BLE_VERIFY_LOG=1` logs each pre-press check
  (actual miss vs expected uncertainty).

## Open questions / ideas to try

1. **What on the phone triggers it?** Correlate gap periods with the syslog: Wi-Fi activity, AWDL (AirDrop /
   Continuity / Handoff / iPhone Mirroring on the Mac), other Bluetooth devices connected to the phone, BLE
   scanning, Low Power Mode, the phone being on the charger. Ask the user before changing any phone or Mac
   setting (the phone's Wi-Fi must stay on).
2. **Is it connection subrating or something like it?** The pattern (a few consecutive events, then skipping to
   a later anchor) looks like LE connection subrating, but the classic ESP32 is a BLE 4.2 controller and should
   not support it. Check what features the ESP32 advertises and whether iOS can do something similar without
   it.
3. **Connection parameters.** Read what iOS actually set (log the `onConnParamsUpdate` values, interval and
   latency, not just the interval). Try other requests: exactly 15 ms (min = max = 12, which is what
   esp32-iphone-agent requests), 11.25 ms, 30 ms, a longer supervision timeout. Apple's accessory design
   guidelines list the interval rules iOS accepts.
4. **Data length / PHY.** esp32-iphone-agent sets data length 251 and MTU 517 and keeps 1M PHY. Unlikely to
   matter for 4-byte reports, but cheap to try.
5. **Make the gaps harmless instead of removing them.** An absolute-pointer HID report (X/Y as screen
   fractions, as esp32-iphone-agent supports) means bunched reports land exactly where they say: no
   acceleration, no drift. It needs a new report map, so new firmware plus re-pairing the phone (Settings >
   Bluetooth > RB HID > Forget, then pair). Untested on iOS 27. Reference:
   https://github.com/onehumanbeing/esp32-iphone-agent (MIT, except a GPL-3.0 AirPlay part; don't copy code from
   that part).
6. **Better logs.** Apple's Bluetooth logging profile for iOS gives full HCI logs in a sysdiagnose. Installing
   it is a user action on the phone: ask first.

## How to reproduce and measure

```sh
cd /Users/JR/VSCode/tiktok-farm-ble

# Link health (expect connected=1 mouse_sub=1 ... READY)
npm run ble:ping -- /dev/cu.usbserial-0001

# Gap probe: launches Farm Bench replay, sends 30-report bursts at 15 ms, prints hover gaps per burst.
# Args: rounds, phases (idle,coredevice,dvt)
node --import tsx runs/hover-gaps.ts 1 idle

# Swipe timing vs plan on Farm Bench (prints a SUMMARY line: iOS/planned, gaps > 40 ms, release speed)
node --import tsx runs/bench-swipes.ts 10

# Phone Bluetooth log while probing (look for "Le [0x" lines from bluetoothd)
~/.local/share/uv/tools/pymobiledevice3/bin/pymobiledevice3 syslog live --udid 00008030-00096C380238802E

# TX power live (pyserial; open with DTR on, RTS off, then send "P <dBm>\n", reply "#txpwr <dBm>")
```

Rebuilding / flashing the firmware: see `firmware/ble-hid/README.md` (`arduino-cli compile` / `upload`). If the
HID report map is unchanged, the bond survives a flash; if it changes, the phone must forget and re-pair.

## Rules for the phone

- Free to use: the iPhone 11 Pro Max, the ESP32, the Home screen and Farm Bench.
- **TikTok, Instagram, Facebook: ask the user before every run**, saying what it will do. Not needed for this
  investigation: use Farm Bench.
- If TikTok is ever opened, close it when the run ends and check: `timeout 60 xcrun devicectl device info
  processes --device 00008030-00096C380238802E | grep -c TikTok.app` (always put a `timeout` on devicectl: it
  can hang).
- devicectl "Failed to allocate RSD device": `pkill CoreDeviceService`.
- CoreDevice screenshots need the Developer Disk Image (lost on every phone reboot):
  `~/.local/share/uv/tools/pymobiledevice3/bin/pymobiledevice3 mounter auto-mount --udid 00008030-00096C380238802E`.
- The phone auto-locks, and a mouse can't unlock it. If a launch says "could not be unlocked", ask the user to
  unlock it.
- No purchases, posts, follows, or account / settings changes without asking.
