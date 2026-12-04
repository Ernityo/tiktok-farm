# Replay mode: scenarios and results

Replay mode in the Farm Bench app (`bench-app/`) shows real TikTok, Instagram and Facebook
screenshots full screen on the iPhone XR, so the farm can work on them as if they were the real
app. The app records every touch and writes what happened to a results file.

Two files go between the Mac and the phone:

1. **A scenario** (Mac → phone): which screens to show, where their buttons are, and which screen
   comes after which action. Built from the confirmed screens in `test/bench-screens/`
   ([bench-screens.md](bench-screens.md)).
2. **A results file** (phone → Mac): every touch, what it hit, which screens were shown, what was
   typed, and what the phone's environment looked like.

Code: `src/bench/scenario.ts` (scenarios and the `devicectl` commands), `src/bench/replay-results.ts`
(the results type), and in the app `bench-app/FarmBench/ReplayModels.swift` (both formats),
`ReplayController.swift` (the replay screen), `ReplayOverlay.swift` (the tap drawings) and
`ReplayViews.swift` (the menu screen and the "Replay taps" view).

## Making a scenario: `npm run bench:scenario`

```sh
npm run bench:scenario                          # every confirmed screen
npm run bench:scenario -- --app tiktok          # only TikTok
npm run bench:scenario -- --ids tiktok-feed-normal-1,tiktok-feed-normal-2
npm run bench:scenario -- --allow-unverified    # also unconfirmed screens: a dry run only
npm run bench:scenario -- --name my-test --start tiktok-feed-normal-2 --out some/folder
npm run bench:scenario -- --udid <phone-udid>   # also prints the push command (doesn't run it)
npm run bench:scenario -- --device iphone-se3   # the SE (2nd/3rd gen) screens instead of the XR's
```

It writes `.bench-runs/scenarios/<name>/` (the default name is the app and the time). A scenario
holds one phone's screens: `--device` (default `iphone-xr`), or with `--udid` the phone's own (from
its product type). Screens left
out are listed with the reason: not confirmed, not the phone's own size (`offlineOnly`), or "computer
test only" (`offlineOnly` ticked by hand on the Screens page for a phone-size image). `next`
links to screens that are not in the scenario are dropped and listed too.

From code, `planScenario(manifest, options)` picks the screens without touching any file, and
`buildScenario(options)` writes the folder. Options: `apps`, `ids` (kept in that order),
`allowUnverified`, `start`, `name`, `frames` (below), and `order: 'feed'` with `seed` (the feed-like
order bench:e2e uses, below; the default keeps the manifest order).

## The scenario folder

```
<name>/
  scenario.json
  images/<screen id>.png     the phone's size in pixels, shown 1:1 (2 pixels a point):
                             828 × 1792 on the XR, 750 × 1334 on the SE 2nd/3rd gen
```

```jsonc
{
  "version": 1,
  "name": "tiktok-2026-11-30T12-00-00-000",
  "createdAt": "2026-11-30T12:00:00.000Z",   // the app picks the newest scenario by this
  "device": { "model": "iphone-xr", "width": 414, "height": 896, "scale": 2 },
  "start": "tiktok-feed-normal-1",            // shown when replay starts
  "order": ["tiktok-feed-normal-1", "tiktok-feed-normal-2"],   // swipe order
  "verifiedOnly": true,                        // false: unconfirmed screens were let in (dry run)
  "screens": [
    {
      "id": "tiktok-feed-normal-1",
      "app": "tiktok",
      "screen": "feed",
      "image": "images/tiktok-feed-normal-1.png",
      "controls": { "like": { "box": [363, 452, 40, 40], "on": false } },   // points
      "next": { "like": "tiktok-feed-normal-1-liked" },
      "tapPast": false,
      "textInput": { "box": [20, 840, 280, 30] },  // only when the screen has a textBox button
      "frames": { "images": ["images/a.png", "images/b.png"], "intervalMs": 1000, "loop": false },
      "decision": "watch"                        // from the manifest's expect.decision, for the report
    }
  ]
}
```

### What the app does after each action

| Action | What happens |
|---|---|
| Tap on a button that has a `next` link | Shows that screen (e.g. the liked version). |
| Tap on a `tapPast` screen (a one-time prompt, `expect.decision` is `tap-past`) anywhere else | Shows `next.back`, or else the next screen in `order`. |
| Double tap outside every button | Shows `next.doubleTap`, or else `next.like` (a double tap likes the video). |
| Swipe up | Shows `next.swipeUp`, or else the next screen in `order`. Past the last screen nothing changes (recorded as `end`). |
| Swipe down | Shows `next.swipeDown`, or else the previous screen in `order`. |
| Swipe sideways | Shows `next.back` when there is one. |
| Tap on the comment box | The real iOS keyboard opens (a real text field sits on the box). |
| Anything with two or more fingers | Recorded, nothing changes. |

Screens change at once, without an animation, so a capture right after shows exactly the image.

**Frame sequences** show video progress: `frames.images` lists the screen's own image first, then
the images of other screens, shown one after the other every `intervalMs`. At the end the last frame
stays, or with `loop` it starts again. Set them from code:
`planScenario(manifest, { frames: { 'tiktok-feed-1': { ids: ['tiktok-feed-1-later'], intervalMs: 2000 } } })`.

## Moving files with `devicectl`

Built by `scenario.ts`, run only by `runDevicectl` (the bench:e2e step calls it). Nothing here is
run against a phone by `npm test`. `FARM_BENCH_BUNDLE_ID` changes the bundle ID when you had to
change it to sign the app.

| Function | Command |
|---|---|
| `pushScenarioCommand(udid, folder)` | `xcrun devicectl device copy to --device <udid> --source <folder> --destination Documents/scenarios/<name> --domain-type appDataContainer --domain-identifier com.example.farmbench --remove-existing-content true` |
| `listDocumentsCommand(udid)` | `xcrun devicectl device info files --device <udid> --domain-type appDataContainer --domain-identifier com.example.farmbench --subdirectory Documents --no-recurse --json-output -` |
| `pullResultsCommand(udid, name, dest)` | `xcrun devicectl device copy from --device <udid> --source Documents/<name> --destination <dest> --domain-type appDataContainer --domain-identifier com.example.farmbench` |
| `launchReplayCommand(udid, { drawings })` | `xcrun devicectl device process launch --device <udid> --terminate-existing com.example.farmbench -- -replayAutostart YES -replayDrawings off -replayBoxes NO` |
| `launchReplayCommand(udid, { drawings: 'off', fingerSeconds: 60 })` | the same, then `-replayFingerSeconds 60` (a finger recording, below) |

`pushScenario(udid, folder)` and `pullNewestResults(udid, localDir)` wrap them;
`resultFilesFromListing(json)` finds the results files in the listing. The app looks for
`scenario.json` one and two folders deep in `Documents/scenarios/`, so it still loads if
`copy to` puts the folder one level deeper than expected.

The launch arguments start replay straight away with the newest scenario (no taps needed), with the
tap drawings `off`, `hidden` or `visible`, and the button outlines on (`YES`) or off.

## The results file: `results-<yyyyMMdd-HHmmss>.json`

Written into the app's Documents when a run starts, and rewritten after every gesture and screen
change (and every half second when something else changed), so a crash keeps almost everything.
`finished` is `false` until someone leaves replay mode. Times in `…Ms` fields are milliseconds since
the run started, except inside a gesture's samples, where they are milliseconds since the gesture's
first touch. Fields that don't apply are left out. The type is `ReplayResults` in
`src/bench/replay-results.ts`; `parseReplayResults` checks a file and lists every problem.

| Field | Meaning |
|---|---|
| `version` | 1. |
| `phoneUDID` | From the build (`PHONE_UDID`), like the trainer's files. |
| `scenario` | `name`, `createdAt`, `verifiedOnly` of the scenario played. |
| `startedAt`, `updatedAt`, `endedAt` | Times (ISO). `endedAt` only once finished. |
| `startedUptime` | Seconds since the phone booted when the run started. A sample's `timestamp` minus this is seconds into the run. |
| `finished`, `endReason` | `human-exit` when someone held three fingers on the screen; `finger-time-up` when a finger recording's time ran out. |
| `recordedBy` | `"finger"` for a finger reference recording (below); left out for the farm's runs. |
| `screen` | The phone's screen size in points, `scale` and `nativeScale`. |
| `drawings`, `secureLayer`, `boxes` | The tap drawing mode, whether the hide-from-screenshots layer was set up, and whether button outlines were drawn. |
| `autostart` | Started by the launch argument, not by a tap on Start. |
| `visits` | Each screen shown: `screenId`, `atMs`, `reason` (`start` or the action), `fromScreenId`, `gestureIndex` (the gesture that caused it), and `frames` (frame changes: `atMs`, `frame`). |
| `gestures` | Every gesture (below). |
| `typing` | Every change to a comment box: `screenId`, `atMs`, `text` (the whole box after the change), and the change itself (`location`, `length`, `replacement`). |
| `environment` | Environment checks over time (below). |
| `counts` | `taps`, `hits`, `misses` (taps only), `swipes`, `screensShown`, `accessibilityReads`, `hoverEvents`, `keyPresses`. |
| `accessibilityReadTimes` | When each accessibility read happened (ms since the start, the first 5000). |

### A gesture

From the first finger down to the last finger up.

| Field | Meaning |
|---|---|
| `kind` | `tap` (moved under 30 pt, up within 350 ms), `double_tap` (two taps within 450 ms and 50 pt), `long_press` (under 30 pt, held 500 ms or more), `swipe_up` / `swipe_down` / `swipe_side` (moved 60 pt or more), `other`. Like the trainer, a double tap is also saved as its two `tap`s. |
| `screenId` | The screen shown when the gesture started. |
| `startedAtMs`, `durationMs` | When and how long. |
| `fingers` | How many fingers touched. |
| `start`, `end` | Where the first finger went down and came up, in points. |
| `match` | Taps and double taps on a screen with buttons: `control` (the button it landed in, or the nearest one), `hit`, `missDistancePt` (0 for a hit, else points to the box's edge), `centreDistancePt`. |
| `action` | What replay did: `name` (a control, `swipeUp`, `swipeDown`, `doubleTap`, `back`, `tapPast`, `end`) and `target` (the screen shown next). Absent when nothing happened. |
| `samples` | Every touch sample (below). |

A sample has everything an app can read from `UITouch`: `finger` (0 = first finger), `phase`, `tMs`,
`timestamp` (`UITouch.timestamp`), `x`, `y`, `preciseX`, `preciseY`, `radius` (`majorRadius`),
`radiusTolerance`, `force` (left out when the phone has no pressure sensor, as on the XR),
`maximumPossibleForce`, `altitudeAngle`, `azimuthAngle`, `type` (`direct`, `indirect`, `pencil`,
`pointer`), `tapCount`, and `coalesced` / `predicted`: the coalesced and predicted touches iOS gave
with it (`tMs`, `timestamp`, `x`, `y`, `preciseX`, `preciseY`, `radius`, `radiusTolerance`, `force`).

### Environment checks

Each check is recorded when the run starts and again whenever it changes (checked every second and on
iOS's change notifications), as `{ atMs, name, value }`:

| Name | Value |
|---|---|
| `screenCaptured` | `UIScreen.isCaptured`: the screen is being recorded, mirrored or AirPlayed. |
| `sceneCaptured` | `UITraitCollection.sceneCaptureState == .active`: the same, read the way iOS 17+ apps do (`isCaptured` is deprecated since iOS 18). |
| `assistiveTouch`, `voiceOver`, `switchControl` | Those accessibility features are on. |
| `mice` | How many mice/trackpads are connected (`GCMouse`). |
| `hardwareKeyboard` | A hardware keyboard is connected (`GCKeyboard`). |
| `hover` | A pointer hovered (first 50, `x,y state n`); the total is `counts.hoverEvents`. |
| `keyPress` | A hardware key press reached the app (`pressesBegan`). |
| `accessibilityRead` | Something read the screen's accessibility tree (at most one entry a second; the value is the total so far). WDA and XCTest snapshots read it. So does iOS itself, about twice at each change of the comment box, for a finger too (see below). |
| `background` | The app went to the background (`true`) or came back (`false`). |
| `keyboardOpened`, `textReturn` | The comment box got the keyboard; Return was pressed. |
| `screenSizeMismatch` | The phone isn't the scenario's `device` size (414 × 896 points for the XR, 375 × 667 for the SE), so the images don't fill it 1:1. |
| `secureLayerUnavailable` | The hide-from-screenshots layer couldn't be set up; drawings are visible. |
| `missingScreen`, `missingImage` | A scenario problem. |

## Tap drawings and screenshots

The app can draw on top of the screens while the farm works: a dot where each tap landed (green
inside the expected button, red outside, yellow on a screen without buttons), a fading orange trail
along each swipe's real path, optional cyan button outlines, and a small counter (✓ hits, ✗ misses,
▢ screens shown). Three modes:

- **Off**: nothing is drawn. Use this for scored runs until the hidden mode is proven.
- **Live, hidden from screenshots**: the drawings go inside the layer of a secure (password) text
  field. iOS leaves that layer out of screenshots and screen recordings, so the person watching the
  phone sees the dots but a capture shouldn't. Whether the farm's DVT screenshots leave it out too is
  checked in the bench:e2e step. `secureLayer` in the results says if the layer was set up.
- **Live, visible**: drawn normally; they will appear in every capture.

After a run, **Replay taps** on the Replay screen redraws every tap and swipe over each screen that
was shown, swipe left and right between screens.

## Leaving replay mode

Hold **three fingers** on the screen for **2 seconds**. The farm never touches with three fingers.
The results file is finished and the Replay screen shows the run's summary.

## Recording your finger: `npm run bench:finger`

The scorecard compares the farm's touches with a real finger. The best reference is your own finger
scrolling the bench screens, like the real app (the swipe trainer's pad is not a feed). One command
records it:

```sh
npm run bench:finger -- --udid <the XR's UDID> [--app tiktok] [--seconds 60] [--seed N]
```

It builds a feed-order scenario from every confirmed, phone-size screen of the app (as `bench:e2e`
does), pushes it into Farm Bench and launches replay with `-replayFingerSeconds 60`. Then it prints
what to do, and waits.

On the phone, click by click:

1. Before you run the command: unlock the iPhone XR, plug it in (or have it on the same Wi-Fi as
   the Mac), and close any other app. Quit Tailscale / NordVPN on the Mac if they are on.
2. Run the command in a Terminal on the Mac. After a few seconds Farm Bench opens on the phone and
   shows the first screen, with a small grey box at the top: *Recording your finger · starts at your
   first touch · 60 s*.
3. Hold the phone the way you normally do when you scroll.
4. Touch the screen. The box counts down from 1:00.
5. Use it like the real app: swipe up to the next video, sometimes swipe back down, tap or
   double-tap to like, tap the other buttons (save, comment, the + on the profile picture), watch
   some videos a few seconds and skip others fast. When a button has no next screen nothing happens;
   keep going.
6. At 0:00 Farm Bench goes back to its menu by itself. (To stop early, hold three fingers on the
   screen for 2 seconds; that recording is kept too.)
7. Put the phone down. The Terminal says `saved bench-app/recordings/finger-tiktok-<udid>-<time>.json`.

You can also start one on the phone without the Mac: Farm Bench → **Replay** → **Record my finger
(60 s)**. The file then stays in the app's Documents as `results-<time>.json`; copy it to
`bench-app/recordings/` and rename it `finger-<app>-<udid>-<time>.json`.

During a finger recording the tap drawings are off; the countdown sits in the hide-from-screenshots
layer (or on the screen when this iOS has no such layer, which does no harm since no farm capture
runs). The countdown starts at your first touch, so there is no rush after launching. The results
are a normal replay results file with `"recordedBy": "finger"`.

**How the scorecard uses it** (`src/bench/finger-reference.ts`): when `bench-app/recordings/` has at
least one `finger-*.json`, the finger reference comes only from those (the first finger's samples,
coalesced points included, double taps left out); otherwise from the trainer (`trainer-*.json`) and
contact size check (`touchcheck-*.json`) files. The report names the files it used. Re-score an old
run against a new recording with `--rescore`.

**Rebuilding the farm's swipe styles from it**: `bench-app/tools/build_swipe_profiles.py` also reads
the `finger-*.json` files (the first finger's `swipe_up` gestures, coalesced points included) and
writes `src/devices/swipe-profile-data.ts`. The recording doesn't say which finger swiped, so pass
it (or add `"hands": "right thumb"` at the top of the file):

```sh
python3 bench-app/tools/build_swipe_profiles.py --replay-profile right-thumb --dry-run   # look first
python3 bench-app/tools/build_swipe_profiles.py --replay-profile right-thumb
npm run check
```

A style that has finger recordings is built from those only; the other styles keep their trainer
swipes.

**Contact radius changes (vs finger)** (`radius-variation`): the share of the farm's touches whose
contact radius ever differs from the run's most common radius, next to the same share for the
finger. It passes when the two are within 15 points (`radiusVariationMargin`), and is n/a without a
finger reference or with fewer than 4 farm touches. On the XR the finger stays on one quantized
radius (40.11 pt) for every touch, so a farm that never changes radius passes; *Contact radius*
(`radius-range`) is the check that tells WDA's 24.19 pt from a finger. It replaces the old
"Contact radius varies" check, which a real finger would have failed. It is not a known WDA tell;
add it to `LOW_LEVEL_TELLS` if a finger recording ever shows the radius changing.

## Running the end-to-end bench: `npm run bench:e2e`

One command plays a scenario through the **farm's normal code** on the phone and writes a report.
It builds a scenario from your confirmed screens, pushes it into Farm Bench, opens Farm Bench in
replay mode, runs the same agent session as `npm run agent:scroll` (capture → detection →
decision → tap, swipe, type) with the app pointed at Farm Bench, pulls the results back, scores
them and writes `.bench-runs/<time>/report.html`. It exits with 1 when anything fails or got worse
than the last good run.

### Before the first run

1. Farm Bench is installed on the iPhone XR (see `bench-app/README.md`) and you have confirmed
   some screens on the dashboard's **Screens** page.
2. Plug the iPhone into the Mac with the cable and unlock it.
3. Quit Tailscale and NordVPN on the Mac if they are running (they hide the phone from Xcode tools).
4. Open a terminal in the repo folder and start WebDriverAgent yourself, and leave it running:

   ```sh
   npm run wda:service
   ```

   Wait until it says the phone is ready. `worker` and `web` are not needed for the bench.
5. Find the phone's UDID: it is the `udid` of the iPhone XR in `devices.json`.

### Run it

In a **second** terminal, in the repo folder:

```sh
npm run bench:e2e -- --udid <phone-udid>
```

1. Farm Bench opens by itself on the phone and shows the first screen full screen. Don't touch the
   phone; the farm taps, swipes and types on it (about 10 videos, two or three minutes). At the start
   the terminal prints the plan: which video gets which action.
2. When the terminal says `PASS` or `FAIL`, it prints where the report is. Open that
   `report.html` in your browser (double-click it in Finder, under `.bench-runs/<time>/`).
3. To leave replay mode on the phone, hold three fingers on the screen for 2 seconds.

### Instagram and Facebook

The same command with `--app instagram` or `--app facebook` plays that app's confirmed screens
through the farm's Instagram or Facebook code (`src/instagram/agent-adapter.ts`,
`src/facebook/agent-adapter.ts`). Only one app per run, and each app keeps its own baseline.

**What is different from TikTok**

- **Fewer screens.** Instagram has 9 screens in its swipe order once the links below are in (10
  before), so a run carries out 8 videos (9 before): the last screen of the swipe order is the end
  of the feed, shown but not carried out (swiping past it would go nowhere). Facebook has 11, so
  10 videos as usual.
- **Actions.** Like, follow (the white **Suivre** pill next to the creator's name) and comment.
  Neither app can save from the feed or follow from a profile yet: the plan shows those two as
  *not possible* (information only, never a failure).
- **Comments need two links** on the Screens page (below). Without them the plan says *Comment
  (typing): not possible: … link a video's comment to instagram-comment-sheet-empty …*, and the run
  still works with a like and a follow.
- **A comment counts as done once the text is in the box** ("typed; not sent"), as on TikTok: the
  send button only appears in the real app after typing, and the bench shows a still image. The
  farm then swipes the sheet down, which goes back to the video thanks to the second link.
- **A follow shows "not confirmed"**: the screenshot doesn't change after the tap on **Suivre**.
  That is expected on the bench and still counts as done.
- **The session on Farm Bench** attaches to Farm Bench as it is (no relaunch), doesn't tap the
  Reels tab, and has no account to check. Instagram's and Facebook's own screen checks (is it a
  Reel, an ad, a card, a translated caption, is the comment box there) read the bench images
  exactly as they read the real app; `bench:offline` passes on all their confirmed screens.
- **Look-alike screens.** Instagram's `instagram-comment-sheet-empty` is the same picture as
  `instagram-reels-comment-sheet` (a comment sheet left open in the feed, which the farm must skip).
  The bench tells them apart by where they sit: the one in the swipe order is the video the farm
  judged. Two screens of the same Reel (`instagram-reels-reel-progress-17`, `-25` and the liked
  one; `-busy` and `-white`) are never put next to each other, or the farm would take the second
  for a swipe that didn't move.

**Before the first run: the links for comments (and Instagram's liked Reel)**

Open the dashboard (`npm run web` must be running) and click **Screens** in the top bar. For each
line below: click the screen in the list on the left, scroll the right-hand panel down to **What
comes next on the phone**, click **Add a link**, choose the action in the first box and the screen
in the second, then click **Confirm** at the bottom. (Changing a confirmed screen makes it
unconfirmed until you click **Confirm** again; nothing else on the screen changes.)

Instagram:

| Screen | Action | Next screen |
|---|---|---|
| `instagram-reels-reel-busy` | *Tap comment* | `instagram-comment-sheet-empty` |
| `instagram-comment-sheet-empty` | *Swipe down* | `instagram-reels-reel-busy` |
| `instagram-reels-reel-progress-17` | *Tap like* | `instagram-reels-reel-liked-synthetic` |

The sheet in `instagram-comment-sheet-empty` is laurence.trochu's Reel, the one in `-busy`. The
third link makes the synthetic liked Reel the liked version of the Reel it was made from: it then
leaves the swipe order, so the farm can no longer mistake one for the other (they differ only by
the heart).

Facebook:

| Screen | Action | Next screen |
|---|---|---|
| `facebook-reels-reel-count-two-lines` | *Tap comment* | `facebook-comment-sheet-empty` |
| `facebook-comment-sheet-empty` | *Swipe down* | `facebook-reels-reel-count-two-lines` |

(No Facebook Reel screen shows the Reel behind the sheet; any Reel with a comment button works.)

Check: in a terminal, `npm run bench:scenario -- --app instagram` should list no "left out" line for
`instagram-comment-sheet-empty`, and the `bench:e2e` plan should say *Comment (typing): video N
(instagram-reels-reel-busy)* (Facebook: `facebook-reels-reel-count-two-lines`).

A liked version (like `instagram-reels-reel-liked-synthetic`) swipes on like the video it belongs
to: the scenario gives it that video's *Swipe up* and *Swipe down* (printed as `links added`), so
you don't have to add them.

**Running it, click by click**

1. Plug the iPhone XR into the Mac and unlock it. Quit Tailscale and NordVPN on the Mac.
2. In a first terminal, in the repo folder: `npm run wda:service`. Wait until it says the phone is
   ready, and leave it running.
3. In a second terminal, in the repo folder:

   ```sh
   npm run bench:e2e -- --udid <phone-udid> --app instagram
   ```

   (`<phone-udid>` is the XR's `udid` in `devices.json`.)
4. Farm Bench opens by itself on the first Reel. Don't touch the phone. The terminal prints the
   swipe order and the plan, for example *Like: video 2*, *Follow with the +: video 1*,
   *Comment (typing): video 4*. On the comment video the sheet slides up, the keyboard opens, `trop
   bien cette video` is typed, and the sheet is swiped away. A run takes about two minutes.
5. When the terminal says `PASS` or `FAIL`, open the `report.html` it names (Finder, `.bench-runs/<time>/`).
   Check **Actions planned / done**: Like *done*, Follow with the + *done (not confirmed)*,
   Comment *done (typed; not sent)*.
6. Hold three fingers on the phone for 2 seconds to leave replay mode.
7. Do the same with `--app facebook`.

**Saving the first baseline**

The baseline is the last good run, one per app and backend (`instagram/wda`, `facebook/wda`,
`tiktok/wda`, in `.bench-runs/baseline.json`). Later runs of the same app and backend are compared
with it, and a run that got worse fails. Save it only from a run that passed:

```sh
npm run bench:e2e -- --udid <phone-udid> --app instagram --update-baseline
npm run bench:e2e -- --udid <phone-udid> --app facebook --update-baseline
```

`--update-baseline` does nothing when the run failed or used unconfirmed screens
(`--allow-unverified`); the terminal says `baseline updated for instagram/wda` when it saved. Saving
one app never touches another app's baseline.

**Without a phone**: `test/bench-e2e-apps.test.ts` (part of `npm test`) runs this whole path for both
apps on a fake Farm Bench (`test/fake-farm-bench.ts`): the real confirmed screens with the links
above, the farm's real session, detectors, scripted decider and comment flow, then the results,
scorecard, report and baseline. It proves the code path; what only a phone run shows is the real
iOS keyboard over a bench screen (the farm must recognise it to type), WDA's real touches and the
real timings.

### Options

| Option | What it does |
|---|---|
| `--app tiktok\|instagram\|facebook` | Which app's screens to play (default `tiktok`). |
| `--device iphone-xr\|iphone-se3` | Whose screens to play. Default: the phone's own, from its product type (an SE 2nd/3rd gen plays `iphone-se3`, anything else the XR's). The farm session then uses that device's coordinate profile (`iphonexr` / `iphonese3`) whatever devices.json says, so its taps match the images. |
| `--ids a,b,c` | Only these screens, in this order. |
| `--allow-unverified` | Also unconfirmed screens: a dry run (never saved as the baseline). |
| `--videos N` | How many videos the farm carries out (default 10, at most 50; at most one less than the screens in the swipe order, since the last one ends the feed). The plan only uses these videos, so fewer videos can mean fewer actions. |
| `--model-decisions` | Ask the real model (OpenRouter, costs a little, needs `OPENROUTER_API_KEY`) instead of the script. |
| `--backend wda\|ble` | Which pass thresholds to use (below). Today the farm controls the phone through WDA; `ble` is for when the BLE finger exists. |
| `--drawings off\|hidden\|visible` | The tap drawings on the phone (default `hidden`). |
| `--boxes` | Also draw the button outlines on the phone. |
| `--agent-bench <file>` | Fold a saved `npm run agent:bench` output (`... > file.txt`) into the report. |
| `--update-baseline` | After a passing run, save it as the last good run to compare the next ones with. |
| `--seed N` | Another feed order (default 1; the same seed gives the same order). |
| `--rescore <run folder>` | No phone: score an existing `.bench-runs/<time>/` again with today's scoring (below). |

### The swipe order

Without `--ids`, the screens are played **like a feed** (`src/bench/feed-order.ts`), and the order is
printed at the start: first a normal video (screen `feed`, not an ad), then ads, LIVE previews,
follow cards, shop promos and the ads-choice prompt one at a time between normal videos (ads and the
others take turns), never two in a row while there are videos left; the extras go at the end. The
mix is seeded, so every run with the same screens and `--seed` plays the same order. Profiles,
comment sheets and keyboards are never swiped to: they stay in the scenario only when a screen in
the order links to them (`next`), like a liked version of a video. A liked version (any screen
reached from a video by a button, other than a profile, comment sheet or keyboard) gets that video's
*Swipe up* and *Swipe down* unless it has its own, so swiping on it moves on like the real app
(`inheritFeedSwipes` in `src/bench/scenario.ts`, printed as `links added`). Two screens of the same
Instagram Reel (`expect.reelId`) are never next to each other. With `--ids` the order is yours.

### Touches not from the farm

Farm Bench records every touch, also a finger on the phone during the run. Each recorded gesture is
matched to one of the farm's touch requests timed on the Mac (`src/bench/touch-match.ts`): same
moment, within 40 pt of where the request put a finger down, and the same kind (tap or move).
The clocks are lined up from the data (Mac time minus the results' `startedAt`, then an offset: the
phone writes `startedAt` to the whole second, and its clock isn't the Mac's: about a second on the XR
and SE3, half a minute on the 11 Pro Max). A gesture happens somewhere inside its request: at the
start over WDA, at the very end over BLE (the pointer first glides and is checked for 0.3 to 11 s).
So each (request, gesture) pair allows a span of offsets, and the offset used is the one the most
gestures allow. The screenshot-hiding check uses the same offset. The comment flow's tap on the text
box goes through the typing request (`phone.typeText`), which is timed too and matched like
a tap (never used for action latency); the key taps land on the iOS keyboard, which Farm Bench
doesn't see. Gestures no request explains are **not from the farm**: left out of the tap, swipe and
touch-value checks, listed in their own small table in the report (time, kind, place, contact size) and in `scorecard.json` (`scorecard.touchMatch`),
and never fail the run on their own. Contact size is never used to decide (a BLE finger looks like a
finger). Without touch timings every gesture counts as the farm's.

### Re-scoring a run: `--rescore`

```sh
npm run bench:e2e -- --rescore .bench-runs/2026-11-30T09-56-03-438
```

Reads the run folder back (results, scenario, the farm's `agent/` folder, `timings.json`) and writes
`report-rescored.html` and `scorecard-rescored.json` next to the originals. Runs from before
`timings.json` existed get their touch timings back from the old scorecard's latencies. What can't
be measured again (screenshot hiding, the offline suite, capture latency without `timings.json`) is
carried over. The baseline is compared with, never updated. No phone, WDA or devicectl.

### How the farm decides on the bench

By default a **scripted decider** (`src/bench/scripted-decider.ts`, plan in
`src/bench/action-plan.ts`) stands in for the model, so runs are free and every run decides the
same way. Before the run it plans, over the videos the farm carries out (the first `--videos`
screens of the swipe order), **each kind of action once** where the screens allow it:

| Action | Needs on a video in the first `--videos` | The farm does |
|---|---|---|
| Like | a `like` button that is off | watches briefly and likes |
| Save | a `save` button that is off (TikTok only) | watches briefly and saves |
| Follow with the + | a `follow` button | watches fully, then taps the + |
| Follow from the profile | a `profile` button (the creator's name) whose `next.profile` is a creator profile with a `follow` button (TikTok only) | watches fully, opens the profile, taps Suivre, comes back |
| Comment (typing) | a `comment` button whose `next.comment` is a comment sheet with a `textBox` | watches fully, opens the sheet, types `trop bien cette video` |

Each action gets its own video: the earliest one that can take it, the most demanding actions
choosing first (comment, follow from profile, follow +, save, like). When no video is left for the
like, it goes on the saved video (like, then save). The other videos are watched briefly or skipped,
in turn, and screens labelled `skip-…` (and the one-time prompts) are always skipped. The same
screens, `--seed` and `--videos` give the same plan. It is printed at the start of the run, saved as
`plan.json`, and shown in the report as **Actions planned / done**. An action the screens can't
support is shown as **not possible: why** (for example "a TikTok comment sheet screen is missing"):
information only, it never fails the run. A planned action that wasn't done fails the run
(*Planned actions done*). A comment counts as done once its text reached the text box: the bench
shows a still image, so the send button that appears after typing in the real app can't appear on
the bench; the report says "typed; not sent".

With the scripted decider the session carries the plan out exactly (`exactPlan` in
`StartOptions.bench`): no random drops of a like or comment, no comment rate or 5-minute warm-up,
follows not spread over the session, and the follow way (+ or profile) from the plan. Timings still
vary like in a real session. TikTok only comments when the session is started with
`comments: true` (`commentsOptIn` on the adapter); bench:e2e does that when a comment is planned, a
`agent:scroll` and the warm-up always pass it (every scroll mode comments, up to its cap). With `--model-decisions` the model decides and the
session's normal humanising applies (no plan, no planned / done table).

What the session does differently on Farm Bench (only with the bench option, `StartOptions.bench`;
a normal run is unchanged): it attaches to Farm Bench as it is instead of relaunching it (a relaunch
would lose replay mode), skips opening the Reels tab, writes its run folder into
`.bench-runs/<time>/agent/`, and never checks or creates account pauses. There is no account, so no
account check either.

### What the report shows

- **PASS / FAIL** with every reason, and the tags: git commit, a hash of the WDA patches
  (`Patches/*.patch`), phone model, iOS version, backend.
- **Actions planned / done**: each action of the scripted plan, the video it was planned on, done
  or not (with why: not confirmed, the error), or *not possible* and why.
- **Every screen shown**, with the farm's taps (green inside the button, red outside with the
  distance in points), swipe paths (red dashed when the swipe didn't move to the next screen), grey
  dots for touches not from the farm, and the button boxes.
- **Scorecard**: taps in their button, swipes that paged, typed text exactly as meant, decisions vs
  the labels; touch values next to your finger recordings in `bench-app/recordings/` (contact size,
  contact radius changes,
  size tolerance, 8.333 ms sample spacing, repeated coalesced timestamps, predicted touches,
  pressure, tap down time, swipe curve and speed, gaps between actions); environment (screen
  recording, AssistiveTouch, mouse, hover, hardware keys, accessibility reads, staying in front);
  capture and action latency.
- **Swipes**: every farm swipe as the phone measured it (duration, straight distance, speed, peak
  speed, curvature, start → end, paged or not), with the farm's median, the finger's median and the
  finger's 25–75 % under it, and a small chart of speed against curvature (orange: farm, grey:
  finger, dashed box: the finger's middle half of each). Speed is straight distance over duration,
  peak speed the fastest stretch of 16 ms or more, curvature the furthest point from the straight
  line over its length (`speed`, `peakSpeed`, `curvature` in `src/bench/finger-reference.ts`).
- **Drawings hidden from captures: yes / no**: every capture the farm took is compared with the
  screen's own image where the counter and the tap dots are drawn. With `--drawings visible` this
  should say "no" (a good way to check the check).
- The **offline suite** on the same app's confirmed screens, the `agent:bench` output if given, and
  the comparison with `.bench-runs/baseline.json` (regressions in red).

**Swipe speed, swipe curvature and tap down time** pass when the farm's median is inside the
finger's 25–75 % (`middleRange`), widened by `rangeMargin` (15 %). Contact radius and tolerance
keep the wider 5–95 %. The wide range let swipes a third slower and half as curved as the finger's
pass; with the middle half, the runs of 2026-11-30 fail (speed 0.65 pt/ms, curvature 0.019 against
the finger's 0.80–1.20 and 0.036–0.074).

What the phone measures for a swipe is the whole time the finger is down: WDA plays the farm's
actions as one XCTest event path, so the touch-down pause before the finger moves counts. The
farm's `humanSwipe` (`src/devices/humanize.ts`) therefore takes its duration as finger down to lift,
pause included (request → measured factor 1; in those runs each swipe lasted its requested movement
time plus the 30–160 ms pause, mean 84 ms, nothing else added).

Each check is **pass**, **FAIL**, **known** or **info**. *Known* means the backend is known to fail
it and it doesn't fail the run: with `--backend wda`, the low-level touch values (fixed contact
size, zero tolerance, synthetic sample timing, no predicted touches, no pressure) are known WDA
tells. With `--backend ble` five are known BLE tells (zero radius tolerance, almost no predicted touches, a mouse connected, hover events: iOS sees the AssistiveTouch pointer; and action latency, since each touch wakes, finds and glides the pointer, p90 ~5.6 s); the rest must pass. The thresholds are in one place: `BENCH_THRESHOLDS`
in `src/bench/scorecard.ts`.

**Accessibility tree reads** counts only the reads away from typing, and must be 0 on every backend
(WDA included: the farm's WDA makes none). Typing in the comment box makes iOS read the tree about
twice per change of the text, for a person's finger too: 10 letters typed by finger on the XR gave
20 reads, none before the first letter (`bench-app/recordings/typing-reads-finger-…json`, not in git), the same
rate as WDA (21 changes, 42 reads) and BLE. The results file lists when each read happened
(`accessibilityReadTimes`, ms since the start, the first 5000); a read within 250 ms after a text change
(`TYPING_READ_WINDOW_MS`; measured 8–56 ms) is iOS's own and is shown in the check's note, not counted. Results from an
older Farm Bench have the total only: with typing in the run the check is `n/a`.

### Files of a run

```
.bench-runs/
  baseline.json            the last good run per app and backend (--update-baseline)
  <time>/
    report.html            the report
    scorecard.json         everything the report shows, as data
    timings.json           the capture and touch timings the bench took on the Mac (for --rescore)
    plan.json              the scripted plan (each action once); --rescore shows planned / done from it
    report-rescored.html, scorecard-rescored.json   written by --rescore
    scenario/<name>/       the scenario that was pushed
    results/results-….json the replay results pulled from the phone
    agent/                 the farm session's run folder (frames, decisions.jsonl, its own report)
```
