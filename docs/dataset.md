# Doomscroll dataset rows

Every agent run (`npm run agent:scroll`, the warm-up, the MCP tools) writes a folder
`.agent-runs/<time>-<app>-<account>/`. Each video gets one line in `decisions.jsonl`. That
line is a self-contained dataset row: **image → OCR / icon matches / pixel checks → decision →
action → visible outcome**.

Files in the folder:

| File | What it is |
|---|---|
| `NNNN.jpg` / `NNNN.png` | The full-resolution frame the decision was made on, byte for byte as captured: an MJPEG frame (JPEG) on a WDA phone, or a lossless PNG (WDA's fallback, a DVT screenshot, or the CoreDevice helper's). These are also among the `cap-*` files. |
| `NNNN-stale.jpg` / `.png` | A frame from right after a swipe that still showed the previous video (see `staleRechecks`). Also full resolution. |
| `NNNN-screen-<name>.jpg` / `.png` | A one-off app prompt tapped past before video NNNN (e.g. `tiktok-ads-choice`, see `checks.handledScreens`). Not a video. |
| `cap-NNNNNN.jpg` | **Every** screenshot the run took, in capture order, whatever asked for it: the decision frame, progress-bar readings while watching, account checks, comment and follow flows, OCR reads, typing, unlock. Up to the last 40 taken before the folder existed (unlock, opening the app) come first. Stream frames are kept byte for byte; lossless PNGs are kept as JPEG quality 90 (a session takes about one capture a second). An image identical to the one before is not written again. See `src/devices/eyes/capture-log.ts`. |
| `captures.jsonl` | One line per capture: `n`, `file` (the earlier file when `sameAs` is set), `at`, `kind` (`frame` or `lossless`), `format` as captured, `grabMs`, `afterVideo` (videos seen so far, so a video's decision frame sits just before its number), `beforeStart`, and `where`: the code that asked, innermost first (`tiktok/account.ts:136 verifyAccount`). The run report shows them all under "Every screenshot". `CAPTURE_LOG=off` turns it off. |
| `decisions.jsonl` | One row per video (below). |
| `session.json`, `summary.json`, `report.html` | The run's settings, its totals, and the latency report. The report shows each frame with the caption crop cut out of it. |

The model's images are not stored. `modelInput` records how they were made, and
`buildModelImages(frame, row.modelInput)` (in `src/agent/model-images.ts`) rebuilds them. With the
same sharp/libvips version (`modelInput.encoder`) the bytes are identical.

## Row schema (`schemaVersion: 2`)

The row keeps the fields of the old log line at the top level: `video`, `caption`, `isAd`,
`reelId`, `place`, `plan` (what was carried out), `timed`, `reactionPoints`, `watched`, `liked`,
`saved`, `commented`, `followed`, `swipe`, `retrySwipes`, `staleRechecks`, `accountCheck`, `model`,
`modelMs`, `provider`, `auto`, `foreign`, `unskipped`, `decisionMs`, `screenMs` and `spans`. It
adds these sections:

| Section | Contents |
|---|---|
| `frame` | `file`, `format` (jpeg/png), `width`, `height` (pixels), `bytes`, `scale` (points → pixels), `source` (mjpeg / screenshot / dvt / coredevice: see below), `grabMs`, `capturedAt`. |
| `modelInput` | `screen`: resize width and JPEG quality. `caption`: `crop` rectangle in frame pixels, resize width (`withoutEnlargement`) and JPEG quality. `encoder`: sharp and libvips versions. |
| `ocr[]` | One entry per OCR pass run on this frame: `pass` (`caption`, `ad-strict` on TikTok, `verification` on all apps, `instagram-caption-band`), `region` (frame pixels), `preprocess` (polarity and threshold), `engine` (`vision` or `tesseract`; absent before 2026-12-05, when it was always Tesseract), `minConfidence` (the confidence the check used), `ms`, and `words[]` (`text`, `box` [x, y, w, h] in frame pixels, `confidence`). All words down to confidence 0 are kept. Vision's confidence is its line's, as 30, 50 or 100. A check that retries with Tesseract (`recognizeWordsFor`) records both passes. |
| `templates[]` | Icon matches: `check` (e.g. `facebook.rail.comment`, `instagram.rail.heart`, `facebook.showOriginal`), `template`, best centre `x`, `y` (pixels), `score`, `threshold`, `passed`, `search` box. |
| `pixels[]` | Pixel checks: `check`, measured `value`, `threshold`, `result`, `at`. Examples: `instagram.reelsTab`, `instagram.progressBar`, `instagram.likedRed`, `facebook.likedDisc`, `instagram.screen`. |
| `checks` | What the session concluded: `ad` (`isAd`, the caption OCR's `captionLabel`, the app's own flag `adapter`, `strict` = only the second pass saw it), `shop`, `autoSkip`, `noControls`, `reelId`, `verification`, and `handledScreens[]` when a one-off prompt was tapped past before this video (`screen`, `choice`, the kept `file`, `target` in points with the OCR `box` in pixels, finger `taps`, `ms`). |
| `decision` | `by: "model"`: `early` (the call started on the frame), `failedAttempts`, `request` (`endpoint`, the exact body with every image replaced by `{"type":"image_url","image":"screen"\|"caption"}`), `response` (the raw reply text), `modelPlan` (before the session's caps), `foreign`, `unskipped`. `by: "rule"`: `rule` (ad, shop, card, foreign). `by: "model-error"`: `error`, plus `request`/`response` when a reply came back unreadable. `by: "mcp"`: `shown` (image reference and the exact text Claude saw) and `reply`. |
| `actions` | `watch` (`plannedMs`, `actualMs`, `by`), `progress` (progress bar readings `[ms since arrival, share]`), `taps[]` (`kind`, `atMs`, `target` button in points and whether it was already `on`, finger `point`, `result`: tapped / already-on / not-found). The swipe and its retries stay in `swipe`, `retrySwipes` and `staleRechecks`. |
| `outcome` | `likedAfterTap` / `savedAfterTap`: the state on the first frame that was read anyway after the tap (a later control lookup; on Instagram, every progress reading). Absent when no frame was read. |

`frame.source` values: `mjpeg` (a WDA stream frame, JPEG), `screenshot` (a WDA phone's lossless
fallback, PNG), `dvt` (a DVT screenshot: BLE phones, and WDA phones with `"eyes": "dvt"`), `coredevice`
(a PNG from the CoreDevice helper). Rows written before 2026-12-01 only have `mjpeg` or `screenshot`
(a PNG was always `screenshot`, whatever took it). `session.json` has the same label once per run in
`frames.source` (`mjpeg`, `dvt` or `coredevice`), with `frames.eyes` and `frames.hands` (new on
2026-12-01); an older BLE run says `mjpeg` there, which was wrong.
| `arrival` | `afterSwipe`, and `feedMoved`: this frame differs from the video swiped away. This is the outcome of the previous row's swipe. |

Coordinates: everything read off the frame is in frame pixels. Taps and swipes are in points
(divide pixels by `frame.scale`).

The OCR, template and pixel records come from the checks that ran anyway. Nothing extra is
captured or read for the dataset. The records are collected through `src/agent/evidence.ts`, and
only during a session's capture of a new video. Checks made while watching (like-button
lookups, the progress bar) are summarised in `actions`, because their frames are not kept.

## Example row (Facebook, model decision, trimmed)

```json
{
  "schemaVersion": 2,
  "video": 3, "caption": "Camille Suivre · recette du gratin ...", "isAd": false, "place": "feed",
  "plan": { "onNiche": 0.85, "watch": "full", "likeAtMs": 6120, "save": false },
  "timed": { "watchMs": 14000, "likeAtMs": 6120 }, "reactionPoints": [{ "kind": "like", "atProgress": 0.41 }],
  "watched": { "by": "progress", "completed": true, "lastProgress": 0.99, "videoMs": 16800 },
  "liked": true, "decisionMs": 40, "screenMs": 18100,
  "swipe": { "style": "right-thumb", "from": { "x": 300, "y": 480 }, "to": { "x": 322, "y": 360 }, "dy": 120, "ms": 120 },
  "model": "deepseek/deepseek-v4.1-flash-1017", "modelMs": 980, "provider": "InferenceNet",
  "spans": { "screenshot": [1, 58], "images": [58, 80], "ocr": [80, 330], "inspect": [80, 410], "observed": 412, "model": [80, 1060], "decided": 1061, "watched": 17200, "swipe": [17300, 18100], "end": 18100 },
  "frame": { "file": "0003.jpg", "format": "jpeg", "width": 828, "height": 1792, "bytes": 268410, "scale": 2, "source": "mjpeg", "grabMs": 57, "capturedAt": "2026-11-29T10:44:02.118Z" },
  "modelInput": {
    "screen": { "resize": { "width": 384 }, "jpeg": { "quality": 60 } },
    "caption": { "crop": { "x": 0, "y": 1075, "width": 704, "height": 573 }, "resize": { "width": 640, "withoutEnlargement": true }, "jpeg": { "quality": 70 } },
    "encoder": { "sharp": "0.35.4", "libvips": "8.18.6" }
  },
  "ocr": [
    { "pass": "caption", "region": { "x": 0, "y": 896, "width": 662, "height": 753 }, "preprocess": "white text: min(R,G,B) > 215 as black on white", "minConfidence": 40, "ms": 236,
      "words": [{ "text": "Camille", "box": [92, 1384, 118, 30], "confidence": 93 }, { "text": "recette", "box": [24, 1440, 104, 28], "confidence": 88 }] },
    { "pass": "verification", "region": { "x": 0, "y": 0, "width": 828, "height": 1792 }, "preprocess": "greyscale, whole screen", "minConfidence": 40, "ms": 610, "words": [] }
  ],
  "templates": [
    { "check": "facebook.rail.comment", "template": "facebook/comment", "x": 766, "y": 1210, "score": 0.7123, "threshold": 0.45, "passed": true, "search": [712, 716, 812, 1434] },
    { "check": "facebook.rail.share", "template": "facebook/share", "x": 766, "y": 1355, "score": 0.6610, "threshold": 0.45, "passed": true, "search": [754, 1343, 778, 1367] },
    { "check": "facebook.rail.like", "template": "facebook/like", "x": 766, "y": 1066, "score": 0.5904, "threshold": 0.45, "passed": true, "search": [754, 1010, 778, 1086] },
    { "check": "facebook.showOriginal", "template": "facebook/show-original", "x": 133, "y": 1320, "score": 0.2011, "threshold": 0.5, "passed": false, "search": [121, 896, 145, 1649] }
  ],
  "pixels": [{ "check": "facebook.likedDisc", "value": null, "threshold": 0.4, "result": false, "at": { "x": 766, "y": 1010 } }],
  "checks": { "ad": { "isAd": false, "adapter": false, "strict": false }, "shop": false, "verification": null },
  "decision": {
    "by": "model", "early": true,
    "request": { "endpoint": "https://openrouter.ai/api/v1/chat/completions", "body": {
      "model": "deepseek/deepseek-v4.1-flash-1017", "max_tokens": 160, "temperature": 0.2, "reasoning": { "enabled": false },
      "provider": { "sort": "latency" }, "response_format": { "type": "json_object" },
      "messages": [
        { "role": "system", "content": "You scroll a Facebook Reels feed for one account ..." },
        { "role": "user", "content": [{ "type": "image_url", "image": "screen" }, { "type": "image_url", "image": "caption" }, { "type": "text", "text": "video 3\nlikes 0/1 allowed" }] }
      ] } },
    "response": "{\"verification\":false,\"foreign\":false,\"on_niche\":0.85,\"watch\":\"full\",\"like\":true,\"comment\":null}",
    "modelPlan": { "onNiche": 0.85, "watch": "full", "likeAtMs": 6120, "save": false }
  },
  "actions": {
    "watch": { "plannedMs": 14000, "actualMs": 17200, "by": "progress" },
    "progress": [[1900, 0.11], [2850, 0.17], [7700, 0.42], [16900, 0.99]],
    "taps": [{ "kind": "like", "atMs": 7710, "target": { "x": 383, "y": 533, "on": false }, "point": { "x": 384, "y": 531 }, "result": "tapped" }]
  },
  "outcome": {},
  "arrival": { "afterSwipe": true, "feedMoved": true }
}
```
