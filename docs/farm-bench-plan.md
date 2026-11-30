# Farm Bench plan

Branch: `farm-bench`. Phone: iPhone XR only (828×1792 px, 414×896 pt, scale 2).

Farm Bench is the end-to-end test that runs before anything goes to production. It answers two
questions in one run:

1. **Does the farm do the right thing?** It sees verified TikTok / Instagram / Facebook screens,
   detects the right state, and taps the right control.
2. **Does it look human?** Every touch is recorded with what an app can read (`UITouch`) and scored
   against real finger recordings.

It has three parts:

- **Farm Bench app** (`bench-app/`, was `trainer-app/`): the iOS app on the phone. It keeps the
  swipe trainer and the contact size check, and adds a replay mode that shows verified screens.
- **Verified screens** (`test/bench-screens/`): real screenshots with confirmed labels, reviewed in
  the dashboard, used offline by `npm test` and on the phone by replay mode.
- **`npm run bench:e2e`**: drives replay mode through the normal farm code and writes an HTML
  report. A non-zero exit code means a regression.

## How the work is run

A coordinator (the main Claude session) runs one subagent per step. Each subagent:

- works on branch `farm-bench`, stays in its step's scope, and makes its own commits;
- runs `npm run check` before each commit (and an iOS compile check when it touched Swift:
  `xcodebuild -project bench-app/FarmBench.xcodeproj -scheme FarmBench -destination 'generic/platform=iOS' CODE_SIGNING_ALLOWED=NO build`);
- **never drives a phone** (no WDA taps, no app launches, no installs) and never starts the
  long-running services (`wda:service`, `worker`, `web`); the user runs those;
- ends with a short report: what changed, commits, what was checked, and anything the user must
  do on the phone.

The coordinator reviews each step (diff, `npm run check`, compile check) before the next one starts.
On-phone checks are listed at the end of each step for the user.

## Step 1: Rename the trainer app to Farm Bench

- `git mv trainer-app bench-app`; target, scheme and folder `TrainerApp` → `FarmBench`;
  `CFBundleDisplayName` "Farm Bench"; bundle ID `com.example.farmbench`; regenerate the project with
  XcodeGen (`xcodegen generate` in `bench-app/`).
- The first screen becomes a menu: **Swipe trainer**, **Contact size check**, **Replay** (placeholder
  until step 4).
- Update every reference: README (click-by-click install steps, new names), `tools/build_swipe_profiles.py`
  paths, `src/devices/swipe-profile-data.ts` comments, docs, `.gitignore`.
- Keep `recordings/` and file formats unchanged so old recordings still load.
- User on the phone: copy any recordings still on the phone off with Finder **before** installing,
  because the new bundle ID is a new app; then delete Swipe Trainer.

## Step 2: Verified screens and the dashboard review page

**Format.** `test/bench-screens/manifest.json` plus images under `test/bench-screens/<app>/`.
One entry per screen:

```jsonc
{
  "id": "tiktok-feed-normal-1",
  "app": "tiktok",                    // tiktok | instagram | facebook
  "device": "iphone-xr",              // images are 828×1792, shown 1:1 on the phone
  "screen": "feed",                   // feed, ad, live-preview, shop-promo, follow-card, comment-sheet,
                                      // ads-choice, consent, own-profile, creator-profile, keyboard, ...
  "image": "tiktok/feed-normal-1.png",
  "controls": {                       // boxes in points [x, y, w, h], with on/off state
    "like": { "box": [370, 420, 40, 40], "on": false },
    "comment": { "box": [...] }, "save": { "box": [...] }, "share": { "box": [...] },
    "follow": { "box": [...] }, "profile": { "box": [...] }
  },
  "expect": {                         // what the detectors must say
    "isAd": false, "shop": false, "noControls": false,
    "progress": 0.25,                 // optional
    "decision": "watch"               // watch | skip-ad | skip-card | tap-past | ...
  },
  "next": {                           // replay mode: which screen to show after an action
    "like": "tiktok-feed-normal-1-liked",
    "swipeUp": "tiktok-feed-normal-2"
  },
  "source": { "run": ".agent-runs/...", "video": 12 },  // or "fixture": "test/fixtures/..."
  "verified": { "by": "user", "at": "2026-11-30" }        // absent = not verified, not used
}
```

**Seed.** Import the existing images in `test/fixtures/` (tiktok-feed, tiktok-ads, tiktok-consent,
tiktok-account, tiktok-profile, instagram-reels, facebook-reels, comment-sheet, keyboard) as
unverified entries, with labels prefilled from what the current detectors return. Keep
`test/fixtures/` as is; existing tests keep working.

**Promote.** A CLI `npm run bench:promote -- .agent-runs/<run> <video>` turns a dataset row
(`docs/dataset.md`: frame, OCR, templates, taps with targets, outcome) into an unverified entry with
prefilled labels.

**Review page** in the web dashboard (`static/dashboard`, served by `src/api/server.ts`):
a list of entries (filter by app, screen, verified or not); one entry shows the image at real size
with control boxes drawn, labels and `expect` editable, drag to move or resize a box, **Confirm**
sets `verified`, **Reject** removes the entry. Writes go to `manifest.json` through a small API route.
Beginner friendly: plain labels, no jargon.

## Step 3: Offline suite (`npm test`)

`test/bench-screens.test.ts`: for every verified entry, run every detector that applies (ad detection,
engagement controls / rail icons, follow button, video progress, consent / ads-choice, comment sheet,
screen keyboard, account / profile, Facebook / Instagram screen checks) and compare with `controls`
and `expect` (box centres within a tolerance, states, flags, decision). A failure names the entry,
the detector and the difference. Adding a test = adding a verified manifest entry.

## Step 4: Replay mode in the app

- The Mac pushes a scenario (manifest subset + images) into the app's Documents with
  `xcrun devicectl device copy to --domain-type appDataContainer`; the app reads it and shows the
  first screen full-screen at 1:1 with the status bar hidden, so a capture matches the original image.
- Every touch is recorded (all `UITouch` fields as in the contact size check: radius, tolerance,
  force, type, timestamps, coalesced and predicted touches) and matched to the screen's control boxes.
- Reactions follow `next`: tap a control → its target screen (e.g. liked variant); swipe up / down →
  next / previous screen; tap-past screens → back to the feed. Double tap on the video = like.
  Video progress: a screen can list several frames shown in sequence over time.
- Comment sheet screens get a real `UITextField` over the input box, so the real iOS keyboard opens;
  the typed text is recorded.
- Environment checks recorded per run: `UIScreen.isCaptured`, `UIAccessibility.isAssistiveTouchRunning`,
  `GCMouse` connected, hover events, hardware key presses (`pressesBegan`), accessibility tree reads.
- **Live tap drawings**: dots where each tap landed (green inside the expected box, red outside),
  fading swipe trails along the real path, optional outlines of the control boxes, and a small
  hits / misses / screen counter. The drawings must not appear in the farm's screenshots: try the
  secure-layer trick (content inside a secure `UITextField` layer is left out of screenshots and
  recordings). If it doesn't hide them from the DVT screenshot, drawings stay off during a scored run
  and the app replays all taps at the end.
- Results are written to `results-<time>.json` in Documents, pulled back with `devicectl device copy from`.

## Step 5: `npm run bench:e2e` and the report

- `npm run bench:e2e -- --udid <xr> [--app tiktok|instagram|facebook] [--scenario <name>]`.
- Pushes the scenario, launches Farm Bench with `devicectl`, then runs the normal farm code with
  `TIKTOK_BUNDLE_ID` / `INSTAGRAM_BUNDLE_ID` / `FACEBOOK_BUNDLE_ID` pointed at Farm Bench, so capture
  → detection → decision → tap runs unchanged. Pulls the results when done.
- **Scorecard**: per tap, the miss distance in points and hit / miss; per swipe, did it page; typed text
  exact; touch values compared with the finger recordings in `bench-app/recordings/` (contact size,
  tolerance, 8.333 ms cadence, coalesced timestamps, predicted touches, pressure shape, tap down
  time, swipe curve and speed, gaps between actions); environment checks; action and capture latency.
  Pass thresholds per control backend (hardened WDA is expected to fail the low-level `UITouch` tells).
- **HTML report**: every screen with tap dots, swipe trails, control boxes and miss distances, the
  scorecard tables, and a comparison with the last good run (`.bench-runs/baseline.json`), tagged
  with git SHA, WDA patch hash, phone model and iOS version. Exit code 1 on any regression.
- Folds in the offline suite (step 3) and `agent:bench` results when given, so one report covers the
  whole stack.

## Later

Fault injection during long runs (WDA killed, BLE drop, lock, banners, network loss, cable unplug),
more phone models, and the optional 5-video smoke test on the real apps.
