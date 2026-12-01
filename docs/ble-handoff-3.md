# Handoff 3: finish Track 2 (BLE HID backend) — state on 2026-12-01

> Note (2026-12-01): history. `src/devices/dvt/dvt_kill.py` is gone: the DVT kill is the `kill` command of the
> device helper (`src/devices/helper/device_helper.py`, `dvtKillApp` in `src/devices/apps/devicectl.ts`).

Read first: `docs/ble-handoff-prompt.md` (goals 1-7, hardware), `docs/ble-handoff-2.md` (rules, earlier facts),
`docs/ble-backend.md` (how it works, all numbers). Worktree `/Users/JR/VSCode/tiktok-farm-ble`, branch
`ble-hid-backend`. Never touch `/Users/JR/VSCode/tiktok-farm`. Commits end with
`Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Rules from the user (unchanged, plus one)
- Ask before every TikTok batch (say videos / likes / comments), wait for a go. Stay off Instagram/Facebook.
- Tiny TikTok tests (~6-8 videos), watch by the progress bar, look at the frames before calling a batch good.
- **New: never leave TikTok running after a run.** Scripts close it in `finally`; check afterwards with
  `timeout 60 xcrun devicectl device info processes --device <udid> | grep -c TikTok.app` (always put a
  `timeout` on devicectl: it can hang). If devicectl fails: `pkill CoreDeviceService`, or
  `~/.local/share/uv/tools/pymobiledevice3/bin/python -I src/devices/dvt/dvt_kill.py --udid <udid> --bundle com.zhiliaoapp.musically`.
- The user asked for a test text other than "trop bien" on TikTok.

## Goal status
1-2. PASS (tap-check, see handoff 2).
3. DONE (flows routed).
4. **PASS.** Root cause of the "3x slow" swipes was on the Mac: one report per USB echo + self-throttled
   pacing, and a small last report + late release. Fixed in `a0029ba` (ESP32-paced batched drags, planned from
   the end, release inside the batch). Farm Bench: iOS duration median 0.90x plan (max 1.16x), release speed
   median 1.26 pt/ms (was 0.0-0.4). TikTok A4: 6/6 paged, frames checked.
5. **Comment typing works on real TikTok; the session itself is not run yet.** C2 (not sent): typed
   "j'adore cette ambiance" correctly, send button found, deleted, sheet closed. Remaining: an agent session
   that really posts a comment, then the full 10-minute session (both need the user's go).
6. typecheck OK; `npm test` 675 of 677 pass (only the 2 known Farm Bench failures).
7. `docs/ble-backend.md` updated; plan checklist: 3 of 4 Track 2 items ticked (the 10-minute session is left).

## Commits this session
`a0029ba` batched drags + firmware `P <dBm>` · `bb45c53` verify after long glides (4 %/pt), `BLE_FRAME_DIR` ·
`8ab7b08` glass keyboard refs, typing re-look after toggles, keyCorrectionPt · `781abf8` TikTok keyboard refs,
comment sheet confirmed, devicectl RSD retry · `50c59a6` DVT kill fallback for closing apps · `d809710` docs.
Firmware on the ESP32 is the new build (adds `P`; TX power back to -9 dBm after any reboot).

## Facts measured this session
- **Radio rationing** (see ble-backend.md): at times iOS serves the link in clumps of ~3 events then ~85 ms
  gaps (16-19 packets/s). Not the ESP32, not screenshots, not TX power. It makes glides overshoot (17 pt over
  209 pt) and key glides miss by up to 12 pt. Handled by verifying more; it is the main reason typing takes
  ~2.3 s per character. Worth a look: what on the phone triggers it (bluetoothd logs `Le [0x57]: ... rx [S=..]`
  once per second; `pymobiledevice3 syslog live`).
- Farm Bench's replayed comment sheet leaves the composer behind the keyboard, so `bench:e2e` comments stop at
  "no send button" (Farm Bench limit). "Typed text exact" passes there.
- Real TikTok sheet on iOS 27: placeholder "Ajouter un commentaire…", composer rides above the keyboard with an
  emoji row, pink send button right of the box (pale when empty, red at (376, 552) when typed), keyboard bottom
  row 123 | espace | envoyer.
- The DVT kill helper is tested only on a non-running app (the phone was locked); test it on Farm Bench next
  time the phone is unlocked.

## Next steps
1. Unlock check: the phone auto-locks; BLE can't unlock. Ask the user to unlock if a run says "could not be
   unlocked".
2. Test `dvt_kill.py` on a running Farm Bench.
3. Ask: batch D, a tiny agent session that posts one real comment (`AGENT_COMMENT_CHANCE=1
   AGENT_COMMENT_WARMUP_MIN=0 npm run agent:scroll -- --minutes 2 --niche "..." --comments --udid <11PM>`).
   Pick a comment text with the user. Check the frames and that TikTok is closed afterwards.
4. Ask: the full 10-minute session (goal 5), once. Then tick the last checklist item and write the final report.
