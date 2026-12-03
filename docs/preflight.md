# Preflight before every doomscroll

Every doomscroll runs a calibration and performance check first, before
TikTok, Instagram or Facebook opens. If a check fails, the run stops and
prints why. The code is in `src/agent/preflight.ts` and every limit is in
`PREFLIGHT_THRESHOLDS` there.

It runs from `AgentSession.start`, so it covers `npm run agent:scroll`,
`npm run agent:warmup`, the `doomscroll_start` MCP tool (the doomscroller
agent), and the scheduler's old TikTok doomscroll task (`src/tiktok/doomscroll.ts`).
Farm Bench runs skip it.

## What is checked

**Every run (a few seconds):**

| Check | Passes when |
|---|---|
| devicectl sees the phone | `devicectl device info details` answers (an RSD error suggests `pkill -f CoreDeviceService`) |
| Device size set | the devices.json entry has a `coordinateProfile` (without one, taps would use the iphone8 layout) |
| Profile fits the phone model | the phone's product type is listed for that profile (a model no profile lists only warns; the next check decides) |
| Phone opens | `openPhone` works (on WDA: wda-service answers and is this phone's) |
| Real screen matches the profile | the phone's screen in points is the profile's, ±1 pt |
| Unlock, then 3 frames | slowest ≤ 2000 ms, same shape as the screen and not smaller, not black |

**Full (about 2-3 min), unless a recent pass counts:**

| Check | Passes when |
|---|---|
| Model answers | one real OpenRouter call on a fixed TikTok bench screen returns a valid plan in ≤ 8 s |
| Farm Bench run | the `bench:e2e` run (TikTok screens, this phone's backend, 10 videos, scripted) has no farm session error and no failed check outside the realism section |
| Baseline | there is a baseline for `tiktok/<backend>` in `.bench-runs/baseline.json` and nothing regressed against it |

Failed realism checks (contact radius, cadence, and so on) only warn. A phone
whose backend has no baseline is blocked until you save one:
`npm run bench:e2e -- --udid <udid> --backend <backend> --update-baseline`.
That only saves from a passing run, so the backend's known fails
(`BENCH_THRESHOLDS` in `src/bench/scorecard.ts`) must cover what it can't do.
Today `wda` and `coredevice` have one; `ble` has neither known fails nor a baseline.

## What it fixes by itself

| Problem | What the preflight does |
|---|---|
| The phone is locked | The unlock skill wakes it and enters the passcode. On a Home-button phone, it now waits up to 3 looks for the Touch ID screen, because pressing Home too early cancels it. |
| Unlocked, but the screen is asleep (black frames) | Presses Home once (this opens no app), unlocks again, and checks again. |
| WDA is starting, connecting, or the service is retrying | Asks again every 5 s, for up to 2 min. |
| devicectl "Failed to allocate RSD device" | Restarts CoreDeviceService (`pkill -f CoreDeviceService`) and tries once more, both at the first devicectl call and during the Farm Bench run. |
| A Farm Bench run cut off because CoreDeviceService went away (restarted for another phone), or a launch whose process id devicectl could not read (error 10004) | Waits 10 s and runs it once more. |
| An OpenRouter error on the model call | Retries once, as the agent loop does. |

What it can't fix, it stops on and names the fix:

- **The WDA signing profile has expired** (free accounts: every 7 days). The phone refuses to install WDA, and the `wda:service` terminal loops on `Password:`. Fix: `npm run wda:prepare`. The preflight checks the profile's date before it touches the phone, and warns 2 days before it expires.
- **The WDA service isn't running.** Fix: `npm run wda:service`.
- **The Farm Bench app is newer than the code** (results-file format). Fix: update the checkout, or reinstall Farm Bench from it.

## The cache

A full pass is saved in `.agent-runs/preflight/<udid>.json`. It counts until
**30 minutes after the end of the last doomscroll on that phone**, whatever
the app. So Instagram, then TikTok right after, only runs the quick checks.
After that, the next run does the full checks again.

The full checks also run again when:

- a session ended with an error or on a verification screen (or failed to start after the preflight),
- the phone's devices.json entry changed (accounts and niches don't count),
- its backend or the code (git HEAD) changed,
- you pass `--force-preflight` (`agent:scroll`, `agent:warmup`) or `forcePreflight: true` (MCP).

## Output

- Each check is printed as `[preflight] ok / warn / FAIL <check>: <detail>`.
- `.agent-runs/preflight/last-<udid>.json`: the last report, pass or fail.
- `<run folder>/preflight.json`: the report the session started with.
- `.bench-runs/preflight/<time>/report.html`: the Farm Bench run's report.

## By hand

    npm run agent:preflight -- --udid <udid> [--force]

`AGENT_PREFLIGHT=off` skips the preflight entirely. It is meant for
debugging only.
