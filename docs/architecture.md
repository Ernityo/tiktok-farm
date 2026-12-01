# Architecture — what does what

Phone Farm iOS is three cooperating processes over one PostgreSQL database and a
few local state files. There is no client framework: the dashboard is
server‑rendered HTML with HTMX. There is no live video or remote control in
the browser: the dashboard shows the last frame any process captured from each
phone, and can ask for one new frame.

```
                         ┌───────────────────────────────┐   reads   ┌─────────────────────┐
  browser  ── HTTP ─────▶│  web  (Fastify + HTMX)  :3000 │◀──────────│ .wda/last-frame/    │
                         │  dashboard, JSON API,         │           │  <udid>.jpg|png     │
                         │  plugin panels & routes       │           └──────────▲──────────┘
                         └───────┬───────────────┬───────┘   every capture,   │
                                 │ SQL           │ HTTP      any process ─────┘
                                 ▼               ▼ (Unix socket)
        ┌────────────────────────────┐   ┌──────────────────────────┐
        │ PostgreSQL                 │   │ wda-service              │
        │  scheduler.*  pgboss.*     │   │  1 WebDriverAgent / phone│
        │  drizzle.*                 │   │  forwards :8100+ / :9100+ │
        └───────▲────────────────────┘   └───────────┬──────────────┘
                │ SQL / pg-boss                      │ USB
        ┌───────┴────────────┐                        ▼
        │ worker             │── HTTP to WDA ────▶ iPhone (WebDriverAgent)
        │  runs due tasks    │   (task procs too: WdaRemoteControl,
        └────────────────────┘    openAppSession)
```

## The three processes

### `web` — `src/api/server.ts` → `startServer()` → `src/api/app.ts`
Fastify app on `WEB_PORT` (default 3000).

- Server‑rendered dashboard (`/`, `/devices/:udid`, `/tasks`, `/devices/register`).
- JSON API under `/api/*` (devices, registrations, schedules, executions,
  assets).
- Device screen: the device page and the device grid show the phone's **last
  frame** (see *Last frame* below) with "captured N s ago".
  `GET /api/devices/:udid/last-frame` serves it (content type from the file,
  capture time in `x-captured-at`, epoch ms; 404 when there is none). The
  page re-reads it every 3 s and the grid with its 5 s fragment poll; that
  reads a local file and never touches the phone. **Take new frame** calls
  `POST /api/devices/:udid/frame`, which captures one frame through
  `captureScreen` (so it also becomes the last frame) and returns it; it is
  refused (503, with the reason) when the phone's WDA is not verified (see the
  identity check below). There is no remote control from the browser (no
  taps, swipes, Home/Unlock or typing); the agent's MCP tools (`phone_tap`,
  `phone_swipe`, `unlock_phone`, `type_text`) still drive the phone.
- Loads plugins (`PHONE_FARM_PLUGINS`) and the auth provider
  (`PHONE_FARM_AUTH_PLUGIN`); mounts each plugin's **panels** on the device
  page and its **routes** under `/plugins/<pluginId>`.
- `assertSafeBind(host, authProvider)` refuses a non‑loopback bind with no
  auth provider.
- Owns device **registration** (`DeviceRegistrationService`) and creates the
  scheduler runtime used to enqueue work.

### `worker` — `src/scheduler/worker.ts` → `startWorker()`
Headless. Owns task execution.

- One pg-boss worker per **active** registered device, queue
  `ios-device-<hash(udid)>`. A device with `disabled: true` in `devices.json`
  is skipped here and by `wda-service` — the entry stays but nothing supervises
  it.
- Every 5 s, `materializeDue()` turns due schedules into `executions` rows and
  enqueues jobs; every 30 s it picks up newly registered devices.
- For each job: `executeAutomation()` (`src/scheduler/executor.ts`) waits for
  the device and its verified WDA to be ready, builds a `TaskExecutionContext`, and
  calls the task's `execute()`. Handles attempts, retry policy, stop requests,
  and the run‑window deadline.
- Must load the **same plugin versions** as `web`.

### `wda-service` — `src/devices/wda-service.ts`
Persistent WebDriverAgent supervisor, controlled over a Unix socket
(`.wda/wda-service.sock`).

- Keeps one WDA session alive per registered device, (re)launching
  `xcodebuild test-without-building` as needed and USB‑forwarding WDA
  (`8100`, `8101`, …) and MJPEG (`9100`, `9101`, …).
- `GET /health` on the socket reports per‑device `{ physical, wda,
  message }`. States: `ready`, `unlock-required`, `error`, …
- Single‑supervisor by design; a lock prevents duplicates.
- **Identity check** (`src/devices/wda/identity.ts`). "Something answers
  `/status` on the port" is not "ready": another project can forward a
  different iPhone's WDA to the same Mac port. Each launch passes a fresh
  `UPGRADE_TIMESTAMP=tiktok-farm:<udid>:<nonce>` to xcodebuild; WDA's scheme
  hands it to the runner and `/status` echoes it as `value.build.upgradedAt`
  (no WDA rebuild needed). The supervisor reports `ready` only when that marker
  matches, and when `lsof` shows no other process listening on the device's
  `wdaLocalPort` / `mjpegLocalPort` (checked before binding, on the way to
  ready, then every 30 s). Otherwise the device is `error` with e.g. "Port 8310
  is used by another process (pid 123, node); quit it or change wdaLocalPort in
  devices.json". A ready device's status carries `wdaLaunchMarker`.
- Clients (`connectApp`, the executor, the dashboard's "Take new frame", MCP
  tools, registration) call `src/devices/verify-wda.ts` before their first touch: the
  service must report the phone ready with a marker, and the WDA at the URL
  they use must carry the same one. One check per session (the cached remote
  control re-checks at most once a minute). `WDA_IDENTITY_CHECK=off` turns the
  check off on both sides, as a last resort.

### No Appium
There is no Appium server. Everything talks to each phone's WDA over HTTP
(`WdaRemoteControl`, `src/devices/wda-remote.ts`): taps and swipes on the
patched `/wda/absolute-actions`, captures from MJPEG / `/screenshot`, and app
control on WDA's own session routes (`/session/:id/wda/apps/launch|activate|
terminate|state`, `/session/:id/url`, `/session/:id/wda/keys`,
`/session/:id/appium/settings` — WDA's settings route despite its name).
Task code that needs an app open (the doomscroll and post scripts, agent
sessions, registration) opens a **WDA app session** with `openAppSession`
(`src/devices/wda-app-session.ts`): the same capabilities the Appium XCUITest
driver used to send WDA (bundleId, no reset, relaunch or attach, close the app
on exit or not). WDA keeps one session per phone, so opening one ends the
previous one, and it never times a session out: it ends on `close()` or when
the next session replaces it. Only WDA's *source* still comes from Appium's
XCUITest driver package (see `.appium2/` below).

## Xcode, signing, and device pairing

The farm never talks to a device directly at the USB level for *control* — it
delegates the whole pair/trust/sign/launch chain to Xcode's toolchain:

- **Pairing & trust** are the OS's job. An iPhone must be paired (USB + "Trust
  This Computer") and, on iOS 16+, have **Developer Mode** enabled before any
  of this works. `xcrun xctrace list devices` / `discoverConnectedDevices()`
  (`appium-ios-device`, over `usbmuxd`) is how the app learns a device is
  attached; it does not initiate pairing.
- **The Developer Disk Image** for the device's iOS version is mounted by
  Xcode on first pair. `xcodebuild` needs it present to launch a test bundle.
- **Signing.** `src/devices/wda/prepare.ts` runs `xcodebuild build-for-testing`
  with `CODE_SIGN_STYLE=Automatic` and `DEVELOPMENT_TEAM=$XCODE_ORG_ID`. Xcode
  automatic signing creates/refreshes a development provisioning profile that
  lists the connected UDIDs and embeds it in `WebDriverAgentRunner-Runner.app`.
  This is why a new device must be plugged in (and the Apple ID have a free
  slot — the 100-UDID limit) when `wda:prepare` runs. Signing reads a
  certificate from the **login keychain**, which is only unlocked in a
  graphical session — hence the "run from Terminal.app, not SSH" rule.
- **Launch.** `wda-service` runs `xcodebuild test-without-building
  -destination id=<udid>` per active device: it installs the pre-signed
  `WebDriverAgentRunner` and starts it as a UI test. WDA then serves HTTP on
  the device's `:8100` and MJPEG on `:9100`, which `wda-service` USB-forwards
  to the host's `:81xx` / `:91xx`.

The **registration wizard** (`src/devices/registration.ts`) is a UI over this
chain: its `host` / `connection` / `signing` / `developer` / `wda` checks each
probe one link (Xcode selected, device visible over usbmux, a signing identity
present, the DDI mounted, WDA reachable) and surface a specific fix before the
device is written to `devices.json`. `wda:prepare` is the same signing step
without the UI, for scripted or bulk (`--all`) setup.

## How a phone is opened

`openPhone(device)` (`src/devices/open-phone.ts`) is the one factory. It takes
a phone's `devices.json` entry and returns a `Phone` (`src/devices/phone.ts`):
`{ udid, device, backend, screen, eyes, hands, typeText, unlock, lock, close }`.

The entry's `hands` field says what drives the phone: `"wda"` (the default),
`"coredevice"` or `"ble"`. `controlBackend` is the old name of this field and
is still read; when an entry has both they must be the same.

| `hands` | Hands | What `openPhone` does first |
| --- | --- | --- |
| `wda` | `WdaHands` | Finds the WDA URL, then checks that the WDA there is this phone's (`verifyWdaTarget`). Nothing reaches the phone before that. |
| `coredevice` | `CoreDeviceHands` | Starts the phone's HID helper, or takes a lease on the one this process already runs. |
| `ble` | `BleHands` | Reads the BLE fields of the entry. A DVT frame gives the screen size. |

The WDA URL comes from one function, `wdaUrlsFor`: env `WDA_URL`, else the
entry's `wdaLocalPort`, else env `WDA_LOCAL_PORT`, else 8100. The MJPEG URL
follows the same order (`MJPEG_URL`, `mjpegLocalPort`, `MJPEG_LOCAL_PORT`,
9100).

The screen size is read once and kept as `phone.screen`. `phone.close()`
releases everything the phone holds (a helper lease, the serial port, the
eyes) and can be called twice.

On a WDA phone, an app session opened with `phone.hands.openApp` sets the
MJPEG stream to full resolution and puts WDA's old settings back when it
closes (`src/devices/wda/stream-settings.ts`).

Every flow gets its phone from `openPhone`: the agent session, the doomscroll
scripts, posting, the task executor. The dashboard and the MCP tools keep one
open `Phone` per udid in a `PhonePool` (`src/devices/phone-pool.ts`). Brain
code never names a backend; `test/brain-imports.test.ts` checks its imports.
The old factory (`src/devices/phone-control-factory.ts`,
`src/devices/registry-remote.ts`) has no callers left there and goes in step 8
of `docs/hands-eyes-brain-plan.md`.

## Screen capture

Every phone has **eyes** (`Eyes` in `src/devices/phone.ts`, code in
`src/devices/eyes/`): `frame()` is the screen now, as fast as the tool allows
(may be a JPEG), and `lossless()` is the screen now as a PNG. The three
controls hold their eyes as `control.eyes`; `captureScreen` and
`getLosslessScreenshot` only call them.

| Phone | Eyes | `frame()` | `lossless()` |
| --- | --- | --- | --- |
| WDA, `eyes: "wda"` (default) | `WdaEyes` | MJPEG frame (JPEG), else lossless | DVT PNG, else WDA `/screenshot` |
| WDA, `eyes: "dvt"` | `DvtEyes` | DVT PNG | DVT PNG |
| CoreDevice | `HelperEyes` | PNG from the HID helper | the same |
| BLE | `DvtEyes` (`dvt` service) | DVT PNG | DVT PNG |

`eyes` is a field of the phone's `devices.json` entry: `"wda"` or `"dvt"`.
It defaults to `"wda"` on a WDA phone and `"dvt"` on CoreDevice and BLE
phones, where `"dvt"` is the only valid value. The old
`"captureSource": "dvt"` is still read as `"eyes": "dvt"` (and `"auto"` as
`"wda"`). There are no environment variables for this any more.

**`WdaEyes`** (`eyes/wda-eyes.ts`). A frame is one JPEG off WDA's MJPEG
server, opened and closed per capture (~40-70 ms). The first capture is a
lossless screenshot, and a stream frame is only used when it has the same
pixel size, because OCR crops, templates and pixel checks work in screenshot
pixels. A failed or wrong-size frame falls back to the lossless source
(warned once) and leaves the stream alone for 10 s. Agent sessions also set
the stream to full resolution (`mjpegScalingFactor` 100) and put WDA's
settings back after. The lossless source is DVT in a live run when
pymobiledevice3's interpreter is installed on the Mac, else WDA `/screenshot`
(a PNG, ~400 ms); unit tests with a mock fetch never start a DVT helper. If a
DVT grab fails, that one call falls back to WDA `/screenshot`.

**`DvtEyes`** (`eyes/dvt-eyes.ts`). Every image is a lossless PNG from one
helper process (`dvt-capture.ts`, `dvt/dvt_screenshot.py`). The helper starts
on the first grab and is restarted once when a grab fails. Its `service`
option is `dvt` (the default) or `coredevice`; the BLE control uses a second,
private `DvtEyes` on `coredevice` for its pointer frames.

**`HelperEyes`** (`eyes/helper-eyes.ts`). The CoreDevice HID helper already
has a DVT screenshot channel, so the eyes ask the helper link.

Two things always use `lossless()`: the on-screen keyboard, compared key by
key with PNG references, and `phone_screenshot` saving a `.png` (fixtures,
keyboard references).

### Last frame

One wrapper, `withLastFrame` (`src/devices/eyes/with-last-frame.ts`), goes
around the eyes of every control. Every image the eyes return is also
written, in the background, to `.wda/last-frame/<udid>.jpg` (or `.png`) by
whichever process captured it (`src/devices/last-frame.ts`). The write goes
to a temp file whose modification time is set to the capture time, then
renamed into place, so a reader never sees half an image and the time travels
with it. It is throttled to one write per device per 500 ms, and a failed
write is ignored: it never slows down or fails a capture. `LAST_FRAME_DIR`
moves the directory; `LAST_FRAME_DIR=off` turns recording off (`npm test`
does).

## Data & state

| Store | Contents |
| --- | --- |
| PostgreSQL `scheduler.*` | `schedules`, `executions`, `execution_attempts`, `execution_logs`, `assets`. Drizzle ORM; migrations in `drizzle/`. |
| PostgreSQL `pgboss.*` | Job queue (one partitioned queue per device). |
| PostgreSQL `drizzle.*` | Applied‑migration ledger. |
| `devices.json` | Registered devices: `udid`, `name`, ports, `coordinateProfile`, per‑device `coordinates` overrides (hand‑edited, see `docs/coordinates.md`), `passcode`, `disabled`, `pluginData`. Git‑ignored, `0600`. |
| `.env` | Configuration and secrets (DB URL, signing IDs, auth keys). Git‑ignored. Device passcodes live in `devices.json`, not here. |
| `.scheduler-data/assets/` | Uploaded media for `post`‑style tasks, content‑addressed. |
| `.wda/` | wda-service socket and locks; `last-frame/<udid>.jpg\|png`, the last frame captured from each phone. |
| `.appium2/` | WDA's source: the pinned XCUITest driver package (`npm run wda:fetch-source`), whose bundled `appium-webdriveragent` is patched by `wda:prepare` and built/launched by `wda-service`. Appium itself is never started. |

## The task model

Every schedule and execution row carries a **task envelope**:

```
pluginId : string        e.g. "com.git-agni.tiktok"
taskType : string        e.g. "doomscroll"
taskVersion : integer     e.g. 1
payload : jsonb          validated, version-specific shape
```

`PluginRegistry.task({pluginId, taskType, taskVersion})` resolves the envelope
to a `TaskDefinition`. Because the version is stored, **an old schedule can
never silently run a new contract** — if `taskVersion` 1 is no longer
installed, that schedule fails loudly instead of executing v2 logic.

## Scheduling

`ScheduleTiming` (`src/types.ts`):

| kind | fields |
| --- | --- |
| `now` | — |
| `once` | `runAt` (ISO) |
| `daily` | `localTime` `"HH:MM"`, `timezone` (IANA) |
| `weekly` | `localTime`, `timezone`, `weekdays` (0–6) |

`run_window_minutes` (default 30) is the grace period after the scheduled time;
past it, the execution is abandoned as "window expired". Recurrence is computed
in `src/scheduler/recurrence.ts`; the next occurrence is written to
`schedules.next_run_at`.

## Source map

| Path | Responsibility |
| --- | --- |
| `src/api/` | Fastify app factory, controllers, middleware, HTTP routes |
| `src/scheduler/` | runtime, repository, pg-boss queue, recurrence, worker, executor |
| `src/database/` | Drizzle client, schema, migrate/setup entrypoints |
| `src/devices/` | discovery, registry (`devices.json`), registration flow, WDA remote, wda-service, coordinate profiles, passcode lookup |
| `src/devices/wda/` | `prepare.ts` (patch + build + sign WDA), `start.ts` (single-device WDA supervisor), `target-device.ts` (resolve which device a CLI command targets), diagnostics |
| `src/tiktok/` | TikTok automation entrypoints (`doomscroll.ts`, `post.ts`), OCR, coordinates |
| `src/tiktok-plugin.ts` | The built‑in plugin: task definitions, device panel, routes |
| `src/plugin.ts` | **Stable plugin & auth interfaces** |
| `src/registry.ts` | `PluginRegistry` — task resolution and validation |
| `src/loader.ts` | Dynamic import of `PHONE_FARM_PLUGINS` / `PHONE_FARM_AUTH_PLUGIN` |
| `src/example-plugin.ts` | Minimal reference plugin |
| `static/dashboard/` | HTML templates, browser TS (`tsconfig.web.json` → `static/dashboard/assets/*.js`) |
| `Patches/` | WDA source patches applied by `wda:prepare` |
| `drizzle/` | SQL migrations + journal |
