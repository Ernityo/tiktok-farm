# Farm Bench

The iOS test app for the farm (it used to be called Swipe Trainer). The first screen is a menu:

- **Swipe trainer**: records your real swipes and double taps (below).
- **Contact size check**: compares a real finger with a WDA tap (below).
- **Replay**: shows verified TikTok / Instagram / Facebook screens full screen for the farm to work on, and records every touch (below).

The swipe trainer asks you to swipe up and double tap in different positions and hand setups, and saves every touch to a JSON file. Nothing is sent to the phone's apps, and no input is injected, so the data is your real touch.

Each session file is tagged with the phone's UDID (type it in the app). Files are saved to `recordings/` in the repo after you copy them off the phone.

## One-time setup

The project file is generated from `project.yml` with XcodeGen (already installed here: `brew install xcodegen`).

```sh
cd bench-app
xcodegen generate
```

## Moving from Swipe Trainer (do this once, before installing)

Farm Bench has a new bundle ID (`com.example.farmbench`), so the phone installs it as a new app next to the old **Swipe Trainer**. The old app's recordings do not move over by themselves.

1. Plug the iPhone into the Mac and unlock it.
2. Open **Finder**, click the iPhone in the sidebar, then the **Files** tab.
3. Open **Swipe Trainer** and drag every `trainer-….json` and `touchcheck-….json` file to `bench-app/recordings/` in the repo.
4. Check the files are there in `bench-app/recordings/`.
5. On the phone, press and hold the **Swipe Trainer** icon, tap **Remove App**, then **Delete App**.
6. Install Farm Bench with the steps below.

## Install on your phone (click by click)

1. Plug the iPhone into the Mac and unlock it. If it asks "Trust This Computer?", tap **Trust**.
2. Turn off Tailscale / NordVPN while you do this. They break the Xcode ↔ iPhone link (see the memory note).
3. Double-click `FarmBench.xcodeproj` to open it in Xcode.
4. In the left sidebar, click the blue **FarmBench** project, then the **FarmBench** target.
5. Open the **Signing & Capabilities** tab.
6. Tick **Automatically manage signing**, then pick your Apple ID under **Team**. If the bundle ID is taken, change `com.example.farmbench` to something unique (for example `com.yourname.farmbench`).
7. In the top toolbar, click the device menu and pick your iPhone (not a simulator).
8. Press the **Run** ▶ button.
9. On the phone, the first launch may say the developer is untrusted. Go to **Settings → General → VPN & Device Management**, tap your Apple ID, then **Trust**. Launch the app again.

## Rebuild for another phone (terminal)

iOS doesn't let apps read their own UDID, so the build takes it from `PHONE_UDID`. Build, install and launch in one go:

```sh
cd bench-app
UDID=<phone-udid>   # the phone's UDID from devices.json
xcodebuild -project FarmBench.xcodeproj -scheme FarmBench -destination "id=$UDID" \
  -allowProvisioningUpdates DEVELOPMENT_TEAM=<your-team-id> PHONE_UDID=$UDID \
  -derivedDataPath build/DerivedData build
xcrun devicectl device install app --device $UDID build/DerivedData/Build/Products/Debug-iphoneos/FarmBench.app
xcrun devicectl device process launch --device $UDID com.example.farmbench
```

## Recording a session

1. Open **Farm Bench** and tap **Swipe trainer**. The UDID field is already filled in, because the build sets it from the phone's UDID. To build for a different phone, see "Rebuild for another phone" below.
2. Tap **Start**.
3. Read the instruction at the top (for example "Lying on your side in bed, phone in right hand, right thumb"). Do the gesture on the screen:
   - **Swipe up** to go to the next video.
   - **Double tap** to "like" (a heart appears).
4. Each step asks for 10 counted gestures. Only the gesture the step asks for counts. Others are still saved but marked as not counted.
5. Use **Skip** to move on, or **Stop** to end early. **Close** (top left, before you start) goes back to the menu.
6. When finished, the screen shows the file name. Tap **Share file** to send it, or copy it off the phone with Finder (below).

### Copy the file to the Mac

1. Plug the phone into the Mac.
2. Open **Finder**, click the iPhone in the sidebar, then the **Files** tab.
3. Open **Farm Bench** and drag the `trainer-….json` file to `bench-app/recordings/` in the repo.

## Contact size check

Compares what an app can read from a real finger and from a WDA tap.

1. On the menu, tap **Contact size check**.
2. Leave **Me** selected and tap and swipe in the coloured area about 10 times each.
3. Switch to **WDA**, then have WDA tap and swipe inside the coloured area.
4. The table at the top counts taps and swipes and shows, for each side, every distinct contact size, size tolerance, touch type and pressure seen while the finger was down. Identical columns mean an app can't tell the two apart from these values.

Each check is saved as `touchcheck-<udid>-<time>.json` (share icon at the top, or copy it off with Finder like a session file).

## Replay mode

Replay shows real app screenshots full screen, exactly like the real app would look, so the farm can tap and swipe on them. Every touch is recorded to a `results-….json` file. The formats are in [docs/bench-replay.md](../docs/bench-replay.md).

### 1. Make a scenario on the Mac (I can do this for you)

A scenario is the list of screens to show. In the repo folder, run:

```sh
npm run bench:scenario -- --app tiktok
```

Only screens you confirmed on the dashboard's **Screens** page are used. To try it before confirming any, add `--allow-unverified` (a test only, not a real run). It prints the folder it wrote, `.bench-runs/scenarios/<name>/`.

### 2. Put the scenario on the phone

The easy way: ask me (Claude) to push it, or let `bench:e2e` do it. It is one terminal command, printed by `npm run bench:scenario -- --udid <phone-udid>`.

By hand with Finder, if you prefer:

1. Plug the iPhone into the Mac and unlock it.
2. On the Mac, make an empty folder called `scenarios` (for example on the Desktop) and drag your scenario folder from `.bench-runs/scenarios/` into it.
3. Open **Finder**, click the iPhone in the sidebar, then the **Files** tab.
4. Drag the `scenarios` folder onto **Farm Bench** in the list, and wait for the copy to finish.

The app always plays the newest scenario it finds.

### 3. Start replay

1. Open **Farm Bench** on the phone and tap **Replay**.
2. Under **Scenario**, check the name is the one you just made. If not, tap **Look again**.
3. Under **Drawings**, pick one:
   - **Off**: nothing is drawn (use this for real test runs for now).
   - **Live, hidden from screenshots**: dots and trails you can see, which should not show up in screenshots.
   - **Live, visible**: dots and trails that show up everywhere.
4. Turn on **Show button outlines** if you want to see the button boxes (only with drawings on).
5. Tap **Start**. The first screen fills the whole screen: no clock, no battery, no bar at the bottom.
6. Tap, double tap and swipe like in the real app: tap the heart to like, swipe up for the next screen, swipe down to go back. A tap lands as a green dot when it's inside the button, red when it's outside. The small box at the bottom left counts ✓ inside, ✗ outside and ▢ screens.
7. On a comment screen, tap the comment box: the real keyboard opens and what you type is recorded.

### 4. Leave replay

Hold **three fingers** flat on the screen for **2 seconds**. You are back on the Replay screen, which shows the run's numbers.

- **Replay taps** shows every screen you saw with all your taps and swipes drawn on it. Swipe left and right to move between screens; **Done** closes it.
- **Share results** sends the `results-….json` file, or copy it off with Finder like a session file (drag it out of **Farm Bench** to `.bench-runs/results/` in the repo).

### Test: are the dots hidden from screenshots?

1. Go to the Replay screen, pick **Live, hidden from screenshots**, and tap **Start**.
2. Tap the screen a few times, so you see some dots.
3. Take a normal screenshot: press the **side button** and **volume up** at the same time, then let go.
4. Tap the small screenshot preview that appears in the corner and look at it:
   - **No dots in the screenshot** (but you still see them on the phone): the trick works for iOS screenshots.
   - **Dots in the screenshot**: it doesn't work on this iOS version. Use **Off** for test runs.
5. Close the preview (**Done** → **Delete Screenshot**), then hold three fingers for 2 seconds to leave.
6. Tell me what you saw. The farm's own screenshots (the ones it uses to see the screen) are checked separately, in the next step.

### Start replay from the Mac

The farm starts replay straight away, without tapping Start, by launching the app with:

```sh
xcrun devicectl device process launch --device <phone-udid> --terminate-existing com.example.farmbench \
  -- -replayAutostart YES -replayDrawings off -replayBoxes NO
```

`-replayDrawings` is `off`, `hidden` or `visible`. Add `-replayFingerSeconds 60` for a finger recording (below).

### Record my finger

The farm's touches are compared with your own finger scrolling these screens. The easy way is from
the Mac: `npm run bench:finger -- --udid <phone-udid>` pushes the screens, opens Farm Bench and tells
you what to do (full steps in [docs/bench-replay.md](../docs/bench-replay.md#recording-your-finger-npm-run-benchfinger)).

On the phone alone:

1. Open **Farm Bench** → **Replay**.
2. Tap **Record my finger (60 s)**. The first screen opens with a small grey box at the top.
3. Hold the phone like you normally do and touch the screen: the box counts down from 1:00.
4. Scroll, like and tap the buttons like you normally would, until 0:00. Farm Bench goes back to the
   Replay screen by itself (three fingers for 2 seconds stops early). **Last run** says *Recorded by:
   your finger*.
5. Tap **Share results**, AirDrop the file to the Mac, put it in `bench-app/recordings/` and rename
   it `finger-tiktok-<udid>-<time>.json`.

No tap drawings are shown during a finger recording, and the countdown is in the layer iOS leaves out
of screenshots.

## What is in the file

- `phoneUDID`, `startedAt`, screen size, and the step list.
- `gestures`: one entry per gesture, with the step's position and hands, the gesture asked for, what was detected (`swipe_up`, `swipe_down`, `swipe_side`, `tap`, `double_tap`, `other`), whether it counted, and the raw touch samples (time, x/y in points, x/y as a 0–1 fraction of the screen, finger radius and its tolerance, touch type, and force if the phone reports it).
- A double tap is saved twice: once as a `tap` for each finger-down, and once as a `double_tap` combining both. Use `double_tap` for training.

## Limits

- It records the first finger that touches the screen. If you hold the phone and a resting finger touches the screen first, the trainer follows the next finger that starts moving. If the swiping finger lands first and the holding finger lands while it is still, the holding finger may be picked up by mistake. Note this in the session if it happens.
- The phone can't tell which hand is touching it. The hand setup comes from the step's instruction, so follow it closely.
- Customise the positions and hand setups in `FarmBench/Steps.swift`.
