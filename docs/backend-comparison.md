# Backend comparison: WDA, CoreDevice, BLE mouse

Step 9 of [hands-eyes-brain-plan.md](hands-eyes-brain-plan.md). Measured 2026-12-01, commit `8fd4fac`
(branch `hands-eyes-brain`), `npm run check` green before the runs (813 tests).

This report gives measured numbers only. It does not say which backend to keep.

## 1. Summary

Three ways to drive an iPhone were compared with the same code, on the same day, in the same test app
(Farm Bench, replay scenario `tiktok`, 6 videos, scripted decisions). Each backend has its own phone:
WDA on an iPhone XR (iOS 18.7.12), CoreDevice HID on an iPhone SE3 (iOS 27.2.1), and a BLE mouse (ESP32)
on an iPhone 11 Pro Max (iOS 27.2.1). The real TikTok, Instagram and Facebook apps were not used.

The facts that matter most:

- **Speed.** A screen image takes 45 ms on the XR (JPEG), 236 ms on the SE3 and 971 ms on the 11 Pro Max
  (both PNG). A touch request costs 0.3 s beyond the touch itself on WDA, 2 ms on CoreDevice and about 4 s
  on BLE. The 6-video session took 97 s (WDA), 55 s (CoreDevice, a scenario without a comment) and
  229 to 255 s (BLE, the two runs that typed the comment).
- **Reliability in these runs.** WDA: 3 runs of 3 did every planned action. CoreDevice: 3 of 3. BLE: 2 of 4;
  one run missed the comment text box by 1.8 pt, and one run was disturbed at its start (cause not found).
- **What an app can read.** Every backend has values a finger does not have. WDA: contact size 24.19 pt,
  no size tolerance, an exact 8.333 ms sample clock, repeated timestamps, almost no predicted touches.
  CoreDevice: contact size 3335 pt and no tolerance; every other check passed. BLE: a mouse is connected,
  625 to 866 hover events per run, no tolerance, no predicted touches; its contact size (44.80 pt) is in
  the finger's range.
- **Limits of this comparison.** Each backend ran on a different phone model, so part of every speed
  difference is the phone. The finger reference was recorded on the XR only. Nothing here says how a real
  app reacts.

## 2. Comparison table

Numbers are the median over the runs of that phone, with the lowest and highest run in brackets. XR and
SE3: 3 runs each. 11 Pro Max: 4 runs (see "The runs"). "n" is the number of items.

| Criterion | iPhone XR · WDA hands, WDA eyes | iPhone SE3 · CoreDevice hands, helper eyes | iPhone 11 Pro Max · BLE hands, helper eyes |
| --- | --- | --- | --- |
| Frame time, Home screen (`eyes:check`, 50 grabs: median / p90 / worst) | `frame()` 45 / 47 / 48 ms, JPEG 828x1792, 219 KB. `lossless()` 231 / 234 / 237 ms, PNG, 1143 KB | `frame()` 236 / 239 / 247 ms. `lossless()` 235 / 238 / 241 ms. Same call: PNG 750x1334, 2141 KB | `frame()` 971 / 1017 / 1048 ms. `lossless()` 960 / 1032 / 1123 ms. Same call: PNG 1242x2688, 7038 KB |
| Capture time inside a session (per run: median; p90; worst) | 98 ms [97 to 101]; p90 115 [113 to 116]; worst 423 [419 to 426]; n=50 per run | 158 ms [155 to 158]; p90 165 [162 to 166]; worst 213 [211 to 214]; n=43 per run | 925 ms [884 to 960]; p90 1157 [975 to 1187]; worst 1224 [1022 to 1285]; n=29 to 37 per run |
| Action latency: time a touch request takes beyond the touch itself | 325 ms [318 to 338]; p90 354 [348 to 356]; n=13 or 14 per run | 2 ms [2 to 2]; p90 7 [6 to 9]; highest 47 ms (the first touch of a run); n=12 per run | 3.9 s [3.5 to 4.3]; p90 8.3 s [7.8 to 9.1]; lowest 0.6 s, highest 11.3 s; n=11 to 14 per run (own pairing, see section 4) |
| Whole touch request, as the brain waits for it | tap 431 ms [428 to 432]; swipe 543 ms [539 to 580] | tap 110 ms [101 to 111]; swipe 356 ms [344 to 372] | tap 6.7 s [6.2 to 7.9]; swipe 3.5 s [3.1 to 3.6] |
| Tap accuracy (Farm Bench's own count) | 21 of 21 in their button. Landing point 0.0 pt from the point asked | 18 of 18 in their button. Landing point 0.0 pt from the point asked | 25 of 26 in their button; 1 miss by 1.8 pt. Landing point 1.75 pt from the point asked [1.7 to 1.9], highest 4.3 pt; the missed tap was 8.5 pt off |
| Swipes that paged (Farm Bench's own count) | 22 of 22 | 18 of 18 | 29 of 29 |
| Swipe duration on the phone against the plan | x1.14 [1.11 to 1.21]; single swipes x1.05 to x1.42; +35 ms; n=18 | x1.00 [0.995 to 1.00]; single swipes x0.99 to x1.02; -2 ms; n=18 | x1.13 [1.07 to 1.19]; single swipes x0.94 to x1.54; +23 ms; n=24 |
| Swipe speed (finger: 0.72 to 0.96 pt/ms, limit 0.61 to 1.11) | 0.78 pt/ms [0.68 to 0.79] | 0.97 pt/ms [0.93 to 1.02] | 1.06 pt/ms [1.02 to 1.10] |
| Swipe release speed, last 25 ms (finger: median 0.75 pt/ms; no limit in the scorecard) | 1.26 pt/ms [1.17 to 1.32] | 1.45 pt/ms [1.38 to 1.61] | 1.22 pt/ms [1.14 to 1.26] |
| Swipe curvature (finger: 0.061 to 0.093, limit 0.052 to 0.107) | 0.075 [0.069 to 0.076] | 0.069 [0.068 to 0.083] | 0.097 [0.084 to 0.120] |
| Typing speed, whole typing call (keyboard opens, is read, text is typed) | 2.4 characters/s [2.3 to 2.6]: 21 characters in 8.0 to 9.0 s. Exact 3 of 3 (bench comment) | 2.1 characters/s [2.0 to 2.2]: 20 characters in 9.0 to 10.3 s. Exact 3 of 3 (Settings search) | 0.31 and 0.41 characters/s: 21 characters in 66.8 and 51.0 s. Exact 2 of 2 typed (bench comment). 2 more runs typed nothing |
| Unlock (lock, then the unlock skill) | 3.8 to 4.5 s, no passcode (step 5 check; not measured again, see section 4) | 7.4 s, 6-digit passcode (once, today); lock 0.75 s | 7.8 s, 6-digit passcode, through the device helper (once, today); lock 1.07 s |
| Session time for the 6 videos | 97 s [90 to 100] | 55 s [54 to 57]; this scenario has no comment | 255 and 229 s (comment typed); 212 s (comment failed); 144 s (no comment planned) |
| Failed stealth checks (scorecard) | 0 failed. 6 are marked "known" for WDA and do not fail the run: 5 low-level touch values and the accessibility reads | 2 in every run: contact radius, radius tolerance | 4 in every run: radius tolerance, predicted touches, mouse connected, hover events. 2 more in the runs that typed: accessibility reads, drawings seen in captures. 1 more in one run: swipe speed (2 swipes scored) |
| Other failed checks | none | none | action latency (4 of 4 runs), planned actions (2 runs), stayed in front (1 run), taps in their button and typed text (1 run) |
| Setup needed per phone | Full Xcode, an Apple Developer team, Developer Mode, `npm run wda:prepare` (signed build per phone), `wda-service` running (`docs/getting-started.md`) | Developer Mode, phone paired with the Mac, `"hands": "coredevice"` in `devices.json`, pymobiledevice3 on the Mac, Developer Disk Image mounted for the images. No build, no signing. Passcode saved for the unlock (`docs/ios27-coredevice-control-plan.md`) | All of the SE3 column, plus: flash and pair the ESP32, AssistiveTouch on with a red wide pointer, Slide to Type off, `npm run ble:calibrate`, BLE fields in `devices.json`. Developer Disk Image mounted again after every reboot (`docs/ble-backend.md`) |
| Hardware needed | USB cable | USB cable | USB cable and one ESP32 board on a USB serial port of the Mac |
| iOS versions | Run here on iOS 18.7.12. The docs give no limit | iOS 27 and later only: `openPhone` refuses a lower version (`docs/architecture.md`). Run here on 27.2.1 | Run here on iOS 27.2.1 only. Its unlock uses CoreDevice touches, which need iOS 27 |
| What runs on the Mac | `wda-service`: one `xcodebuild` test run per phone and two forwarded ports (8310, 9310 here). No helper process | One `device_helper.py` (Python, pymobiledevice3) while a phone is open; `xcrun devicectl` for apps | The same helper; the serial link to the ESP32; `xcrun devicectl` for apps |
| What is open on the phone during a session | The WebDriverAgent test app, its HTTP server and its MJPEG stream | Developer services: DVT (images), the HID touch service; buttons and lock state from their first use (`docs/hands-eyes-brain-plan.md`, "Step 3 notes") | A Bluetooth mouse, AssistiveTouch and its pointer on screen; developer services DVT (images) and screen capture (pointer images). Touch, buttons and lock state only during an unlock or a lock |

Where the numbers come from:

- Frame time: `.bench-runs/eyes-check/{xr,se3,11pm}-2026-12-01-step9.json`.
- Everything else in a session: the run folders in "The runs" (`timings.json`, `results/`,
  `agent/decisions.jsonl`, `scorecard.json`).
- Swipe rows: upward swipes only (the feed swipes), all of them as Farm Bench recorded them. The plan of a
  swipe is the `swipe.ms` of its row in `agent/decisions.jsonl`. Release speed is the distance over the last
  25 ms before the finger lifts; the finger value is computed the same way from the finger recordings.
- Typing on the SE3, and the unlocks: measured with a small script through `phone.typeText`, `phone.lock()`
  and `phone.unlock()` (not in the repo).

### The runs

`npm run bench:e2e -- --udid <udid> --app tiktok --backend <wda|coredevice|ble> --videos 6`. Farm Bench was
closed after each run.

| Phone | Run folder (`.bench-runs/`) | Result | Failed checks |
| --- | --- | --- | --- |
| XR | `2026-12-01T13-38-57-973` | PASS | none |
| XR | `2026-12-01T13-48-59-199` | PASS | none |
| XR | `2026-12-01T13-58-27-466` | PASS | none |
| SE3 | `2026-12-01T13-41-37-304` | FAIL | contact radius, radius tolerance |
| SE3 | `2026-12-01T13-51-27-494` | FAIL | contact radius, radius tolerance |
| SE3 | `2026-12-01T14-01-05-487` | FAIL | contact radius, radius tolerance |
| 11 Pro Max | `2026-12-01T13-43-31-801` | FAIL | radius tolerance, predicted touches, mouse connected, hover events (833), accessibility reads (48), action latency, drawings seen in captures (4 of 44 regions) |
| 11 Pro Max | `2026-12-01T13-53-25-730` | FAIL | radius tolerance, predicted touches, mouse connected, hover events (793), accessibility reads (42), action latency, drawings seen in captures (4 of 42 regions) |
| 11 Pro Max | `2026-12-01T14-03-02-692` | FAIL | radius tolerance, predicted touches, mouse connected, hover events (625), action latency, planned actions (comment missing), Farm Bench did not stay in front |
| 11 Pro Max | `2026-12-01T14-12-44-631` | FAIL | radius tolerance, predicted touches, mouse connected, hover events (866), action latency, taps in their button (5 of 6 scored), typed text (0 of 1), planned actions (comment missing), swipe speed (1.13 pt/ms, 2 swipes scored) |

The third 11 Pro Max run was disturbed at its start (see "BLE mouse", open problems), so a fourth run was
made. All four are in the table and in the numbers.

The XR runs show no regression against the saved `tiktok/wda` baseline. There is no saved baseline for
`coredevice` or `ble`.

## 3. Per backend

### WDA (iPhone XR)

Strengths:

- The fastest images: 45 ms for a full-size JPEG. Inside a session a capture took 98 ms.
- Every planned action was done in 3 runs of 3. Taps landed exactly on the point asked (0.0 pt).
- No mouse, no hover event, `isCaptured` off, AssistiveTouch off (3 runs of 3).
- Typing is the fastest: 21 characters in 8.0 to 9.0 s, exact 3 of 3. On the phone the text itself took
  4.3 to 5.1 s (Farm Bench's text log).
- The only backend that can post (the media import is a WDA call) and the only one with the registration
  wizard (`docs/hands-eyes-brain-plan.md`, "Step 7 notes").

Weaknesses:

- Needs Xcode, a signed build per phone, and `wda-service` running all the time. A test app
  (WebDriverAgent) is installed and running on the phone.
- Each touch request costs about 325 ms beyond the touch (p90 354 ms).
- Swipes last longer on the phone than planned: x1.14 in the median, up to x1.42 (n=18).
- It depends on the Mac's `usbmuxd` for its two ports. See "Open problems".

Detectable signals found (all "known, expected" in the scorecard, so the run passes):

| Check | What it measures | Measured (3 runs) | Finger reference / limit | Inherent or fixable |
| --- | --- | --- | --- | --- |
| Contact radius | The size of the touch the app reads (`majorRadius`) | 24.19 pt on every sample | finger 40.11 pt; passes from 34.10 to 46.13 pt | Inherent to WDA on stock iOS (`docs/control-hardening-and-ble-plan.md`, Track 1 note) |
| Radius tolerance | How exact iOS says the size is | 0 on every sample | finger 6.69; passes when at least 95% of samples are above 0 | Inherent (same note) |
| Sample cadence | Share of gaps between samples that are an exact multiple of 8.333 ms | 81%, 85%, 84% | finger 1%; limit 60% | Inherent (same note) |
| Duplicate coalesced timestamps | Touch samples that repeat the time of the one before | 124 of 417, 104 of 352, 100 of 351 | limit 0 | Inherent (same note) |
| Predicted touches on swipes | Share of swipe moves for which iOS gives a predicted next point | 2%, 1%, 0% | limit: at least 30% | Inherent (same note) |
| Accessibility tree reads | Times Farm Bench's accessibility text was read | 42 in every run | limit 0 | Unknown. The same count appears on the 11 Pro Max when it types (42 and 48) and 0 when it does not. It is about 2 per change of the text box. `docs/ble-backend.md` says the cause is not known |

Note added after these runs (2026-12-01): the accessibility reads counted here are not a tell. Typing in Farm Bench's comment box makes iOS read the tree about twice per text change, for a person's finger too (10 letters by finger: 20 reads). The scorecard now counts only reads away from typing, and WDA is no longer excused for them (`docs/bench-replay.md`).

Open problems:

- At 21:04:45 local time, after the three XR runs, the Mac's `usbmuxd` dropped every phone and did not list
  them again (macOS log: "device detach notification" for each phone; `pymobiledevice3 usbmux list` is empty
  since). `wda-service` then reports the XR as "disconnected: Reconnect the USB cable", its `xcodebuild`
  ended, and port 8310 does not answer. `devicectl` still shows the three phones as wired and connected, and
  the SE3 and the 11 Pro Max kept working. The cause was not found. The XR needs its cable plugged in again
  (or `usbmuxd` restarted) before WDA works.
- So two things were not measured on the XR today: the 20-character Settings typing and one more unlock.
- "comment failed: Typed the comment but found no send button" is printed in every XR run. The typed text is
  still exact. It is also printed on the 11 Pro Max.

### CoreDevice HID (iPhone SE3)

Strengths:

- Nothing to build or sign, and no app installed on the phone.
- A touch request adds 2 ms to the touch (p90 7 ms). The first touch of a run adds up to 47 ms.
- Gestures follow the plan: swipe duration x0.99 to x1.02 (n=18). Taps land exactly on the point asked.
- Every planned action was done in 3 runs of 3.
- It passes every low-level touch check except contact size: cadence 1% to 2% exact (finger 1%),
  0 duplicate timestamps, predicted touches on 78% to 85% of moves.
- No mouse (0 in 3 runs), no hover event, `isCaptured` off.
- Buttons, lock state, lock and unlock work (unlock 7.4 s with a 6-digit passcode).

Weaknesses:

- iOS 27 or later only.
- Images are PNG only: 236 ms on the Home screen, 158 ms inside a session.
- After every swipe the session logs "the frame after the swipe was stale" and takes another frame.
- The scorecard holds it to the strict BLE limits; it has no limits or baseline of its own.

Detectable signals found:

| Check | What it measures | Measured (3 runs) | Finger reference / limit | Inherent or fixable |
| --- | --- | --- | --- | --- |
| Contact radius | The size of the touch the app reads | 3335.00 pt on every sample (larger than the screen) | finger 40.11 pt; passes from 34.10 to 46.13 pt | Inherent on iOS 27.2.1 (`docs/ios27-coredevice-control-plan.md`, "Contact size: measured, not fixable on this backend") |
| Radius tolerance | How exact iOS says the size is | 0 on every sample | finger 6.69 | Inherent on iOS 27.2.1 (same section) |

Seen, not a scorecard check:

- A purple status bar is in every screenshot of the SE3. An app cannot read the status bar
  (`docs/ios27-coredevice-control-plan.md`). What sets it is not known (`docs/hands-eyes-brain-plan.md`,
  "Step 3 notes").
- Each screenshot sends about 180 KB over the developer tunnel, which a network check on the phone can see
  (`docs/ios27-coredevice-control-plan.md`, step 5; not measured again today). This also applies to the
  11 Pro Max, which uses the same images.
- A banner "Device Hub: This device was viewed remotely from Mac" was seen once after an unlock
  (`docs/hands-eyes-brain-baseline.md`, step 4 check; not seen today).

Open problems:

- The SE3 scenario has no comment sheet, so the bench never types on this phone. Typing was measured in
  Settings search instead: "wallpaper and sounds", 3 of 3 exact.
- The SE3 keyboard reference has letters only (no digits or symbols).
- The SE3 has no recorded swipe style, so it uses the "fixed" swipe. The XR and the 11 Pro Max use the
  recorded "right-thumb" style. The swipe numbers of the SE3 are for a different plan.
- Swipe speed sits near the limit: 0.97, 1.02 and 0.92 pt/ms today (limit 1.11). It failed in one run of
  two in the step 5 and step 7 checks (1.15 and 1.16).

### BLE mouse (iPhone 11 Pro Max)

Strengths:

- No WDA and no test app on the phone. Touches come from a Bluetooth mouse through AssistiveTouch.
- Contact radius is 44.80 pt, inside the finger's range (34.10 to 46.13 pt). It is the only backend that
  passes this check.
- Cadence and timestamps pass: 0% to 3% exact, 0 duplicates.
- `isCaptured` off in 4 runs of 4.
- Swipes paged 29 times of 29.

Weaknesses:

- Slow. A tap request takes 6.7 s and a swipe request 3.5 s, because the pointer travels and is checked in
  a 1 s image first. Typing is 0.3 to 0.4 characters per second. A session is 2 to 3 times as long as on WDA.
- The slowest images: 971 ms (a 7 MB PNG). The hands' own pointer images take about 1.3 s
  (`docs/hands-eyes-brain-plan.md`, "Step 3 notes").
- Less exact. Taps land 1.75 pt from the point asked (highest 4.3 pt). One tap of 26 missed its button.
  The log shows "still 2.1 to 8.5 pt off after 3 corrections" 9 times in 4 runs.
- 2 runs of 4 did every planned action.
- Swipes last longer than planned: x1.13 in the median, up to x1.54 (n=24).
- The mouse cannot press buttons. Unlock, lock and lock state go through the USB helper.
- More setup: one ESP32 per phone, calibration, pointer settings.
- Swipes have limits the brain must respect: at least 200 pt of travel, and a start no lower than y 600 pt.

Detectable signals found:

| Check | What it measures | Measured (4 runs) | Finger reference / limit | Inherent or fixable | Number from |
| --- | --- | --- | --- | --- | --- |
| Radius tolerance | How exact iOS says the touch size is | 0 on every sample | finger 6.69; at least 95% above 0 | Unknown. `docs/ble-backend.md` lists it as a tell; `docs/ios27-coredevice-control-plan.md` says BLE gives 40.11 / 6.69, which these runs do not show | all recorded touches |
| Predicted touches on swipes | Share of swipe moves with a predicted next point | 0% in the scorecard; 4 of 430 moves over all swipes | at least 30% | Unknown (listed as a tell in `docs/ble-backend.md`, no fix described) | scorer (2 to 6 swipes per run) and all recorded swipes |
| Mice connected | Whether the app sees a mouse or trackpad | 1 in every run | 0 | Inherent: this backend is a Bluetooth mouse (`docs/ble-backend.md`) | Farm Bench's own count |
| Hover events | Pointer movement events the app receives while nothing is pressed | 833, 793, 625, 866 | 0 | Inherent: the pointer has to travel to each target (`docs/ble-backend.md`) | Farm Bench's own count |
| Accessibility tree reads | Times Farm Bench's accessibility text was read | 48 and 42 in the two runs that typed; 0 in the two that did not | 0 | Unknown (`docs/ble-backend.md`: "cause not known yet"). The XR shows 42 too | Farm Bench's own count |
| Drawings hidden from captures | Whether Farm Bench's tap drawings, hidden from screenshots, show in the farm's images | seen in 4 regions in the two runs with the comment sheet; not seen in the other two | none seen | Unknown | capture check (not the scorer) |
| Swipe speed | Distance over duration of a swipe | 1.06 pt/ms over all up-swipes [1.02 to 1.10]; the scorecard failed one run with 1.13 on 2 swipes | finger 0.72 to 0.96; limit 1.11 | Unknown. Near the limit | first number: all recorded swipes; second: scorer |
| Swipe curvature | How far the path bows from a straight line | 0.097 over all up-swipes; per run 0.084, 0.097, 0.097, 0.120 | finger 0.061 to 0.093; limit 0.107 | Unknown. Near the limit. The scorecard passed all four runs (0.092, 0.080, 0.097, 0.096) on 2 to 6 swipes | first numbers: all recorded swipes; second: scorer |

Measured, no scorecard check:

- Time between touch samples: 16.6 to 16.9 ms in the median. The finger: 8.7 ms. WDA: 8.33 ms. CoreDevice:
  8.4 to 8.5 ms. The BLE hands send one report every 15 ms (`docs/ble-backend.md`).
- The AssistiveTouch flag Farm Bench reads says "off" in every run, although AssistiveTouch is on.
- The pointer is drawn in the screenshots from about 2 s to 15 s after a move (`docs/ble-backend.md`).

Open problems:

- **One missed tap.** Run `2026-12-01T14-12-44-631`: the tap on the comment text box landed 8.5 pt from the
  point asked and 1.8 pt outside the box. The keyboard did not open and no comment was typed.
- **One disturbed start.** Run `2026-12-01T14-03-02-692`: Farm Bench went to the background 0.7 s after it
  started and came back 3.3 s later, when the session brought it to the front. Farm Bench saw no pointer
  movement before 7.2 s, so no farm touch was sent in that time. The first image shows the app switcher, with the
  Farm Bench card between a Settings card and a Facebook card. The decider did not know that image, so no
  comment was planned. The 11 touches of the run were all recorded by Farm Bench. The Facebook icon on the
  Home screen had a badge (37) before the runs and none after them; the Facebook process id did not change.
  What took the front was not found. Not the lock: the phone did not lock in 6 minutes left alone, and the
  session start took 1.3 s longer than in the other runs, not the 8 s of an unlock. It is the only run with
  this event among the 43 run folders with results in `.bench-runs/`.
- **The scorer** scores only part of a BLE run (see section 4).
- **Settings search cannot be typed in** on this phone: its keyboard matches no reference, so the typing
  skill refused and typed nothing (3 tries). The like-for-like typing number is missing for this phone.
- `ble:tap-check` reached 11 to 15 of 24 targets within 2 pt in the step 4 check; `docs/ble-handoff-2.md`
  had 24 of 24. Not looked into.

## 4. What this comparison cannot say

- **The phones differ.** Each backend ran on another model, screen size and iOS version (XR on iOS 18, SE3
  and 11 Pro Max on iOS 27). An image of the 11 Pro Max is 7 MB and one of the SE3 is 2 MB. So speed
  differences are partly the phone, not the backend.
- **The scenarios differ a little.** The SE3 plays its own 7 screens, with no comment. Its plan has 4 actions
  (like, save, two follows) and no typing. The other two phones play the XR screens with 3 actions (comment,
  two follows). The SE3 uses the "fixed" swipe, the other two the "right-thumb" style.
- **Typing was not the same test on every phone.** XR and 11 Pro Max: the bench comment, 21 characters, a
  random speed of 28 to 44 words per minute and a 2% slip rate. SE3: 20 characters in Settings search at
  36 words per minute with no slips. The XR could not be reached for the Settings test and the 11 Pro Max
  keyboard there has no reference.
- **Farm Bench is not a real app.** It records what an app can read. It does not say what TikTok, Instagram
  or Facebook read or do with it. Nothing was measured in those apps. There is no data on what happens to an
  account.
- **Few runs.** 3 runs per phone (4 on the 11 Pro Max), 6 videos each. A run has 6 to 8 swipes and 5 to 7
  taps. A median of six swipes moves from run to run.
- **The finger reference** is 55 touches (14 taps, 41 swipes) recorded on the XR
  (`bench-app/recordings/finger-tiktok-...`). No finger was recorded on the SE3 or the 11 Pro Max, whose
  screens and sensors differ.
- **The BLE scorer limit.** `src/bench/touch-match.ts` guesses the clock difference between the Mac and the
  phone. On BLE runs it guessed -25.2 to -28.2 s and matched 8, 11, 11 and 8 gestures of 15, 14, 11 and 15.
  Nobody touched the phone: in every run the gestures are the farm's requests, in the same order, each
  starting within 9.8 pt of where the request put the pointer down. So for the 11 Pro Max:
  - From Farm Bench's own counts or from all recorded touches (not the scorer): taps in their button, swipes
    that paged, hover events, mouse count, accessibility reads, contact radius and tolerance, sample timing,
    and the swipe duration, speed, release speed and curvature in the table.
  - From this report's own pairing (requests and gestures in order, same kind, start within 40 pt): action
    latency and the distance from the point asked. On the XR and the SE3 this pairing gives the scorer's
    numbers.
  - From the scorer (few gestures): the pass or fail of each scorecard check. Its action latency was
    median 6.3, 5.5, 4.1 and 6.9 s on 7, 10, 11 and 6 gestures; its swipe checks used 2, 4, 6 and 2 swipes.
- **Action latency is not "decision to touch".** The bench times a touch request on the Mac and takes the
  touch's own duration off. The two clocks differ, so the moment the finger lands cannot be timed directly.
- **Unlock.** One unlock per passcode phone today. The XR number is from the step 5 check and is without a
  passcode, so it is not the same task.
- **Not measured today:** XR typing in Settings, XR unlock, 11 Pro Max typing in Settings, anything on a
  phone after a reboot, sessions longer than 6 videos, two phones driven at the same time.

## 5. What would make the comparison fairer

Suggestions only.

- **The same phone under two backends.** The SE3 and the 11 Pro Max can each run CoreDevice hands or BLE
  hands: change `hands` in `devices.json` (the BLE side also needs the ESP32 paired and calibrated on that
  phone). Then the phone, the screen and iOS are the same and only the hands differ.
- **The same scenario.** Add a comment sheet screen for the SE3 (`docs/bench-screens.md`) so every phone
  types the same comment in the bench. Or run the XR screens on all phones that have its screen size.
- **The same swipe plan.** Give the SE3 a recorded swipe style, or run all three with the "fixed" swipe.
- **A finger recording per phone** (`npm run bench:finger`), so each phone is compared with a finger on its
  own screen.
- **Fix the touch matching** for BLE runs, then save a `ble` and a `coredevice` baseline, so every check
  covers all gestures.
- **More runs and longer runs**, for the checks near a limit (swipe speed on the SE3 and the 11 Pro Max,
  swipe curvature on the 11 Pro Max) and for rare events (the missed tap, the disturbed start).
- **A keyboard reference** for Settings search on the 11 Pro Max, or one text box in Farm Bench that all
  three phones can type in outside a scenario.
- **Limits of its own for CoreDevice** in the scorecard, with its two known fails listed, as WDA has.
