---
name: doomscroll
description: Agentic doomscroll (TikTok, Facebook Reels or Instagram Reels) that locks an account's niche — a vision model judges each video on the phone. Use when the user asks to doomscroll TikTok, Facebook or Instagram with an account/niche, e.g. "doomscroll @fitjulie for 10 min as casual" or "scroll Instagram reels for @fitjulie".
---

# Agentic doomscroll (TikTok, Facebook, Instagram)

1. Get from the request: the app (tiktok, facebook or instagram; default tiktok), the account handle, the minutes (1–60), the personality (skimmer, casual or engaged; default casual), and the mode (default normal):
   - `normal`: niche based, at most 1 comment, 0-1 follow per session.
   - `warmup1` ("warm up 1"): profile based (the niche's persona), at most 1 comment, 2-3 follows.
   - `warmup2` ("warm up 2"): niche based, at most 3 comments, 5-10 follows.
   Likes, saves and watch lengths come from the personality and from how well each video matches. The scheduled warm-up task picks the mode itself (days 1-2 warmup1, days 3-5 warmup2, then normal). Ask only if the account is missing.
2. Run the session with Bash in the background (`run_in_background: true`):
   `npm run agent:scroll -- --app A --account @handle --minutes N --personality P --mode M`
   Each video is judged by a vision model on OpenRouter (`deepseek/deepseek-v4.1-flash-1017` by default; `AGENT_MODEL` in `.env` overrides it). Ads, shop posts, Facebook translated captions and Instagram cards are skipped in code without a model call. It prints one line per video and a `done:` summary at the end.
3. Relay the summary in plain words: videos seen, share on-niche, like/save rates, and the median skip screen time (`medianSkipScreenMs`; aim ≲ 3000 ms). Mention the log folder (`logDirectory`: one screenshot per video plus `decisions.jsonl`).
4. If the summary's `reason` is `verification`, the app showed a verification screen (captcha, "confirm it's you", a block): the session stopped without touching it and the account is paused on that phone. Tell the user plainly, show the phrase (`verification`) and the log folder, and do not start another session. Sessions and warm-ups for that account refuse to run until the user checks the phone and runs `npm run agent:resume -- --account @handle` (`npm run agent:resume` alone lists pauses). The screen is caught by whole-screen OCR or by the model, whichever sees it first.

Prerequisites, if the start fails: `OPENROUTER_API_KEY` in `.env`, the WDA service running (only for a phone driven by WebDriverAgent; a phone with `"hands": "coredevice"` or `"ble"` in `devices.json` needs none), the phone connected and not used by a scheduled task, the account logged in on TikTok and listed under the device's Accounts (after the first video or two the session opens the Profile tab, checks the account and switches to it if needed; nothing is liked or saved before that check; Facebook and Instagram are not switched), and a niche saved for it (device page → Niches).

All three apps run through the same session code (`src/agent/session.ts`, one adapter per app). On Facebook and Instagram `--account` only picks the niche (that app's niche for the handle, else the TikTok niche of the same handle), or pass `--niche "..."`. They like but never save. Every mode comments now and then, on all three apps: on a clearly on-niche full watch the model may write a short comment, which is typed with the human typing engine, sent, and the comment sheet closed (`src/agent/comment-flow.ts`, one sheet description per app). Comments are rare and spread out: the rate allows casual ~3% / engaged ~6% / skimmer never, at most the mode's cap per session, at least 12 videos apart, none in the first 5 minutes, and only about a third of the comments the model writes are kept. `AGENT_COMMENT_CHANCE=0..1` raises the rate for a test (the spacing and the one-in-three still apply). Accents and emojis are dropped when typed. To comment once on the Reel already on screen, there is the `comment_reel` MCP tool (app facebook or instagram). Facebook needs a measured layout (iPhone XR only so far); Instagram works on any phone.

The older Claude Code version (the `doomscroller` subagent on Haiku through the `doomscroll-agent` MCP tools, which take an `app` too) still works but is about 4× slower per decision. `npm run agent:bench -- .agent-runs/<run>` replays a recorded run of any app.
