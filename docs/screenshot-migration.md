# Replacing the accessibility tree with screenshots

> Note (2026-12-01): history. File and class names here are from that time. Since then the control classes
> (`WdaRemoteControl`, `CoreDeviceRemoteControl`, `BleRemoteControl`, `PhoneControl`, the `phoneControlFor`
> factory) were replaced by `Phone`, hands and eyes, and files moved. See "Hands, eyes, brain" in
> `docs/architecture.md`.

WDA's page source (`mobile: source`, `/source`, `$('~id')` lookups) is slow
on busy screens (4-15 s) and can hang WDA and the app. Screens are now read
off screenshots (OCR, templates, pixels) everywhere; nothing in `src/` reads
the tree. `test/no-accessibility-tree.test.ts` fails if a tree read comes
back anywhere in `src/` (no exceptions).

How the screen is captured (MJPEG frame, `/screenshot` fallback) is in
`docs/architecture.md`, *Screen capture*.

Fixtures are real screenshots from an iPhone XR (2x), French UI, 2026-11-28,
except where noted.

## Done

1. **Creator profile** — `src/tiktok/creator-profile.ts` (before this round).
2. **TikTok account check** — `src/tiktok/account.ts`. `@handle` by OCR of
   the Profile header (one OCR slip allowed on handles of 6+), the ▼ switcher
   by a pixel scan right of the name, tabs from the coordinate profile.
3. **`phone_look`** — `src/agent/screen-text.ts`. OCR phrases (both
   polarities) with centre and size in points; the option is now `words`.
4. **Instagram Reels** — `src/instagram/reels-screen.ts`. Rail by template
   matching (`src/agent/icon-match.ts`, shared with Facebook): comment bubble,
   then the heart 38-82 pt above it, or a filled red heart once liked.
   When the heart doesn't match but the bubble is sure (0.55), it is still a
   Reel, with no like button (watched, never liked). "Sponsorisée" makes an
   ad even without the rail. The account name (reel id) is read off the
   avatar's row (the one with "Suivre", else one not starting at the left
   edge, which is the caption line); a missed name gives no id. Both by OCR
   of the caption band,
   progress from the bar above the tab bar, Reels tab from the tab icons.
5. **Comment flow** — `src/agent/comment-flow.ts`. Empty text box by its
   placeholder (OCR), send button by its blue, comment confirmed when the
   placeholder comes back.
6. **Keyboard** — `src/devices/screen-keyboard.ts`. Compared key by key with
   reference screenshots (`src/devices/keyboards/<set>/`, one per layer, key
   maps reviewed by hand); only an exact match is typed on. No match →
   `KeyboardLayoutMismatch`, screenshot saved to `logs/keyboard-mismatch/`,
   the comment flow closes the sheet and the feed goes on. The accent key and
   shift (letter layers) are left out of the comparison.
   New keyboard: `npm run keyboard:calibrate -- --set <name> --layer <layer>
   --screenshot <file>` proposes labels; check them and run again with
   `--row` ×4 to write the reference.
7. **TikTok ads-choice screen** — `src/tiktok/consent-screen.ts`. The
   one-time full-screen "Choisir comment afficher les publicités" prompt
   (cards "Pubs personnalisées" / "Pubs génériques", each with a red
   "Sélectionner"; swipes don't dismiss it). Recognised from the
   whole-screen OCR the session already runs (title and both headings, one
   OCR slip allowed per word); the session taps the "Sélectionner" under
   "Pubs génériques", checks it is gone (one retry, then the session stops)
   and records it in the next video's `checks.handledScreens`. Never a video
   or an ad. French UI only. Fixture `test/fixtures/tiktok-consent/`.

## Still to check on the phone

- **Instagram liked heart**: checked on the phone 2026-11-27 — a real
  liked Reel (clem_catho) reads `liked: true`. The test fixture is still the
  hand-filled one.
- **Comment end to end** on Instagram and Facebook: the sheet, keyboard and
  send-button screenshots are real, but no comment was sent with the new code.
- **Keyboards**: only the comment boxes' French AZERTY keyboards on the XR
  have references (Instagram dark with @/#, Facebook light). Dark mode on
  Facebook, another phone or another field will be refused (and saved) until
  calibrated.
- **TikTok account switch**: reading the handle and the ▼ is tested on our
  own Profile tab; a switch to the other account wasn't run.
- Instagram cards (Threads posts, suggestions, surveys): no screenshot of one
  yet; with no rail found they read as "other" and are skipped.

## TikTok post — `src/tiktok/post.ts`

Tree-free. Posting without a sound works as before (Create → Upload →
picker → caption → Post/Drafts, all by coordinates and pixels). The old
"Use this sound" step found its button by accessibility id / predicate; it
was removed, not rewritten. A post with a music URL is now refused: the post
task's validation rejects it when it is scheduled, and `post.ts` refuses a
manifest with `musicUrl` before unlocking the phone. Both say "Posting with
a sound isn't supported yet…".

## To do

- **Posting with a sound** (TODO in `openComposer`, `src/tiktok/post.ts`):
  after the music deep link, capture the screen, OCR it with
  `recognizeWords` (`src/tiktok/ocr.ts`), find the red button's label
  ("Use this sound", plus the French wording off a real screenshot) and tap
  the word's centre, like the account switcher rows in
  `switchTikTokAccount`. Then drop the refusal in `post.ts` and in the post
  task's `validate` (`src/tiktok-plugin.ts`). The dashboard's "TikTok music
  URL" field stays; filling it gets the refusal message for now.
