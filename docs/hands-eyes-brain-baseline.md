# Hands / eyes / brain: baseline before the refactor

Date: 2026-12-01. Code measured: commit `b6cfa54` (branch `hands-eyes-brain`, step 1 done, no
behaviour change yet), plus the measuring tool itself.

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

## iPhone XR (WDA, iOS 18): to measure

udid `00008020-00012DD93CD9002E`. Needs `npm run wda:service` running (started by the user) and
the phone unlocked. `eyes:check` checks the WDA identity first, sets the MJPEG stream to full
resolution like a session does, and puts the settings back at the end.

```sh
npm run eyes:check -- --udid 00008020-00012DD93CD9002E --count 50 --json .bench-runs/eyes-check/xr.json
npm run bench:e2e -- --udid 00008020-00012DD93CD9002E --app tiktok --backend wda
```

Screen capture: not measured yet.

End-to-end: not measured yet.

## iPhone 11 Pro Max (BLE, iOS 27): to measure

udid `00008030-00096C380238802E`. The phone must be unlocked by hand (there is no unlock over the
mouse), with the ESP32 mouse connected.

```sh
npm run eyes:check -- --udid 00008030-00096C380238802E --count 50 --json .bench-runs/eyes-check/11pm.json
npm run bench:e2e -- --udid 00008030-00096C380238802E --app tiktok --backend ble
```

Screen capture: not measured yet.

End-to-end: not measured yet.
