# Verified screens (`test/bench-screens/`)

Farm Bench tests the farm on real screenshots of TikTok, Instagram and Facebook. Each screenshot
comes with **labels**: where the buttons are, and what the farm should conclude about the screen.
A person checks the labels on the dashboard and **confirms** them. Only confirmed screens are used
by the tests (`npm test`) and by the Farm Bench app's replay mode.

## Where things are

- `test/bench-screens/manifest.json`: the list of screens and their labels.
- `test/bench-screens/<app>/`: the images (`tiktok/`, `instagram/`, `facebook/`).
- `src/bench/screens.ts`: the format, and the code that reads, checks and writes the manifest.

## Coordinates

Boxes are in **points**, measured from the top-left corner of the screen, like every tap in the
farm. The iPhone XR is 414 × 896 points. Its screenshots are 828 × 1792 pixels: 2 pixels per point.
The iPhone SE (2nd/3rd gen, device `iphone-se3`) is 375 × 667 points, 750 × 1334 pixels.
To turn a pixel position on the image into points, divide it by 2.

## One screen in the manifest

```jsonc
{
  "version": 1,
  "screens": [
    {
      "id": "tiktok-feed-normal-1",          // unique; lowercase letters, digits and dashes
      "app": "tiktok",                       // tiktok | instagram | facebook
      "device": "iphone-xr",
      "screen": "feed",                      // what kind of screen it is (see below)
      "image": "tiktok/feed-normal-1.png",   // inside the app's folder
      "size": { "width": 828, "height": 1792 },  // the image's real size in pixels
      "controls": {                          // the buttons on screen
        "like": { "box": [363, 452, 40, 40], "on": false },  // [x, y, width, height] in points
        "save": { "box": [363, 583, 40, 40], "on": false }
      },
      "expect": {                            // what the farm's checks must say
        "isAd": false,
        "noControls": false
      },
      "next": { "like": "tiktok-feed-normal-1-liked", "swipeUp": "tiktok-feed-normal-2" },
      "source": { "fixture": "test/fixtures/tiktok-feed/feed-normal-1.png" },
      "verified": { "by": "user", "at": "2026-11-30" }
    }
  ]
}
```

### The fields

| Field | Meaning |
|---|---|
| `id` | A unique name for the screen. |
| `app` | Which app the screenshot is from. |
| `device` | The phone it was taken on: `iphone-xr` or `iphone-se3` (`BENCH_DEVICES` in `src/bench/screens.ts`). A scenario only uses one phone's screens. |
| `screen` | What kind of screen it is. Names in use: `feed` (a normal video), `ad`, `live-preview`, `shop-promo`, `follow-card`, `suggestion-card`, `comment-sheet`, `keyboard`, `ads-choice`, `own-profile`, `creator-profile`, `home-feed`, `ad-browser`, `other`. A new kind of screen just gets a new name. |
| `image` | The image file, relative to `test/bench-screens/`. |
| `size` | The image's real size in pixels. The checks make sure it matches the file. |
| `offlineOnly` | "Computer test only": the offline tests on the computer use the screen, but replay mode never shows it on the phone. **Required** when the image is not 828 × 1792 pixels (the phone can't show it 1:1; set automatically). **Optional** on a phone-size image: tick **Computer test only** on the Screens page when the image is fine for the computer test but bad on the phone (for example, mostly blacked out). Ticking or unticking it keeps a confirmed screen confirmed, because it doesn't change the labels. |
| `controls` | The buttons, by name, each with a `box` (`[x, y, width, height]` in points) and, for buttons that turn on and off (a red heart, a yellow bookmark), `on`. |
| `expect` | What the farm's checks must say about the screen. Every field is optional: leave out what doesn't apply. |
| `next` | For replay mode: which screen to show after an action. The action is a control name or a gesture: `swipeUp`, `swipeDown`, `doubleTap`, `back`. See [bench-replay.md](bench-replay.md). |
| `source` | Where the image came from: `{ "fixture": "test/fixtures/..." }`, `{ "run": ".agent-runs/...", "video": 12 }` for a frame from an agent run (with `file` when it is not the video's own frame), or `{ "file": ".wda/..." }` for any other screenshot (path from the repo's top folder). |
| `note` | Free text for people. |
| `verified` | Who confirmed the labels and when (`YYYY-MM-DD`). **Absent = not checked yet**, and then the screen is not used. |

### Control names

`like`, `comment`, `save`, `share`, `follow` (TikTok's red + on the avatar, Instagram/Facebook's
"Suivre" pill, or the Follow button on a TikTok profile), `profile` (the creator's name, which opens
their profile), `switcher` (the ▼ that opens TikTok's account switcher), `genericAds` ("Sélectionner"
under "Pubs génériques" on TikTok's ads-choice screen), `textBox` (the empty comment box's placeholder
text), `send` (the comment send button), `video1`… (the first row of videos on a TikTok profile).

### `expect` fields

| Field | Meaning |
|---|---|
| `isAd` | It is an ad. |
| `shop` | The caption says it's a TikTok Shop / paid commission post. |
| `noControls` | The like button column was **not** found. |
| `progress` | How much of the video has played, 0 to 1. |
| `decision` | What the farm must do without asking the model: `skip-ad`, `skip-shop`, `skip-card` (not a video), `skip-foreign` (translated caption), `tap-past` (a one-time prompt to tap through), or `watch`. Leave it out when the model decides. |
| `reelId` | Instagram's "Reel de <account>" name. |
| `translated` | Facebook shows "Afficher l'original" (the caption was translated). |
| `handle` | The @handle on a profile screen. |
| `following` | On a creator's profile: this account already follows them. |
| `keyboard` | The keyboard on screen: `closed`, `unknown`, or `<layout>/<layer>` (e.g. `iphone828-fr-azerty-light/lower`). |

## The checks

The manifest is checked every time it is read or saved (and by `npm test`). The checks refuse:

- two screens with the same `id`;
- an image that is missing, unreadable, outside the app's folder, or not the size the manifest says;
- an image that is not 828 × 1792 without `offlineOnly` (a phone-size image may have it or not);
- a box that is not fully inside the phone's point screen (414 × 896 on the XR, 375 × 667 on the SE);
- a `next` link to a screen that isn't in the manifest, or from an action that is neither a control
  of the screen nor a gesture;
- any field with the wrong type or an unknown name.

## Adding screens

### From the test fixtures: `npm run bench:seed`

Copies the screenshots in `test/fixtures/` into `test/bench-screens/` (the fixtures themselves are
not changed) and prefills the labels with what the farm's detectors say about each image today.
Screens already in the manifest are left alone. `npm run bench:seed -- --refresh` runs the detectors
again on the screens that are not confirmed yet.

- The detectors give the centre of each button. The box around it starts at a fixed size (40 × 40
  points for TikTok's like button, for example); adjust it on the review page.
- What a detector can't tell is left out, not guessed.
- The screen name comes from the fixture's file name when it says it (`live-preview-1.png`), and
  from the detectors otherwise.
- `test/fixtures/tiktok-progress/` is not imported: it only holds strips of the progress bar, not
  whole screens.
- Many TikTok fixtures are partly blacked out (only the caption area, or only the button column, is
  kept), so a detector that reads the blacked-out part finds nothing there.

All seeded screens are **not confirmed**. Check each one on the review page.

### Any other screenshot: `npm run bench:seed -- --files <list.json>`

Adds screenshots that are not test fixtures, prefilled by the detectors in exactly the same way.
The list is a JSON file like this (paths from the repo's top folder):

```json
[
  { "id": "tiktok-full-ad-booking", "file": ".wda/detect-check-1795595309822-raw.png", "screen": "ad",
    "note": "Uncut original. Full version of: tiktok-ads-ad-booking, tiktok-feed-ad-shifted-down." }
]
```

- `id` must start with the app (`tiktok-`, `instagram-`, `facebook-`). The image is **copied** (never
  moved) to `<app>/<id without the app>.png`, so `tiktok-full-ad-booking` becomes
  `tiktok/full-ad-booking.png`.
- `screen` (optional) is the kind of screen; without it the detectors name it.
- `note` (optional) is shown on the review page.
- `source` becomes `{ "file": "<the file you gave>" }`. The screen is **not confirmed**.
- An id that is already in the manifest is left alone (add `--refresh` to prefill an unconfirmed one again).

### From an agent run: `npm run bench:promote -- .agent-runs/<run> <video>`

Takes one video of a doomscroll run (`.agent-runs/<run>/`, see [dataset.md](dataset.md)) and adds
the frame the decision was made on as a new, unconfirmed screen. The labels come from that video's
line in `decisions.jsonl`:

- the buttons found right before each tap (`actions.taps`), with their on/off state then;
- the button column icons the template matches found (`templates`, only the ones that passed), and
  their on/off state from the pixel checks (`pixels`);
- the session's checks: ad, shop post, no button column, Instagram's Reel name, and the rule that
  skipped the video (`decision`, `checks.autoSkip`).

When TikTok's ads-choice prompt was tapped past before that video, the prompt's screenshot is added
too, with its "Pubs génériques" button and a `next` link to the video. Promoting the same video twice
is refused. Example:

```sh
npm run bench:promote -- .agent-runs/2026-11-29T12-56-02-908Z-tiktok-francois2k 3
```

## The offline tests: `npm test` and `npm run bench:offline`

`test/bench-screens.test.ts` runs the farm's detectors on every **confirmed** screen (the same
detectors `bench:seed` uses, `src/bench/prefill.ts`) and compares their answers with the labels
(`src/bench/compare.ts`), one subtest per screen:

- each button a detector reads: the point the farm would tap must land **inside** the box, or within
  **6 points** of its centre for a small box (`CENTRE_TOLERANCE_PT`). The same rule replay mode uses
  to score a tap. A wide box (the creator's name) passes even though the farm taps near its start.
  Its on/off state must match when the label has one. A button the detector finds that isn't labelled fails too. Buttons no detector reads (TikTok's `share`, say)
  are only for replay mode and aren't compared;
- each `expect` field the label has (`progress` within **0.03**, `PROGRESS_TOLERANCE`);
- the decision, always: it comes from the session's own rules (`frameAutoSkip` in
  `src/agent/plan.ts`, with the app adapter's `inspect`, and the app's one-off screens for
  `tap-past`). No `decision` in the label (or `watch`) means the model decides, so a skip made in
  code fails.

Which detectors run comes from the screen's name: `ads-choice`, `own-profile`, `creator-profile`,
`comment-sheet` and `keyboard` have their own; every other name is something seen in the feed and
gets the feed's detectors (a comment sheet left open in the feed is `comment-sheet-in-feed`, and must
read as a card).

A failure names the screen, the field, the detector, and what was expected and found:

```
tiktok-feed-normal-1: controls.like.centre [engagement-controls]: expected (383.0, 472.0), got (383.0, 502.0) (30.0 pt from the box centre, outside the box (tolerance 6))
```

`npm run bench:offline` runs the same comparison over **all** screens (or `-- --verified-only`,
`-- --app tiktok`), prints a table per app (pass / fail per field) and every mismatch, and with
`-- --json <file>` writes the results. It exits with 1 only when a confirmed screen fails. Each
screen takes 1 to 2 seconds of OCR; the 66 seeded screens take about 40 seconds.

## Deliberate "no buttons" screens

Some confirmed screens say **no buttons** even though buttons are visible. The farm is meant to
tap nothing there:

- **Facebook Reel with a white video behind the icons** (`facebook-reels-reel-white-behind-rail`):
  on white, the like state can't be read reliably, so the detector gives up rather than guess
  (`src/facebook/reels-controls.ts`, test "a white background behind the rail is skipped rather than
  guessed"). The Reel is watched and swiped past with no like, comment or follow. Six Reels in a row
  without buttons stop the session (`MAX_REELS_WITHOUT_RAIL` in `src/facebook/reels-doomscroll.ts`).
- **Blacked-out TikTok fixtures** (`tiktok-ads-*`, `tiktok-feed-*`, 25 screens): the old tests blacked out
  everything except the area they check, so the button column is gone. The labels describe the
  image as it is. LIVE previews, follow-back cards and the TikTok Shop invite never have buttons.
  All 25 are ticked **Computer test only**: they still run in the computer test, but a mostly black
  screen is useless on the phone, so replay mode leaves them out. (They were found by a simple
  rule: a phone-size TikTok image where more than a quarter of the pixels are pure black.)
- **Their uncut originals** (`tiktok-full-*`, 18 screens) are the same screenshots before they were
  blacked out, found in `.wda/` and added with `bench:seed -- --files`. Here the button column is
  visible, so their labels are different from the cut versions (a video now has its like, comment,
  save and follow buttons). Each one's note says which cut screens it is the full version of; when two
  cut screens came from the same screenshot, it was added only once. They start **not confirmed**:
  check them on the Screens page like any new screen. These are the ones to use for replay on the
  phone.
- **Ads with a form card**: the creator's name is never taken from the form card's text under the
  "Publicité" tag (`pickCreatorName` in `src/tiktok/creator-profile.ts`), so these have no
  `profile` button.

## TikTok comment sheet and creator profile (still missing)

`bench:e2e` plans a TikTok comment (typing) and a follow from the creator's profile only when these
screens exist at the phone's size (828 × 1792) and are confirmed. None exist yet: no TikTok comment
sheet anywhere in the repo, and the creator profiles in `test/fixtures/tiktok-profile/` are
500 pixels wide, so they are "computer test only". Until then the run's plan says *not possible* for
those two actions. TikTok's comment code (`src/tiktok/comment.ts`) is also **not confirmed** on a
real screenshot: the placeholder text ("Ajouter un commentaire...") and the red send button are
assumptions that these screenshots will check.

**Five screenshots**, all on the iPhone XR, in the TikTok app, on the account the farm uses:

| # | Id to give it | Kind (`screen`) | What is on screen |
|---|---|---|---|
| 1 | `tiktok-comment-sheet-empty` | `comment-sheet` | A video's comments open, the text box at the bottom still empty (no keyboard) |
| 2 | `tiktok-keyboard-comment` | `keyboard` | The same, after tapping the text box: the keyboard is up, nothing typed |
| 3 | `tiktok-comment-sheet-typed` | `comment-sheet` | The same, with `trop bien` typed in the box (not sent): the send button shows |
| 4 | `tiktok-full-profile-not-following` | `creator-profile` | A creator's profile you don't follow: the big red **Suivre** button |
| 5 | `tiktok-full-profile-following` | `creator-profile` | A creator's profile you already follow: **Message** and **Suivis** instead |

**Taking them, click by click** (to take a screenshot on the XR: press the side button and the
volume-up button at the same time, then let go):

1. Open TikTok on the XR. You are on the **Pour toi** feed.
2. On any video, tap the speech-bubble icon on the right (under the heart). The comments slide up.
   Don't tap anything else. Take screenshot 1.
3. Tap the grey box at the bottom that says something like *Ajouter un commentaire...*. The
   keyboard opens. Take screenshot 2.
4. Type `trop bien`. **Don't send it.** A coloured send button appears right of the box. Take
   screenshot 3.
5. Delete the text (hold the ⌫ key), then swipe the comments down to close them. Nothing was posted.
6. On a video from someone you don't follow, tap the creator's name (the bold name at the bottom
   left, above the caption). Their profile opens with a red **Suivre** button. **Don't tap Suivre.**
   Take screenshot 4. Tap **<** at the top left to go back.
7. Tap **Profil** (bottom right), then the number above **Suivis**, then any account in the list.
   Its profile shows **Message** and **Suivis**. Take screenshot 5.
8. Go back to the **Pour toi** feed and close TikTok.

**Getting them onto the Mac**:

1. On the XR, open **Photos**. Tap **Sélectionner** (top right), tap the five screenshots, then the
   share button (square with an arrow, bottom left) → **AirDrop** → your Mac. Accept on the Mac if
   it asks. They land in your **Downloads** folder as `IMG_….PNG`.
   (No AirDrop? Plug the XR into the Mac, open **Finder**, click the iPhone in the sidebar… or use the
   **Photos** app on the Mac → **Import**.)
2. In Finder, make a folder `.wda/tiktok-new` inside the repo folder (press Cmd+Shift+. to see
   folders starting with a dot), and move the five files there. Check they end in `.PNG`, not
   `.HEIC`.
3. Write down which file is which (open each one with the space bar in Finder).

**Adding them** (in a Terminal, in the repo folder): make a file `.wda/tiktok-new/list.json` like
this, with your file names:

```json
[
  { "id": "tiktok-comment-sheet-empty", "file": ".wda/tiktok-new/IMG_0001.PNG", "screen": "comment-sheet" },
  { "id": "tiktok-keyboard-comment", "file": ".wda/tiktok-new/IMG_0002.PNG", "screen": "keyboard" },
  { "id": "tiktok-comment-sheet-typed", "file": ".wda/tiktok-new/IMG_0003.PNG", "screen": "comment-sheet" },
  { "id": "tiktok-full-profile-not-following", "file": ".wda/tiktok-new/IMG_0004.PNG", "screen": "creator-profile" },
  { "id": "tiktok-full-profile-following", "file": ".wda/tiktok-new/IMG_0005.PNG", "screen": "creator-profile" }
]
```

then run `npm run bench:seed -- --files .wda/tiktok-new/list.json`. It prints the five ids as added.

**Checking them on the dashboard** (Screens page, see below; the dashboard needs `npm run web`
running). Filter the list on TikTok and *not confirmed*, then for each:

- **`tiktok-comment-sheet-empty`**: a `textBox` box must cover the grey *Ajouter un commentaire...*
  text (if there is none, the placeholder wasn't read: type `textBox` next to **Add a button**, click
  it, and drag the box over the text). Under **What comes next on the phone**, **Add a link**:
  *Swipe down* → `tiktok-full-feed-coconut`. **Confirm**.
- **`tiktok-keyboard-comment`**: the `textBox` box as above if it found one; **Confirm**.
- **`tiktok-comment-sheet-typed`**: a `send` box must sit on the send button. If there is none or
  it is somewhere else, the farm wouldn't find TikTok's send button: add/move it, write in the note
  what colour the button is, and tell Claude. **Confirm**.
- **`tiktok-full-profile-not-following`**: boxes `follow` on **Suivre**, `video1` `video2` `video3`
  on the first row of videos (they are prefilled when found). Add a button `back` and drag it over
  the **<** at the top left (about x 9–49, y 50–90). Links: *Tap follow* →
  `tiktok-full-profile-following`, *Back* → `tiktok-full-feed-cockroach`. *Already following this
  creator?* must say no. **Confirm**.
- **`tiktok-full-profile-following`**: the `back` box over **<** the same way, link *Back* →
  `tiktok-full-feed-cockroach`, *Already following this creator?* must say yes. **Confirm**.
- Finally open **`tiktok-full-feed-coconut`** and add a link *Tap comment* →
  `tiktok-comment-sheet-empty`; open **`tiktok-full-feed-cockroach`** and add *Tap profile* →
  `tiktok-full-profile-not-following`. (Changing a confirmed screen makes it unconfirmed: click
  **Confirm** again on both.)

Then `npm run bench:scenario -- --app tiktok` should list the sheet and both profiles as kept, and
the next `bench:e2e` prints a plan with *Comment (typing): video 1 (tiktok-full-feed-coconut)* and
*Follow from the profile: video 3 (tiktok-full-feed-cockroach)* (with the default `--seed 1`).

## Checking screens on the dashboard (Screens page)

Open the dashboard and click **Screens** in the top bar (or go to `/screens`).

- **The list** (left): every screen, with filters for the app, the kind of screen, and whether it
  is confirmed yet. Click a screen to open it.
- **The screenshot** (middle): shown at its real size in points, with a box on each button and its
  name above it. Drag a box to move it; drag one of its corners to resize it. Click a box and use the
  arrow keys to nudge it by 1 point (hold Shift for 10). Untick **Show the boxes** to see the image
  without them.
- **The labels** (right): the kind of screen, each button (name, on/off, position and size), the
  answers the farm's checks must give, the replay links, and a note. **Add a button** adds a new
  box in the middle of the screen; **Remove** deletes one.
- **Computer test only** (under "Where it is used"): tick it when the screen should be used by the
  computer test but never shown on the phone in Replay. It is ticked and greyed out for images that
  aren't the phone's own size, because the phone can't show those anyway. The list shows a
  "Computer test only" tag on these screens.
- **Save changes** writes your changes. Changing a confirmed screen makes it unconfirmed again.
- **Confirm** saves your changes and marks the screen as checked (by `user`, today). The tests and
  replay mode only use confirmed screens.
- **Reject** deletes the screen and its image, after asking you. Links to it from other screens are
  removed too.

Every save is checked first (see [The checks](#the-checks)); when something is wrong, nothing is
written and the page lists the problems. The page talks to these routes:

| Route | What it does |
|---|---|
| `GET /api/bench-screens` | All screens, each with `replay` (confirmed and not "Computer test only"). |
| `GET /api/bench-screens/:id/image` | The screen's image. |
| `PUT /api/bench-screens/:id` | Saves `screen`, `controls`, `expect`, `next`, `note`, and `offlineOnly` (`true`, or `false` to clear it). |
| `POST /api/bench-screens/:id/confirm` | Confirms it, with optional `edits` (same fields) and `by`. |
| `DELETE /api/bench-screens/:id` | Removes it and its image. |
