# Hands / eyes / brain: baseline before the refactor

> Note (2026-12-01): history. File and class names here are from that time. Since then the control classes
> (`WdaRemoteControl`, `CoreDeviceRemoteControl`, `BleRemoteControl`, `PhoneControl`, the `phoneControlFor`
> factory) were replaced by `Phone`, hands and eyes, and files moved. See "Hands, eyes, brain" in
> `docs/architecture.md`.

Date: 2026-12-01. Code measured: commit `b6cfa54` (branch `hands-eyes-brain`, step 1 done, no
behaviour change yet), plus the measuring tool itself, for the SE3. The XR and the 11 Pro Max were
measured at `97595f5` (the same code plus the tool) and again at `6f4c85a` (step 2).

This is step 0 of [hands-eyes-brain-plan.md](hands-eyes-brain-plan.md). Later steps (2, 3 and 9)
compare their numbers with the ones here. Only measured numbers are written down.

## How it is measured

**Screen capture** (`npm run eyes:check`, `src/devices/eyes-check.ts`):

```sh
npm run eyes:check -- --udid <udid> --count 50 [--only frame|lossless] [--json <file>]
```

- `frame` is `captureScreen` (the fast path the agent uses). `lossless` is `getLosslessScreenshot`.
- Per method: 2 warm-up grabs (shown apart; the first one opens helpers and tunnels), then 50
  grabs back to back. Times are in ms, for the grab only.
- The tool only takes screenshots and reads the lock state. It does not tap, unlock or open an app.
- The image on the screen changes the result for PNG sources (a black screen is a tiny file and
  grabs much faster). The "Size range" column shows whether the screen changed during a run.
  Measure with the screen on.

**End-to-end** (`npm run bench:e2e`): one Farm Bench run with scripted decisions (free, no model
call, no social app). Run folders are in `.bench-runs/<time>/` (`scorecard.json`, `report.html`).

## iPhone SE3 (CoreDevice, iOS 27)

udid `00008110-0004189901FB801E`, `controlBackend: "coredevice"`.

### Screen capture

The phone was **locked** for every run below (see "End-to-end"), so the screen shown is the lock
screen, not an app. On this backend `frame` and `lossless` are the same call (a DVT PNG).

Screen on, lock screen with its wallpaper (50 grabs per method, one method per run):

| Method | Grabs | Median (ms) | p90 (ms) | Worst (ms) | Format | Pixels | Median size (KB) | Size range (KB) | Warm-up grabs (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| frame | 50 | 310 | 318 | 331 | png | 750x1334 | 2504 | 2504-2505 | 368, 339 |
| lossless | 50 | 312 | 318 | 323 | png | 750x1334 | 2504 | 2504-2504 | 350, 330 |

The lock screen goes dark after about 8 to 17 s, less than one 50-grab run. For these two runs a
second process pressed Home every 3 s to keep it on (a second helper process on the same phone
while the grabs ran). Runs without it gave the same times for the grabs taken while the screen
was on (about 300 to 320 ms), then dropped to the black-screen times.

Screen off (black image), both methods in one run:

| Method | Grabs | Median (ms) | p90 (ms) | Worst (ms) | Format | Pixels | Median size (KB) | Warm-up grabs (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| frame | 50 | 46 | 48 | 49 | png | 750x1334 | 13 | 1129, 46 |
| lossless | 50 | 47 | 48 | 49 | png | 750x1334 | 13 | 45, 47 |

The first grab of a process took 1129 ms here (helper and tunnel start); in the screen-on runs it
took 350 to 370 ms.

Files: `.bench-runs/eyes-check/se3-2026-12-01-lit-frame.json`,
`.bench-runs/eyes-check/se3-2026-12-01-lit-lossless.json`, `.bench-runs/eyes-check/se3-2026-12-01.json`
(not in git).

### End-to-end (Farm Bench)

**Not measured.** Farm Bench (`com.example.farmbench`) is installed on the SE3, the scenario was
built (7 SE3 screens, 6 videos) and pushed, but the launch failed: the phone was locked, and
`bench:e2e` launches the app before it unlocks. The phone has a passcode, and the SE3 entry in
`devices.json` has no `passcode`, so the farm could not unlock it ("Device is still locked after
swiping up").

To measure (after saving the SE3 passcode on its device page, or unlocking it by hand first):

```sh
npm run bench:e2e -- --udid 00008110-0004189901FB801E --app tiktok --backend coredevice
```

Then, with the phone still unlocked and an app screen showing, measure the screen capture again
(the lock-screen numbers above are not an app screen):

```sh
npm run eyes:check -- --udid 00008110-0004189901FB801E --count 50 --json .bench-runs/eyes-check/se3-unlocked.json
```

To write here once it has run: gesture duration against plan, failed checks, the run folder.

## iPhone XR (WDA, iOS 18)

udid `00008020-00012DD93CD9002E`, WDA 8.9.1 on port 8310 (identity check passed), iOS 18.7.12.
Measured 2026-12-01. The phone has no passcode. It was asleep on the lock screen at the start; the
bench run woke it, and the captures below were taken after it, unlocked.

### Screen capture

Screen on, **Home screen** (first page, the same picture for all runs: the size range is one value).
One run per commit, both methods in a run, 50 grabs per method.

Baseline, commit `97595f5` (before step 2):

| Method | Grabs | Median (ms) | p90 (ms) | Worst (ms) | Format | Pixels | Median size (KB) | Size range (KB) | Warm-up grabs (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| frame | 50 | 46 | 47 | 48 | jpg | 828x1792 | 219 | 219-219 | 952, 119 |
| lossless | 50 | 391 | 394 | 403 | png | 828x1792 | 2754 | 2754-2754 | 430, 410 |

Step 2 check, commit `6f4c85a`:

| Method | Grabs | Median (ms) | p90 (ms) | Worst (ms) | Format | Pixels | Median size (KB) | Size range (KB) | Warm-up grabs (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| frame | 50 | 45 | 47 | 55 | jpg | 828x1792 | 219 | 219-219 | 957, 108 |
| lossless | 50 | 390 | 397 | 408 | png | 828x1792 | 2754 | 2754-2754 | 435, 406 |

Result: the same. `frame()` is a full-size JPEG from the MJPEG stream (828x1792, the size of the
lossless PNG). `lossless()` is a PNG.

**Which source `lossless()` uses.** DVT, at both commits: pymobiledevice3 is installed, no warning was
printed, and the PNG is 2754 KB. A WDA `/screenshot` of the same screen is 1143 KB. Checked at
`6f4c85a` by taking the DVT helper away (10 grabs each, same Home screen):

| Case | Median (ms) | p90 (ms) | Worst (ms) | Format | Pixels | Median size (KB) | Warning |
| --- | --- | --- | --- | --- | --- | --- | --- |
| DVT helper fails at start (`PYMOBILEDEVICE3_PYTHON=/usr/bin/false`) | 245 | 251 | 253 | png | 828x1792 | 1143 | one: "DVT screenshot failed: ...; using /screenshot for this capture" |
| DVT helper not installed (`PYMOBILEDEVICE3_PYTHON=/nonexistent/python`) | 241 | 243 | 244 | png | 828x1792 | 1143 | none |

So the new fallback works, and it warns once. For the open point "XR lossless source": on this
screen WDA `/screenshot` took 241 to 245 ms and DVT took 390 ms.

**Last frame.** `.wda/last-frame/00008020-00012DD93CD9002E.*` was updated by the run at `6f4c85a`
(file time 16:58:33, the end of the run; a `.png` because `lossless` ran last; the old `.jpg` of
2026-11-30 was replaced).

Note for a run from another folder (a git worktree): `eyes:check` looks for the service socket in
`.wda/wda-service.sock` of the current folder. A long folder path fails with "the WDA service is not
answering (connect ENOENT ...)". Set `WDA_SERVICE_SOCKET=<repo>/.wda/wda-service.sock`.

Files: `.bench-runs/eyes-check/xr-2026-12-01-baseline-97595f5.json`,
`.bench-runs/eyes-check/xr-2026-12-01-step2-6f4c85a.json` (not in git).

### End-to-end (Farm Bench)

Measured at `6f4c85a` only. 6 videos, scripted decisions, through WDA:

```sh
npm run bench:e2e -- --udid 00008020-00012DD93CD9002E --app tiktok --backend wda --videos 6
```

**PASS**, no regression against the saved `tiktok/wda` baseline (run `2026-11-30T13-50-06-812`).
Run folder: `.bench-runs/2026-12-01T09-55-14-910/`.

| Check | Result |
| --- | --- |
| Gestures recorded, all from the farm | 15 of 15 |
| Taps in their button | 7/7, worst miss 0.0 pt |
| Swipes that paged | 8/8 |
| Typed text exact | 1/1 |
| Planned actions done | 3/3 (like and save not possible with 6 videos) |
| Capture time in the session | median 97 ms, p90 114 ms, worst 1123 ms (50 captures) |
| Action time beyond the touch | median 315 ms, p90 352 ms (14 actions) |
| Tap down time | median 108 ms |
| Swipe speed | median 1.00 pt/ms |
| Tap drawings hidden from captures | yes (0 of 42 regions) |
| Offline suite | 63/63 |

The session log says "comment failed: Typed the comment but found no send button; it was not posted".
The typed text is still exact and the run passes. The 11 Pro Max shows the same line at both commits.

## iPhone 11 Pro Max (BLE, iOS 27)

udid `00008030-00096C380238802E`, iOS 27.2.1, `controlBackend: "ble"`, ESP32 mouse on
`/dev/cu.usbserial-0001` (`ble:ping`: connected, encrypted, ready). Measured 2026-12-01. The phone
was **unlocked** on the Home screen for all of it (unlocked by hand before; it did not lock).
Developer Disk Image already mounted. `eyes:check` prints "phone locked: unknown" on this backend
(BLE hands cannot read the lock state).

### Screen capture

Screen on, **Home screen** (the page with the app icons, same picture for both runs). On this backend
`frame` and `lossless` are the same call (a DVT PNG). 50 grabs per method.

Baseline, commit `97595f5` (before step 2):

| Method | Grabs | Median (ms) | p90 (ms) | Worst (ms) | Format | Pixels | Median size (KB) | Size range (KB) | Warm-up grabs (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| frame | 50 | 939 | 948 | 957 | png | 1242x2688 | 7031 | 7031-7031 | 1491, 970 |
| lossless | 50 | 958 | 1001 | 1005 | png | 1242x2688 | 7030 | 7030-7030 | 938, 935 |

Step 2 check, commit `6f4c85a`:

| Method | Grabs | Median (ms) | p90 (ms) | Worst (ms) | Format | Pixels | Median size (KB) | Size range (KB) | Warm-up grabs (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| frame | 50 | 969 | 998 | 1008 | png | 1242x2688 | 7030 | 7029-7030 | 1653, 1008 |
| lossless | 50 | 953 | 959 | 997 | png | 1242x2688 | 7030 | 7029-7030 | 963, 950 |

Result: the same format and size. The times differ by up to 30 ms on the median (frame +30 ms,
lossless -5 ms), and the two methods are the same call, so this is the spread between runs, not a
change.

**Pointer frames (CoreDevice, pointer drawn)**, at `6f4c85a`, on the Home screen, moves only (no
press):

```sh
npm run ble:cursor-check -- --udid 00008030-00096C380238802E --port /dev/cu.usbserial-0001 \
  --radius 36.7 --border 175,34,14 --border-width 7.7 --correct
```

11 of 11 frames showed the pointer (confidence 1.00 each). Capture setup took 199 ms. Drift after a
move was 6.4 to 18.8 pt, and 1.5 to 6.4 pt after the correction. This tool uses the capture class
below the new eyes, so the bench run below is the check of the new pointer eyes in a session.

**Last frame.** `.wda/last-frame/00008030-00096C380238802E.png` was updated by the run at `6f4c85a`
(file time 16:43:00, the end of the run), and again by the bench run.

`eyes:check` leaves one `.wda/last-frame/.<udid>.<pid>.<n>.tmp` file behind on this phone, at both
commits: the tool exits while the last 7 MB frame is still being written. Not a step 2 change. The
two files from these runs were deleted.

Files: `.bench-runs/eyes-check/11pm-2026-12-01-baseline-97595f5.json`,
`.bench-runs/eyes-check/11pm-2026-12-01-step2-6f4c85a.json` (not in git).

### End-to-end (Farm Bench)

6 videos, scripted decisions, through the BLE mouse. It plays the XR screens (same 414x896 pt screen):

```sh
npm run bench:e2e -- --udid 00008030-00096C380238802E --app tiktok --backend ble --videos 6
```

Run at `6f4c85a`, and once at `97595f5` to have something to compare with (there is no saved `ble`
baseline). Both runs end in **FAIL**, with the same list of failed checks. They are the known BLE
ones, not eyes.

| | Baseline `97595f5` | Step 2 `6f4c85a` |
| --- | --- | --- |
| Run folder | `.bench-runs/2026-12-01T09-49-34-650-baseline-97595f5/` | `.bench-runs/2026-12-01T09-43-54-012/` |
| Gestures recorded by Farm Bench | 14 (7 taps, 7 swipes) | 14 (7 taps, 7 swipes) |
| Taps in their button (Farm Bench's own count) | 7 hits, 0 misses | 7 hits, 0 misses |
| Screens shown | 12 | 12 |
| Typed text exact | 1/1 | 1/1 |
| Planned actions done | 3/3 | 3/3 |
| Decisions matched | 6/6 | 6/6 |
| Capture time in the session | median 981 ms, p90 1129 ms, worst 1189 ms (37) | median 973 ms, p90 1152 ms, worst 1233 ms (35) |
| Swipe durations on the phone (ms) | 436, 206, 297, 203, 181, 219, 326 | 442, 206, 317, 236, 208, 210, 294 |
| Gestures the scorer matched to the farm | 12 of 14 | 2 of 14 |
| Action time beyond the touch (scorer) | median 4438 ms, p90 9062 ms (n=11) | median 8924 ms, p90 12176 ms (n=2) |
| Offline suite | 63/63 | 63/63 |

Failed checks in both runs: radius tolerance (0% non-zero), predicted touches on swipes (0%), mice
connected (1), hover events (786 and 789), accessibility tree reads (42), action latency, tap
drawings hidden from captures (4 regions showed the counter, on the comment sheet, in both runs).

**The "matched to the farm" line is a scoring problem, not a phone problem.** In the step 2 run the
scorer said 12 of the 14 gestures were "not from the farm", so it scored only 2. Nobody touched the
phone. The 14 recorded gestures are the farm's 14 touch requests, in the same order, each starting
within 6.9 pt of where the request put the pointer down (7.8 pt in the baseline run). In both runs
every gesture starts about 31 s (phone clock) before the Mac time at which its request ended (30.8
to 31.6 s, except the typing request). The scorer has to guess the clock difference, and it guessed
-26.9 s in the baseline run and -18.4 s in the step 2 run. A BLE request lasts 3 to 13 s (the
pointer travels and corrects first), so the guess is not stable. This lives in
`src/bench/touch-match.ts` and is the same code at both commits. Until it is fixed, the scorer's tap,
swipe and action-latency numbers for a BLE run can cover only a few gestures; use Farm Bench's own
counts above.

Other lines seen in the logs: "comment failed: Typed the comment but found no send button" (both
commits, also on the XR); one "ble: recovering (no #ok reply)" at `97595f5`; "still 2.7 pt off after
3 corrections" (`97595f5`) and "still 3.3 pt off after 3 corrections" (`6f4c85a`), one each.

The first launch at `97595f5` failed once with "The process identifier of the launched application
could not be determined" (devicectl error 10004). The same command passed on the second try.

## Step 2 check: summary (2026-12-01)

| Phone | Capture at `6f4c85a` against `97595f5` | Bench at `6f4c85a` | Last frame updated |
| --- | --- | --- | --- |
| XR | same (frame 45 against 46 ms, lossless 390 against 391 ms; same format and size) | PASS | yes |
| 11 Pro Max | same (frame 969 against 939 ms, lossless 953 against 958 ms; same format and size) | same result as at `97595f5` (FAIL on the known BLE checks) | yes |
| SE3 | not measured | not measured | not measured |

Both phones were left on the Home screen with Farm Bench closed.

### Still to measure

- **SE3, all of it.** Done at `79c584d`, see "Step 4 check" below. What follows is the note from
  the step 2 check. The phone was locked with a passcode (`devicectl device info lockState`:
  `passcodeRequired: true`) and no passcode is saved. After unlocking it by hand:

  ```sh
  npm run eyes:check -- --udid 00008110-0004189901FB801E --count 50 --json .bench-runs/eyes-check/se3-unlocked.json
  npm run bench:e2e -- --udid 00008110-0004189901FB801E --app tiktok --backend coredevice --videos 6
  ```

  For a baseline on the same screen, run the first command in a worktree of `97595f5` too. The
  lock-screen numbers above (310 ms) are still the only SE3 numbers.
- **Dashboard.** The last-frame files are updated; nobody looked at the dashboard page itself
  (`web` was not started for this check).
- **A saved `ble` bench baseline.** Not saved, because the run fails. After the touch matching is
  fixed: `npm run bench:e2e -- --udid 00008030-00096C380238802E --app tiktok --backend ble`.

## Step 4 check (2026-12-01, commit `79c584d`)

Step 4 is the new hands classes, one devicectl module and one app session. `npm run check` was green
at `79c584d` before the phones were touched (763 tests). Only the Home screen and Farm Bench were
used. `bench:e2e --app tiktok` drives Farm Bench (`com.example.farmbench`) with recorded TikTok
screens; the real TikTok app is not opened (checked in `src/bench/e2e.ts` and `src/bench/e2e-agent.ts`).

The app and gesture checks below were done with small throwaway scripts that call
`phoneControlFor(udid)` and use its `hands`. `appState` numbers: 0 unknown, 1 not running,
2 background suspended, 3 background, 4 foreground.

| Phone | Lock state found | Bench at `79c584d` | Apps, tap, swipe through `hands` | Capture |
| --- | --- | --- | --- | --- |
| XR | unlocked, no passcode | PASS, no regression | work | same as before |
| 11 Pro Max | unlocked (by hand, before) | FAIL on the known BLE checks, plus swipe curvature this time | work | same as before |
| SE3 | locked; unlocked by a script written for this check (see below) | FAIL on the two known CoreDevice checks only | work | first Home screen number |

### iPhone XR (WDA)

**Bench.** Same command as above (6 videos). **PASS**, no regression against the saved `tiktok/wda`
baseline. Run folder `.bench-runs/2026-12-01T10-18-29-763/`.

| Check | Step 2 `6f4c85a` | Step 4 `79c584d` |
| --- | --- | --- |
| Gestures recorded, all from the farm | 15 of 15 | 14 of 14 |
| Taps in their button | 7/7, worst miss 0.0 pt | 7/7, worst miss 0.0 pt |
| Swipes that paged | 8/8 | 7/7 |
| Typed text exact | 1/1 | 1/1 |
| Planned actions done | 3/3 | 3/3 |
| Decisions matched | 6/6 | 6/6 |
| Capture time in the session | median 97 ms, p90 114 ms, worst 1123 ms (50) | median 99 ms, p90 111 ms, worst 806 ms (50) |
| Action time beyond the touch | median 315 ms, p90 352 ms (14) | median 316 ms, p90 344 ms (13) |
| Tap down time | median 108 ms | median 108 ms |
| Swipe speed | median 1.00 pt/ms | median 0.91 pt/ms |
| Tap drawings hidden from captures | yes (0 of 42) | yes (0 of 41) |
| Offline suite | 63/63 | 63/63 |

The one swipe less is in the creator's profile: the step 2 run swiped once between the tap on the
profile video and the tap on Back, this run did not. The other 14 touches are the same ones in the
same order.

**Apps through WDA** (`hands.openApp`, a `WdaAppSession`):

| Step | Result |
| --- | --- |
| `openApp(Farm Bench, launch: true)` | 1358 ms and 2513 ms (two runs); `appState` 4; `isAlive()` true; devicectl lists the process |
| Go Home (`/wda/homescreen`), then `appState` | 2; `isAlive()` true |
| `hands.activateApp` | 177 ms; `appState` 4 |
| `session.activate()` after Home | 161 ms; `appState` 4 |
| `session.close()` | 1067 ms, 1069 ms and 1109 ms (three runs); `isAlive()` false; devicectl lists no process; `appState` 1 |
| `terminateApp` when not running | false |

**Actions through `hands`.**

- Swipe on the Home screen (`hands.perform`): the page changed, and the swipe back returned to the
  first page.
- Tap in Farm Bench (`hands.perform` on the Replay row of its menu): the Replay screen opened.
- `button('volumeUp')` and `button('volumeDown')`: 239 ms and 255 ms, no error.
- `control.lock`: 622 ms, `isLocked()` true. `button('lock')` alone: `isLocked()` true 1.5 s later.
- `control.unlock` (no passcode): 2.6 s, `isLocked()` false. Done twice.
- Typing: the bench comment (22 taps, typed text exact).

**`hands.button('home')` does not leave an app on this phone.** With Farm Bench in front,
`/wda/pressButton` with `home` answers 200 and nothing happens: `appState` stays 4 after 0.5 s,
2 s and 5 s, and the screenshot still shows Farm Bench. `/wda/homescreen` (`WdaHands.goHome()`, what
the `home` action uses) does go to the Home screen. This is not a change of step 4: the `home` action
used `/wda/homescreen` before too, and wake and unlock use the button press on the lock screen, where
it works (unlock passed). It matters for steps 5 to 7: on WDA, code that wants the Home screen must
not use `Hands.button('home')`. On the SE3 the same call does go to the Home screen.

**Capture** (`eyes:check --count 20`, Home screen):

| Method | Grabs | Median (ms) | p90 (ms) | Worst (ms) | Format | Pixels | Median size (KB) | Warm-up grabs (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| frame | 20 | 46 | 49 | 49 | jpg | 828x1792 | 219 | 956, 90 |
| lossless | 20 | 391 | 401 | 407 | png | 828x1792 | 2747 | 443, 429 |

The same as at `97595f5` and `6f4c85a` (46 and 391 ms). File:
`.bench-runs/eyes-check/xr-2026-12-01-step4-79c584d.json`.

### iPhone 11 Pro Max (BLE)

The phone was unlocked on the Home screen at the start and stayed unlocked. `ble:ping`: connected,
encrypted, ready.

**Bench.** Same command as above (6 videos). **FAIL**, as before. Run folder
`.bench-runs/2026-12-01T10-25-26-062/`.

| | Baseline `97595f5` | Step 2 `6f4c85a` | Step 4 `79c584d` |
| --- | --- | --- | --- |
| Gestures recorded by Farm Bench | 14 (7 taps, 7 swipes) | 14 (7 taps, 7 swipes) | 14 (7 taps, 7 swipes) |
| Taps in their button (Farm Bench's own count) | 7 hits, 0 misses | 7 hits, 0 misses | 7 hits, 0 misses |
| Screens shown | 12 | 12 | 12 |
| Typed text exact | 1/1 | 1/1 | 1/1 |
| Planned actions done | 3/3 | 3/3 | 3/3 |
| Decisions matched | 6/6 | 6/6 | 6/6 |
| Capture time in the session | median 981 ms, p90 1129 ms (37) | median 973 ms, p90 1152 ms (35) | median 858 ms, p90 1127 ms (37) |
| Swipe durations on the phone (ms) | 436, 206, 297, 203, 181, 219, 326 | 442, 206, 317, 236, 208, 210, 294 | 404, 245, 313, 187, 210, 181, 308 |
| Gestures the scorer matched to the farm | 12 of 14 | 2 of 14 | 12 of 14 |
| Action time beyond the touch (scorer) | median 4438 ms, p90 9062 ms (11) | median 8924 ms, p90 12176 ms (2) | median 5648 ms, p90 9936 ms (11) |
| Accessibility tree reads | 42 | 42 | 60 |
| Hover events | 786 | 789 | 758 |
| Tap drawings hidden from captures | no (4 of 42 regions) | no (4 of 40 regions) | yes (0 of 38 regions) |
| Offline suite | 63/63 | 63/63 | 63/63 |

Failed checks at `79c584d`: radius tolerance, predicted touches on swipes, mice connected (1), hover
events, accessibility tree reads, action latency, and **swipe curvature** (median 0.121 of 5 swipes;
the limit is 0.107). Against the earlier list:

- Swipe curvature is new in the list. The five values are 0.059, 0.121, 0.080, 0.126, 0.149. At
  `97595f5` they were 0.043, 0.133, 0.146, 0.102, 0.072 (median 0.102, passed). The values are in the
  same range in both runs; the median of five fell on the other side of the limit.
- "Tap drawings hidden" is no longer in the list (it passed this time).
- Accessibility reads went from 42 to 60. They come from typing: Farm Bench counts two reads for
  each change of the text. This run typed 30 changes (28 taps and 2 slips, each slip is a wrong
  letter and a delete), the earlier runs 21. The XR shows 42 for its 21 changes too.
- The scorer's clock guess was -28.1 s this time and matched 12 of 14 gestures (the known
  `touch-match.ts` problem).

Lines seen in the log: "comment failed: Typed the comment but found no send button" (known), one
"ble: recovering (no #ok reply)", one "still 2.6 pt off after 3 corrections".

**Apps through the single devicectl module** (`hands.openApp`, a `DevicectlAppSession`):

| Step | Result |
| --- | --- |
| `openApp(Farm Bench, launch: true)` | 369 ms; `appState` 4 (560 ms to ask); `isAlive()` true (527 ms to ask) |
| `button('home')` | not possible: `can.buttons` is false and the call throws, as written |
| `hands.activateApp` | 267 ms; `appState` 4 |
| `session.close()` | 1245 ms; `isAlive()` false; devicectl lists no process; `appState` 1 |
| DVT kill fallback | not used (no warning printed) |
| `terminateApp` when not running | false (533 ms) |
| `appState` of a bundle id that is not installed | 0 (unknown) |

A second close of a Farm Bench process in the background (`DevicectlApps.terminateApp`): true, 1282 ms.

**Actions through `hands`**, inside Farm Bench:

- Tap (`hands.perform` on the Replay row of the menu): the pointer was found, the press landed, the
  Replay screen opened (3960 ms; "still 3.6 pt off after 3 corrections" was printed).
- Swipe (`hands.perform`, 414 pt screen, from y 600 up to y 358): played without error in 4115 ms.
  The menu does not scroll, so this only shows the gesture runs; the bench run shows swipes page
  (7 swipes recorded, all screens reached).
- Typing: the bench comment (typed text exact).

**`ble:tap-check`, dry run (moves only, no press), Home screen.** The pointer was found at every
one of the 24 targets, with no homing. The tool's own pass rule (20 targets in a row within 2 pt)
**failed**, at both commits, with the same seed (124884):

| | Step 2 `6f4c85a` (in a worktree) | Step 4 `79c584d` |
| --- | --- | --- |
| Targets within 2 pt | 11 of 24 | 15 of 24 |
| Longest streak | 4 | 7 |
| Worst error | 4.99 pt | 4.73 pt |
| Mean error | 2.42 pt | 1.95 pt |
| Targets where the corrections stopped short | 16 | 11 |
| Corrections, frames | 62, 111 | 54, 103 |
| Homings | 0 | 0 |

So step 4 did not make it worse. It is worse than the result written in `docs/ble-handoff-2.md`
(24 of 24, worst 1.48 pt). In the log, small corrections move the pointer more than planned
(planned 2.8 pt, moved 5.0 pt; planned 4.2 pt, moved 7.1 pt), so the pointer jumps over the target.
Not looked into here. `ble:tap-check --press` was not run: the Home page shown has app icons at
most targets, and the presses are covered by the bench run and the tap above.

**Capture** (`eyes:check --count 20`, Home screen):

| Method | Grabs | Median (ms) | p90 (ms) | Worst (ms) | Format | Pixels | Median size (KB) | Warm-up grabs (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| frame | 20 | 981 | 1001 | 1017 | png | 1242x2688 | 7091 | 1608, 1065 |
| lossless | 20 | 1003 | 1012 | 1072 | png | 1242x2688 | 7091 | 985, 994 |

Near the earlier numbers (939 to 969 ms and 953 to 958 ms). File:
`.bench-runs/eyes-check/11pm-2026-12-01-step4-79c584d.json`. The stray `.tmp` last-frame file
appeared again and was deleted.

### iPhone SE3 (CoreDevice)

All SE3 numbers here are from `79c584d`. There is no SE3 number from before the refactor on an app
or Home screen (only the lock-screen ones at the top of this file).

**Lock state and unlock.** The phone was locked. A passcode is now saved in `devices.json`.
**`control.unlock` does not work on this phone**, and it is not a step 4 change (the unlock code is
the one from before; it was never run on an SE3 with a passcode):

- It presses Home, swipes up from the bottom edge and taps the digits. That is the Face ID way.
  On the SE3 (Home button) the swipe scrolls the notification list of the lock screen up, and
  no keypad is shown. The six digit taps then land on that list. In this check the list held
  TikTok and Instagram notifications. The phone stayed locked, no app came to the front, and the
  call ended with "Device is still locked after entering the passcode".
- What works, measured by hand with screenshots: Home (wakes the screen), Home again (a "Touch ID"
  screen with a "Use Passcode" line), tap "Use Passcode" at about (187, 391) pt, then the keypad.
  Key centres on this screen: columns x 84, 188, 291 pt; rows y 244, 332, 419, 508 pt. The
  `iphonese3` profile has columns 103, 191, 275 and rows 220, 347, 425, 506 (copied from `iphone8`,
  up to 30 pt off; the keys have a radius of about 37 pt).
- A script doing exactly that with the saved passcode unlocked the phone, twice, in 8.6 s each time.
  It is not in the repo.

Until the unlock is fixed for Home-button phones, do not call `control.unlock` (or start a session)
on a locked SE3: unlock it first. `bench:e2e` and the agent session call it when the phone is locked.

After the unlock the phone showed a banner "Device Hub: This device was viewed remotely from Mac".

**Capture** (`eyes:check --count 50`, Home screen, unlocked):

| Method | Grabs | Median (ms) | p90 (ms) | Worst (ms) | Format | Pixels | Median size (KB) | Size range (KB) | Warm-up grabs (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| frame | 50 | 308 | 317 | 337 | png | 750x1334 | 2159 | 2159-2160 | 352, 322 |
| lossless | 50 | 308 | 315 | 322 | png | 750x1334 | 2159 | 2159-2160 | 311, 308 |

The lock-screen numbers at `b6cfa54` were 310 and 312 ms. The phone did not lock during the run.
File: `.bench-runs/eyes-check/se3-2026-12-01-step4-79c584d-home.json`.

**Bench.** First SE3 run (7 SE3 screens in the feed, 6 videos):

```sh
npm run bench:e2e -- --udid 00008110-0004189901FB801E --app tiktok --backend coredevice --videos 6
```

**FAIL** on two checks, both the known CoreDevice ones (`docs/ios27-coredevice-control-plan.md`):
contact radius (3335 pt on every sample) and radius tolerance (0). There is no saved `coredevice`
baseline to compare with. Run folder `.bench-runs/2026-12-01T10-43-05-763/`.

| Check | Result |
| --- | --- |
| Gestures recorded, all from the farm | 12 of 12 (6 taps, 6 swipes) |
| Taps in their button | 6/6, worst miss 0.0 pt |
| Swipes that paged | 6/6 |
| Typed text | no comment in this run (the SE3 screens have no comment sheet with a text box) |
| Planned actions done | 4/4 (like, save, follow +, follow from profile) |
| Decisions matched | 6/6 |
| Capture time in the session | median 178 ms, p90 189 ms, worst 197 ms (43 captures) |
| Action time beyond the touch | median 2 ms, p90 3 ms (12 actions) |
| Tap down time | median 75 ms |
| Swipe speed | median 0.91 pt/ms |
| Swipe durations on the phone (ms) | 408, 291, 401, 300, 366, 332 |
| Mice, hover events, accessibility reads | 0, 0, 0 |
| Tap drawings hidden from captures | yes (0 of 46 regions) |
| Offline suite | 63/63 |

After every swipe the log says "the frame after the swipe was stale (grab 163 to 197 ms)"; the
session took another frame each time and all six decisions matched.

**Apps through the single devicectl module** (`hands.openApp`, a `DevicectlAppSession`):

| Step | Result |
| --- | --- |
| `openApp(Farm Bench, launch: true)` | 363 ms; `appState` 4 (532 ms to ask); `isAlive()` true |
| `button('home')` (237 ms), then `appState` | 3 (background); `isAlive()` true; the screenshot shows the Home screen |
| `hands.activateApp` | 261 ms; `appState` 4; the menu is shown again |
| `session.close()` | 1161 ms; `isAlive()` false; devicectl lists no process; `appState` 1 |
| `hands.terminateApp` while running | true, 1186 ms; devicectl lists no process |
| DVT kill fallback | not used in any close (no warning printed) |
| DVT kill called directly (`dvtKillApp`) with Farm Bench running | true, 1099 ms; devicectl lists no process |
| `terminateApp` when not running | false (497 ms) |
| `appState` of a bundle id that is not installed | 0 (unknown) |

**Actions through `hands`.**

- Swipe on the Home screen (`hands.perform`, 251 to 253 ms): the page changed, and the swipe back
  returned to the first page.
- Tap in Farm Bench (`hands.perform` on the Replay row, 103 ms): the Replay screen opened.
- `button('home')`: leaves the app (see the table).
- `control.lock`: 539 ms, `isLocked()` true.
- Unlock: only with the script described above.

### Not checked in step 4

- **RSD recovery** ("Failed to allocate RSD device" with `-q`) on any phone: the error did not
  happen and was not provoked (killing CoreDeviceService on the Mac touches every phone). Still
  unsure, as written in the plan.
- **The DVT kill as a fallback inside `terminateApp`**: no close needed it. Only the direct call was
  checked, on the SE3.
- **Typing on the SE3**: the bench run had no comment, and no text was typed elsewhere.
  To check: `npm run bench:e2e -- --udid 00008110-0004189901FB801E --app tiktok --backend coredevice`
  once an SE3 comment sheet screen exists (`docs/bench-screens.md`).
- **`control.unlock` on the SE3**: broken as described; to check again after a fix, lock the phone
  and run a session, or call `control.unlock` from a script.
- **`ble:tap-check --press`** on the 11 Pro Max, on an empty Home page or the Farm Bench canvas:
  `npm run ble:tap-check -- --udid 00008030-00096C380238802E --devices devices.json --press`.
- **Dashboard** page: `web` was not started.

### State left

All three phones are unlocked on the Home screen and devicectl lists no Farm Bench process.
`bench:e2e` leaves Farm Bench open in front at the end of a run (it attaches without a relaunch, so
its session does not close the app); it was closed by the app-session check after each run. On the
XR and the 11 Pro Max a Farm Bench process was found again in the background some minutes after a
close that had been confirmed (Home screen in front); why was not found. It was closed again
(`terminateApp` true, 1452 ms and 1282 ms) and had not come back 45 s later.

## Step 5 check (2026-12-01)

Step 5 is the typing and unlock skills, and the unlock of the BLE phone through a temporary CoreDevice
helper (5b). `npm run check` was green after the last change (785 tests). The first unlocks on the SE3 and the 11 Pro Max
were done while the code was written, before its tests existed; all later ones with the tested code.
Only the lock screen, the Home screen, Farm Bench and Settings were used. Notes was opened once on the SE3
and closed without a touch (it showed an existing note). The numbers of the unlock and of what the helper
leaves visible are in "Step 5 notes" of [hands-eyes-brain-plan.md](hands-eyes-brain-plan.md).

| Phone | Lock, then unlock by the skill | Failed passcode entries | Unlock when unlocked | Typing | Bench |
| --- | --- | --- | --- | --- | --- |
| XR | 13 of 13 (3.8 to 4.5 s), no passcode | none (no passcode) | nothing done | bench comment exact (22 taps) | PASS, no regression |
| SE3 | 4 of 4 (7.3 to 7.4 s) | 0 | nothing done | "wallpaper" in Settings search, exact | FAIL on the two known checks (second run); first run also failed swipe speed |
| 11 Pro Max | 4 of 4 (8.5 to 8.6 s), through the helper | 0 | nothing done (0.7 s) | bench comment exact (22 taps) | FAIL on the known BLE checks |

### Unlock

The screens the skill met, as saved in `test/fixtures/lock-screen/` (the notification is blurred):

- SE3 (English): dark screen; lock screen "Press home to unlock"; Touch ID screen with "Use Passcode" at
  (188, 391) pt; keypad "Touch ID or Enter Passcode". Key centres read off the screenshot: columns 84.5, 187.5,
  290.5 pt; rows 244, 332, 420, 508 pt. All 10 keys were read.
- 11 Pro Max (French): dark screen; lock screen (one frame had a Facebook notification); keypad "Saisissez le
  code" after one swipe up by a helper touch. Key centres: columns 91.5, 206.5, 322 pt; rows 371, 471, 570.5,
  670 pt. The red-ring pointer is drawn over the keys 5, 7 and 8; 9 or 10 keys were read.
- XR: dark screen, lock screen, one swipe up. No keypad (no passcode).

Reading one screen (image to answer) took 0.13 to 0.45 s for a keypad or a Touch ID screen and 0.34 to 0.85 s
for a lock screen without a keypad (two OCR passes), on the Mac that ran the check. A Touch ID screen captured
1.1 s after the Home press was still fading in and was not read; the skill waits and looks again in that case.

The helper's Home command (HID usage "Menu") wakes the 11 Pro Max onto its lock screen, although the phone
has no Home button. The side button was only used to lock.

While the code was written, the SE3 was woken once from a dark screen and one tap landed on the wallpaper
of its lock screen at (187, 391) pt (the scratch script expected the Touch ID screen there). The lock screen
had no notification. This was not the skill.

### Bench

XR, `--backend wda --videos 6`: **PASS**, no regression. Run folder `.bench-runs/2026-12-01T11-11-45-466/`.
15 gestures, all from the farm; typed text exact 1/1; decisions 6/6; planned actions 3/3; capture p90
115 ms; drawings hidden yes (50 captures); offline suite 63/63.

SE3, `--backend coredevice --videos 6`, two runs:

| Run | Failed checks | Swipe speed (median of 6) |
| --- | --- | --- |
| `.bench-runs/2026-12-01T11-14-22-543/` | contact radius, radius tolerance, **swipe speed** | 1.15 pt/ms (limit 1.11) |
| `.bench-runs/2026-12-01T11-16-18-027/` | contact radius, radius tolerance | 0.98 pt/ms |

The step 4 run had 0.91 pt/ms. The swipes are random per run and nothing in the swipe path changed in step 5,
so the first run's swipe speed is taken as the spread between runs of six swipes; it was not looked into
further. Second run: 12 gestures, all from the farm; decisions 6/6; planned actions 4/4; capture p90 196 ms;
drawings hidden yes. No comment in these runs (no SE3 comment screen), so typing was checked in Settings.

11 Pro Max, `--backend ble --videos 6`: **FAIL**. Run folder `.bench-runs/2026-12-01T11-18-15-058/`.
Failed checks: radius tolerance, predicted touches on swipes, swipe curvature (0.139, n=1), mice connected (1),
hover events (746), accessibility tree reads (42), action latency, drawings hidden (4 of 42 regions). All of
them were in the lists of the earlier runs (swipe curvature at `79c584d`, drawings hidden at `97595f5` and
`6f4c85a`). Typed text exact 1/1; decisions 6/6; planned actions 3/3; capture p90 1176 ms. The scorer
matched 4 of 14 gestures to the farm (the known `touch-match.ts` problem). Log lines: two "still 3.1 / 4.7 pt
off after 3 corrections".

### Typing

- XR and 11 Pro Max: the bench comment, "trop bien cette video", 22 taps, 0 slips, exact on both.
- SE3: `control.typeText('wallpaper', field (150, 615))` in the search field of Settings: 10 key presses,
  0 typos, the field shows "wallpaper". In Spotlight search the keyboard is dark and matches no reference:
  the skill threw `KeyboardLayoutMismatch` and typed nothing (as designed).

### Not checked in step 5

- The BLE pointer as a fallback for the passcode digits: not built, the helper touches worked.
- A Home-button phone in French, and a Face ID phone in English: not available.
- A keypad that never shows on a real phone (the error path) and a wrong passcode: only in the unit tests.
- Whether the helper adds a GCMouse while it is connected (see "Step 5 notes").
- The 7.4 s lock seen twice on the XR with one WDA session per press: the cause was not found; the old
  one-session loop was put back and it did not come again in 6 locks.

### State left

All three phones are unlocked on the Home screen. devicectl lists no Farm Bench process on any of them, and
`passcodeRequired: false`. Settings and Notes are closed on the SE3. No helper process is running on the Mac.

As in the step 4 check, a Farm Bench process was found again in the background some minutes after a
confirmed close: once on the SE3 and once on the 11 Pro Max, with the Home screen in front. Each was closed
again (`terminateApp` true), and 60 s later no phone had one. Why it comes back is still not known.

## Step 7 check (2026-12-01)

Step 7 moves the brain code to `Phone` (see "Step 7 notes" in
[hands-eyes-brain-plan.md](hands-eyes-brain-plan.md)). `npm run check` was green before the runs (818
tests). Only Farm Bench, the Home screen, the lock screen and Settings were used. `wda-service` was already
running and was not touched.

| Phone | `eyes:check` (20 grabs, median / p90 ms) | Bench (`--app tiktok --videos 6`) | Session start from a locked phone | Trace label (`session.json` `frames`) |
| --- | --- | --- | --- | --- |
| XR (WDA) | frame 45 / 47 (jpg), lossless 425 / 434 (png) | **PASS**, no regression against the saved baseline | not run (no passcode; not asked) | `source: mjpeg`, `eyes: wda`, `hands: wda`, `quality: 80` |
| SE3 (CoreDevice) | frame 279 / 289, lossless 278 / 282 (png) | FAIL on the two known checks (second run); first run also failed swipe speed | unlocked by `connectApp` in 8.2 s | `source: coredevice`, `eyes: helper`, `hands: coredevice` |
| 11 Pro Max (BLE) | frame 981 / 1044, lossless 1017 / 1041 (png) | FAIL on the known BLE checks | unlocked by `connectApp` in 9.7 s (through the helper) | `source: dvt`, `eyes: dvt`, `hands: ble` |

The eyes numbers are at the level of the earlier checks (XR 40 to 70 ms per frame, SE3 about 300 ms with
a lit screen, 11 Pro Max about 1 s).

### Bench

XR, `--backend wda`, the three replay scenarios. All **PASS** with no regression against their saved
baselines (`tiktok/wda`, `instagram/wda`, `facebook/wda`, saved 2026-11-30):

| Scenario | Run folder | Gestures, all from the farm | Typed text exact | Decisions | Planned actions | Capture p90 | Drawings hidden | Offline suite |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| tiktok | `.bench-runs/2026-12-01T12-00-47-880/` | 14 of 14 | 1/1 (22 taps) | 6/6 | 3/3 | 115 ms | yes (50 captures) | 63/63 |
| instagram | `.bench-runs/2026-12-01T12-03-40-158/` | 11 of 11 | 1/1 (22 taps) | all | all | 106 ms | yes (41 captures) | 18/18 |
| facebook | `.bench-runs/2026-12-01T12-04-55-157/` | 8 of 8 | no comment in the first 6 videos | all | all | 107 ms | yes (12 captures) | 18/18 |

In the TikTok run the dataset rows say `mjpeg` for five frames and `screenshot` for one (the PNG fallback
of the first capture, as in the earlier runs).

SE3, `--backend coredevice`, two runs:

| Run | Failed checks | Swipe speed (median of 6) |
| --- | --- | --- |
| `.bench-runs/2026-12-01T12-06-03-476/` | contact radius, radius tolerance, **swipe speed** | 1.16 pt/ms (limit 1.11) |
| `.bench-runs/2026-12-01T12-08-48-708/` | contact radius, radius tolerance | 1.02 pt/ms |

Both: 12 gestures, all from the farm; taps in their button and swipes that paged, all; decisions 6/6; planned
actions all done; capture p90 182 and 180 ms; drawings hidden yes. Dataset rows say `coredevice`. The swipe
speed flipped the same way in the step 5 check (1.15, then 0.98).

11 Pro Max, `--backend ble`: **FAIL**. Run folder `.bench-runs/2026-12-01T12-11-59-083/`. Failed checks: radius
tolerance, predicted touches on swipes (3%), mice connected (1), hover events (817), accessibility tree reads
(42), action latency (p90 10.1 s), drawings hidden (4 of 43 regions). All of them are in the lists of the
earlier runs; swipe curvature did not fail this time. Typed text exact 1/1 (22 taps); decisions 6/6; planned
actions 3/3; taps in their button and swipes that paged, all; capture p90 1211 ms. Dataset rows say `dvt`.
The scorer matched 13 of 15 gestures to the farm (the known `touch-match.ts` clock problem). Log lines: three
"still 2.4 to 2.6 pt off after 3 corrections", and "comment failed: ... found no send button" (also on the XR).

### Start from a locked phone

Each of the two phones was locked with `phone.lock()` (SE3 0.9 s, 11 Pro Max 1.7 s; both said locked after).

- `bench:e2e` cannot start from a locked phone that has a passcode: it launches Farm Bench with devicectl
  before the session starts, and iOS answers "Unable to launch com.example.farmbench because the device was
  not, or could not be, unlocked". Tried once on the SE3. This is the bench's order (it is in the step 0 notes
  above too), not the session.
- So the session's own start was run on the locked phone: `connectApp(device, 'com.apple.Preferences',
  { launch: false })` from `src/agent/session.ts`, the code every agent run starts with. SE3: connected in
  8.2 s, the phone said unlocked, Settings was alive, a frame came back. 11 Pro Max: 9.7 s, the same, with
  `can: { buttons: false, lockState: true, unlock: true }` and `limits: { minSwipeTravelPt: 200,
  maxSwipeStartYPt: 600 }` read from the hands. Settings was closed after each.

### Not checked in step 7

- The MCP tools and the dashboard on a phone: unit tests and route tests only (as planned).
- The four scripts (`doomscroll`, the two Reels scripts, `post`) and `detect:check`: they run in the real
  apps, so they were not run. They compile, and their parts (openPhone, unlock, taps, frames) are the ones the
  session uses.
- A bench run that starts from a locked passcode phone (see above).
- The XR from a locked screen (it has no passcode; the step 5 check did 13 unlocks with the same skill).

### State left

The three phones are unlocked on the Home screen (one frame of each was looked at). devicectl says
`passcodeRequired: false` on each and lists no Farm Bench process; Settings is closed. No helper process is
left on the Mac. devicectl lists Instagram and Facebook processes in the background on the three phones; none
was opened in this check (the `instagram` and `facebook` bench scenarios run inside Farm Bench).

## Step 3 check (2026-12-01)

Step 3 is the one device helper per phone (see "Step 3 notes" in
[hands-eyes-brain-plan.md](hands-eyes-brain-plan.md)). `npm run check` was green before the runs and after
the last change (813 tests). The code was the working tree on top of `86f83bf` (the bench reports say
`86f83bf`). Only Farm Bench, the Home screen, the lock screen and Settings were used. `wda-service` was
already running and was not touched. The "before" numbers were taken the same hour with the old code, in a
git worktree of `86f83bf`.

| Phone | `eyes:check` (50 grabs, median ms) before → after | Helper processes in a session / after | Bench (`--app tiktok --videos 6`) | Unlock by the session | Other |
| --- | --- | --- | --- | --- | --- |
| XR (WDA) | frame 45 → 45 (jpg); lossless 380 (DVT) → 244 (WDA `/screenshot`) | 0 / 0 | **PASS**, no regression | not run (no passcode) | |
| SE3 (CoreDevice) | frame 275 → 234; lossless 273 → 234 (png) | 1 / 0 | FAIL on the two known checks only | `connectApp` on Settings from locked: 8.3 s | kill of Farm Bench over the helper: 533 ms |
| 11 Pro Max (BLE) | frame 1007 → 955; lossless 1007 → 974 (png) | 1 / 0 (2, and a third for each lock question, before) | FAIL on the known BLE checks only | `connectApp` on Settings from locked: 8.7 s | pointer frames 11 of 11 |

### Screen capture

`npm run eyes:check -- --udid <udid> --count 50`, Home screen, phone unlocked.

| Phone | Code | Method | Median (ms) | p90 (ms) | Worst (ms) | Format | Pixels | Median size (KB) | Warm-up grabs (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| XR | old `86f83bf` | frame | 45 | 48 | 50 | jpg | 828x1792 | 219 | 963, 109 |
| XR | old `86f83bf` | lossless | 380 | 396 | 450 | png | 828x1792 | 2754 | 426, 400 |
| XR | step 3 | frame | 45 | 47 | 48 | jpg | 828x1792 | 219 | 262, 93 |
| XR | step 3 | lossless | 244 | 252 | 257 | png | 828x1792 | 1143 | 237, 255 |
| SE3 | old `86f83bf` | frame | 275 | 280 | 284 | png | 750x1334 | 2142 | 324, 302 |
| SE3 | old `86f83bf` | lossless | 273 | 278 | 282 | png | 750x1334 | 2142 | 270, 269 |
| SE3 | step 3 | frame | 234 | 238 | 243 | png | 750x1334 | 2142 | 337, 244 |
| SE3 | step 3 | lossless | 234 | 239 | 243 | png | 750x1334 | 2142 | 229, 236 |
| 11 Pro Max | old `86f83bf` | frame | 1007 | 1072 | 1077 | png | 1242x2688 | 7038 | 1039, 1034 |
| 11 Pro Max | old `86f83bf` | lossless | 1007 | 1064 | 1075 | png | 1242x2688 | 7038 | 966, 968 |
| 11 Pro Max | step 3 | frame | 955 | 1002 | 1307 | png | 1242x2688 | 7038 | 932, 942 |
| 11 Pro Max | step 3 | lossless | 974 | 1022 | 1036 | png | 1242x2688 | 7038 | 956, 957 |

The XR's lossless image is a different source now (WDA `/screenshot`, 8-bit, 1143 KB; before DVT, 16-bit,
2754 KB). DVT on the XR through the new helper, 30 grabs, two runs: 376 and 373 ms. WDA `/screenshot` the same
way: 236 and 247 ms. Where the time goes on each phone is in "Step 3 notes".

Files: `.bench-runs/eyes-check/{xr,se3,11pm}-2026-12-01-step3.json` and
`...-step3-before-86f83bf.json` (not in git).

### Helper processes

`ps` was looked at while a session ran and after it ended.

- XR: no helper process during `eyes:check` or after (the old code ran one `dvt_screenshot.py`).
- SE3: one `device_helper.py` for the phone during `eyes:check`, during the kill check and during the session;
  none after each.
- 11 Pro Max: during the whole bench run `ps` was sampled every 2 s: 123 samples with exactly one
  `device_helper.py`, 31 with none (before the session and after it), none with two. One during
  `ble:cursor-check`, one during the lock and the session; none after each.

### Bench

XR, `--backend wda`: **PASS**, no regression against the saved `tiktok/wda` baseline. Run folder
`.bench-runs/2026-12-01T13-07-04-687/`. 15 gestures, all from the farm; taps in their button and swipes that
paged, all; typed text exact 1/1 (22 taps, 0 slips; the keyboard was read from WDA `/screenshot`); decisions
6/6; planned actions 3/3; capture p90 112 ms; action time beyond the touch p90 361 ms; drawings hidden yes
(0 of 41 regions, 50 captures); offline suite all passed.

SE3, `--backend coredevice`: **FAIL** on contact radius (3335 pt) and radius tolerance (0), the two known
checks. Swipe speed passed this time (median 1.07 pt/ms). Run folder `.bench-runs/2026-12-01T13-10-15-999/`.
12 gestures, all from the farm; taps and swipes all; decisions 6/6; planned actions all done; capture p90
166 ms (180 to 196 ms in the earlier checks); the stale frame after a swipe was grabbed in 137 to 169 ms
(163 to 197 ms before); action time beyond the touch p90 5 ms (42 ms for the first gesture, which opens the
touch service); drawings hidden yes (0 of 47 regions).

11 Pro Max, `--backend ble`: **FAIL**. Run folder `.bench-runs/2026-12-01T13-17-55-525/`. Failed checks: radius
tolerance, predicted touches on swipes (0%), mice connected (1), hover events (819), accessibility tree reads
(42), action latency (p90 9.9 s), drawings hidden (4 of 43 regions). The same list as in the step 7 check.
Typed text exact 1/1 (22 taps, 0 slips); decisions 6/6; planned actions 3/3; taps in their button and swipes
that paged, all; capture p90 1167 ms. The scorer matched 13 of 15 gestures to the farm (the known
`touch-match.ts` clock problem). Log lines: four "still 2.4 to 3.8 pt off after 3 corrections", one
"ble: recovering (no #ok reply)", and "comment failed: ... found no send button" (also on the XR).

### Unlock, lock, kill, pointer frames

- SE3: `phone.lock()` 0.57 s, locked after. `connectApp(device, 'com.apple.Preferences', { launch: false })`
  from the locked phone: 8.3 s, unlocked, Settings alive, a frame came back. The helper then had `touch`,
  `buttons`, `lockstate` and `dvt` open. Settings was closed after.
- 11 Pro Max: `phone.lock()` 0.85 s, locked after; the helper had `dvt` only open after it. `connectApp` on
  Settings from the locked phone: 8.7 s, unlocked, Settings alive, a frame came back, `can` is
  `{ buttons: false, lockState: true, unlock: true }`. The helper had `dvt` only open after the unlock.
  Settings was closed after.
- 11 Pro Max, what the lock screen services leave visible, on the Home screen: DVT frames before, with `touch`
  and `lockstate` open, right after they were closed, 5 s and 15 s after are the same picture (the clock
  changed by a minute in the last two). The helper process had 2 sockets before, 4 with them open, 2 after.
  Opening `buttons` without a press shows the red-ring pointer 3 s later; it is gone 15 s later. Details in
  "Step 3 notes".
- SE3, the kill command: Farm Bench was launched and in front (`appState` 4). `dvtKillApp` (the helper's
  `kill`, in the process that had the phone open): true in 533 ms; `appState` 1 after. A second kill: false
  in 16 ms. The helper had `dvt` only open.
- 11 Pro Max, `npm run ble:cursor-check` with the arguments of the step 2 check (moves only): 11 of 11 frames
  showed the pointer (confidence 1.00 each). The first frame took 1811 ms (it starts the helper and opens the
  capture service). Drift after a move 4.2 to 23.0 pt, after the correction 3.9 to 8.6 pt.

### Not checked in step 3

- The DVT kill as the fallback inside `terminateApp` (devicectl did not fail). Only the direct call, on the SE3.
- `eyes: "dvt"` on the XR through `devices.json` (the file was not edited). The same eyes were measured with
  the `wda.dvt` option.
- The MCP tools, the dashboard and the scripts that run in the real apps.
- `ble:calibrate` and `ble:gain-probe` (they take their frames from the same `HelperEyes` as `ble:cursor-check`).
- A phone below iOS 27 with CoreDevice hands (unit test only).

### State left

The three phones are unlocked on the Home screen (one frame of each was looked at). devicectl says
`passcodeRequired: false` on each and lists no Farm Bench process; Settings is closed. No helper process is
left on the Mac.

As in the earlier checks, background processes came back after a confirmed close: about ten minutes after
the runs each of the three phones listed a Farm Bench and a Settings process with neighbouring process ids,
with the Home screen in front (Settings was never opened on the XR in this check). They were closed again
(`terminateApp` true for each), and 45 s later no phone listed one. Why they come back is still not known.

## Step 9 (2026-12-01)

The same checks were run once more on the three phones at `8fd4fac` (3 bench runs per phone, 4 on the
11 Pro Max). The numbers, the run folders and the failed checks are in
[backend-comparison.md](backend-comparison.md).
