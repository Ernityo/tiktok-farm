# Hands / eyes / brain: baseline before the refactor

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

- **SE3, all of it.** The phone was locked with a passcode (`devicectl device info lockState`:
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
