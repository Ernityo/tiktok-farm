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
        │ worker             │── openPhone ──────▶ iPhone
        │  runs due tasks    │   (task processes too: a Phone,
        └────────────────────┘    its eyes and its hands)
```

The drawing shows a WDA phone. The worker and every task process reach a
phone through `openPhone` (see *Hands, eyes, brain* below). On a WDA phone
that is HTTP to the WebDriverAgent that `wda-service` keeps running. A
CoreDevice phone and a BLE phone have no WebDriverAgent: `wda-service` skips
them, and the worker talks to them over the USB cable (and the BLE mouse).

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
  `POST /api/devices/:udid/frame`, which takes one frame from the phone's
  eyes (`eyes.frame()`, so it also becomes the last frame) and returns it. On
  a WDA phone it is refused (503, with the reason) when the phone's WDA is not
  verified (see the identity check below). There is no remote control from the browser (no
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
  the device to be ready (a WDA phone: its verified WDA; `phoneNotReady` in
  `src/devices/open-phone.ts`), builds a `TaskExecutionContext`, and
  calls the task's `execute()`. Handles attempts, retry policy, stop requests,
  and the run‑window deadline.
- Must load the **same plugin versions** as `web`.

### `wda-service` — `src/devices/wda-service.ts`
Persistent WebDriverAgent supervisor, controlled over a Unix socket
(`.wda/wda-service.sock`).

- Only for phones with `"hands": "wda"` (the default). A CoreDevice or BLE
  phone is never built for, launched or probed.
- Keeps one WDA session alive per registered WDA device, (re)launching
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
- `openPhone` calls `src/devices/verify-wda.ts` before anything reaches a WDA
  phone, so every client gets the check (`connectApp`, the scripts, the
  executor, the dashboard's "Take new frame", the MCP tools). Registration
  and `agent:frame-check` call it themselves. The service must report the
  phone ready with a marker, and the WDA at the URL they use must carry the
  same one. One check per open phone (a phone cached in a `PhonePool` is
  checked again at most once a minute). `WDA_IDENTITY_CHECK=off` turns the
  check off on both sides, as a last resort.

### No Appium
There is no Appium server. A WDA phone is driven over HTTP by one client
(`WdaClient`, `src/devices/wda/wda-client.ts`), used by its hands and its
eyes: taps and swipes on the patched `/wda/absolute-actions`, images from
MJPEG / `/screenshot`, and app control on WDA's own session routes
(`/session/:id/wda/apps/launch|activate|terminate|state`, `/session/:id/url`,
`/session/:id/appium/settings`, which is WDA's settings route despite its
name). Text is typed by tapping keys, never through WDA's keyboard route.
Code that needs an app open calls `phone.hands.openApp(bundleId, options)`.
On a WDA phone that opens a **WDA app session**
(`src/devices/apps/wda-app-session.ts`): the same capabilities the Appium
XCUITest driver used to send WDA (bundleId, no reset, relaunch or attach,
close the app on exit or not). WDA keeps one session per phone, so opening
one ends the previous one, and it never times a session out: it ends on
`close()` or when the next session replaces it. Only WDA's *source* still
comes from Appium's XCUITest driver package (see `.appium2/` below).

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

## Hands, eyes, brain

The code that touches a phone is split in three parts.

- **Hands** act on the phone: play a gesture, press a button, open or close
  an app.
- **Eyes** return images of the screen. They do not read them.
- **Brain** is every piece of code that drives a phone: the agent session,
  the doomscroll and post scripts, comments, the task executor, the MCP
  tools, the dashboard's "Take new frame". It reads the images, decides, and
  tells the hands what to do. It never knows which tool is underneath.

The three backends were measured side by side on 2026-12-01: see
[backend-comparison.md](backend-comparison.md).

The interfaces are in `src/devices/phone.ts`.

```ts
interface Phone {
    udid: string;
    device: RegisteredDevice;        // the devices.json entry
    backend: 'wda' | 'coredevice' | 'ble';   // for logs and traces only
    eyesKind: 'wda' | 'dvt' | 'helper';      // for logs and traces only
    screen: ScreenInfo;              // points and scale, read once
    eyes: Eyes;
    hands: Hands;
    typeText(text, options?): Promise<TypingReport>;
    unlock(): Promise<UnlockReport>;
    lock(): Promise<void>;
    close(): Promise<void>;
}

interface Eyes {
    frame(): Promise<Buffer>;        // the screen now, as fast as the tool allows; may be a JPEG
    lossless(): Promise<Buffer>;     // the screen now as a PNG
    close(): Promise<void>;
}

interface Hands {
    can: { buttons: boolean; lockState: boolean; unlock: boolean };
    limits: { minSwipeTravelPt?: number; maxSwipeStartYPt?: number };
    perform(actions, hint?): Promise<void>;      // one planned gesture, exactly as given
    occlusion(): ScreenOcclusion[];              // where the hands cover the screen (BLE: the pointer)
    button(name): Promise<void>;                 // 'home' | 'lock' | 'volumeUp' | 'volumeDown'
    goHome(): Promise<void>;                     // to the Home Screen from an app
    isLocked(): Promise<boolean>;
    openApp(bundleId, options): Promise<AppSession>;
    activateApp(bundleId): Promise<void>;
    terminateApp(bundleId): Promise<boolean>;
    appState(bundleId): Promise<AppState>;
    openUrl(url, options?): Promise<void>;
    // Optional, only on the hands that have them:
    performTapSequence?(actions): Promise<boolean>;   // WDA, CoreDevice: several taps in one go
    exclusive?(fn): Promise<T>;                       // BLE: hold the pointer for a whole text
    withLockScreenHands?(fn): Promise<T>;             // BLE: see "The lock screen helper"
}
```

Brain code asks `hands.can` and `hands.limits`. It never tests the class of
the hands and never reads `phone.backend` to decide something.

A tap, a swipe, a double tap and a long press are not methods of the hands.
They are plans (`planTouchGesture` in `src/devices/gestures.ts`, `humanTap`
and `humanSwipe` in `src/devices/humanize.ts`, the swipe profiles) that end
in `hands.perform`. The plan is the same on every phone; only the tool that
plays it differs.

### The three phones

| Phone | `hands` | Hands | Eyes | Apps (open, close) |
| --- | --- | --- | --- | --- |
| iPhone XR (iOS 18) | `wda` | `WdaHands`: WebDriverAgent over HTTP | `WdaEyes`: MJPEG frame, lossless PNG | WDA app session |
| iPhone SE3 (iOS 27) | `coredevice` | `CoreDeviceHands`: HID touches through the phone's device helper on the USB cable | `HelperEyes`: DVT PNG from the same helper | `devicectl` |
| iPhone 11 Pro Max (iOS 27) | `ble` | `BleHands`: the ESP32 BLE mouse and the AssistiveTouch pointer | `HelperEyes`: DVT PNG from the phone's device helper | `devicectl` |

On the 11 Pro Max the USB cable carries images and app commands. Touches go
through the mouse. `BleHands` also has private eyes of its own (a `HelperEyes`
on the `coredevice` service, the capture that always draws the pointer) to
see where the pointer is; the brain never asks for those frames.

What `can` and `limits` say:

| Hands | `can.buttons` | `can.lockState` | `can.unlock` | `limits` |
| --- | --- | --- | --- | --- |
| `WdaHands` | yes | yes | yes | none |
| `CoreDeviceHands` | yes | yes | yes | none |
| `BleHands` | no | yes, through the lock screen helper | yes, through the lock screen helper | `minSwipeTravelPt` 200, `maxSwipeStartYPt` 600 |

### Folders

```
src/devices/
  phone.ts            Phone, Eyes, Hands, AppSession, the shared types
  open-phone.ts       openPhone: a devices.json entry in, a Phone out
  phone-pool.ts       PhonePool: one open Phone per udid (dashboard, MCP tools)
  gestures.ts         planTouchGesture, validateAction
  humanize.ts         human taps and swipes as pointer actions
  swipe-profiles.ts   recorded swipe styles
  eyes/               wda-eyes.ts, helper-eyes.ts,
                      with-last-frame.ts, last-frame.ts
  hands/              wda-hands.ts, coredevice-hands.ts
  ble/                ble-hands.ts, pointer-planner.ts, cursor-tracker.ts,
                      serial-link.ts, and the ble:* check tools
  apps/               devicectl.ts, devicectl-app-session.ts, wda-app-session.ts
  helper/             device_helper.py (the one Python helper),
                      device-helper-link.ts, shared-helper.ts,
                      lock-screen-helper.ts
  skills/             typing.ts, typing-engine.ts, screen-keyboard.ts,
                      unlock.ts, lock-screen.ts, actions.ts, ocr.ts
  keyboards/          reference keyboards for the typing skill
  wda/                wda-client.ts, stream-settings.ts, identity.ts,
                      prepare.ts, start.ts, target-device.ts
  registry.ts         devices.json
  coordinates.ts      coordinate profiles
```

`BleHands` is in `ble/`, next to the planner and the tracker it is built on,
not in `hands/`.

Brain code (`src/agent`, `src/tiktok`, `src/instagram`, `src/facebook`,
`src/bench`, `src/scheduler`, `src/api`, `src/plugin.ts`, `src/*-plugin.ts`)
imports from `src/devices/` only the files that name no backend: `phone.ts`,
`open-phone.ts`, `phone-pool.ts`, `gestures.ts`, `skills/`, `humanize.ts`,
the swipe profiles, `coordinates.ts`, `registry.ts`, `secrets.ts`,
`eyes/last-frame.ts`, `discovery.ts` and `require-wda.ts`.
`test/brain-imports.test.ts` checks this and lists the few exceptions.

### How a phone is opened

`openPhone(device)` (`src/devices/open-phone.ts`) is the one factory. It takes
a phone's `devices.json` entry and returns a `Phone`.

The entry's `hands` field says what drives the phone: `"wda"` (the default),
`"coredevice"` or `"ble"`. `controlBackend` is the old name of this field and
is still read; when an entry has both they must be the same.

| `hands` | What `openPhone` does first |
| --- | --- |
| `wda` | Finds the WDA URL, then checks that the WDA there is this phone's (`verifyWdaTarget`). Nothing reaches the phone before that. |
| `coredevice` | Takes a lease on the phone's device helper (it starts with the first command). The helper stops when the last lease on it is given back. A phone below iOS 27 is refused. |
| `ble` | Reads the BLE fields of the entry (`bleSerialPort`, `bleCalibration`, `blePointer`). A DVT frame gives the screen size. The serial port opens on the first gesture. |

The WDA URL comes from one function, `wdaUrlsFor`: env `WDA_URL`, else the
entry's `wdaLocalPort`, else env `WDA_LOCAL_PORT`, else 8100. The MJPEG URL
follows the same order (`MJPEG_URL`, `mjpegLocalPort`, `MJPEG_LOCAL_PORT`,
9100).

The screen size is read once and kept as `phone.screen`. `phone.close()`
releases everything the phone holds (a helper lease, the serial port, the
eyes) and can be called twice.

On a WDA phone, an app session opened with `phone.hands.openApp` sets the
MJPEG stream to full resolution and puts WDA's old settings back when it
closes (`src/devices/wda/stream-settings.ts`). The agent session uses this.
The doomscroll and post scripts, the task executor and the `PhonePool` open
the phone with `wda: { stream: 'off' }` and leave the stream settings alone.

Every flow gets its phone from `openPhone`: the agent session, the doomscroll
scripts, posting, the task executor. The dashboard and the MCP tools keep one
open `Phone` per udid in a `PhonePool` (`src/devices/phone-pool.ts`). A
`PhonePool` never uses `WDA_URL` (that variable names one phone): each phone
gets the ports of its own entry. There is no other factory.

### Skills

A skill is brain code built on eyes and hands, the same on every phone. They
are in `src/devices/skills/`.

- **Typing** (`typing.ts`, `typing-engine.ts`, `screen-keyboard.ts`):
  `phone.typeText(text, { field, wpm, typoRate })`. The keyboard is read off a
  lossless image and compared key by key with the references in
  `src/devices/keyboards/`. Every character is a tap on its key. WDA and
  CoreDevice hands play a word's taps in one go (`performTapSequence`). BLE
  hands hold the pointer for the whole text (`exclusive`), press each key
  with the hint `{ press: 'key' }`, and say where the pointer is drawn
  (`occlusion()`) so those keys are not compared.
- **Unlock and lock** (`unlock.ts`, `lock-screen.ts`): `phone.unlock()` and
  `phone.lock()`. The unlock reads the lock screen before every action and
  taps only a passcode key or a "Use Passcode" line that it read. The
  passcode is the entry's `passcode`, else env `IOS_PASSCODE`. It throws when
  `hands.can.unlock` is false.
- **One action** (`actions.ts`): `performAction(phone, action)` plays one
  `RemoteAction` (tap, swipe, home, lock, unlock, wake, volume, type). The
  plugin remote and the task automation use it.
- **OCR** (`ocr.ts`): `recognizeWords`, used by the lock screen reader and by
  the app code. Apple Vision reads first (`vision-ocr.ts`, which runs
  `vision-ocr.swift`: compiled with swiftc on first use into
  `~/Library/Caches/phone-farm/`, warmed up once in the background, then one
  long-lived process). Tesseract (node-native-ocr) reads when Vision is not
  ready yet, hangs (10 s timeout, then a new process) or fails, and with
  `OCR_ENGINE=tesseract`. Single characters go straight to Tesseract
  (`engine: 'tesseract'`): the lock screen keypad and the keyboard
  calibration, because Vision often returns no single digits or letters.
  Checks that look for one word (follow "Suivre", the creator's name, the
  Instagram caption's account, a TikTok switcher row) use `recognizeWordsFor`
  in `src/tiktok/ocr.ts`: Vision, then Tesseract when Vision's words don't
  have it.

### The lock screen helper (BLE)

A mouse cannot press the side button and cannot read the lock state. So
`BleHands` has a lock screen helper
(`src/devices/helper/lock-screen-helper.ts`): `CoreDeviceHands` on the phone's
device helper, the process its eyes already use. The touch, button and
lock-state services are opened on the phone only for an unlock, a lock or a
lock-state question. `hands.withLockScreenHands(fn)` runs `fn` with hands that
can work the lock screen, then closes those three services inside the helper
(the eyes go on). They are closed before any app is opened. An `isLocked()`
on a BLE phone in a session takes about 20 ms and opens the lock-state
service only. After it closes, the hands look for the pointer in a frame
before the next press.

### What stays WDA-only

These tools talk to WebDriverAgent themselves (`WdaClient`, with `WdaHands`
and `WdaEyes` where they need them). They are not brain code and do not work
on a CoreDevice or BLE phone.

- The registration wizard (`src/devices/registration.ts`). It is also the
  only reader of WDA's raw MJPEG stream (`WdaClient.mjpegStream`), for its
  video check.
- `wda-service`, `wda:prepare` and the identity check (`verify-wda.ts`).
- `npm run agent:frame-check`: compares WDA `/screenshot` with an MJPEG frame.
- The media import of a TikTok post (`src/tiktok/post.ts`): a request to
  WDA's `/wda/import-media`. Taps, frames and typing of a post go through the
  `Phone`.

`requireWdaBackend` (`src/devices/require-wda.ts`) refuses the last two on a
phone with other hands.

## Screen capture

Every phone has **eyes** (`Eyes` in `src/devices/phone.ts`, code in
`src/devices/eyes/`): `frame()` is the screen now, as fast as the tool allows
(may be a JPEG), and `lossless()` is the screen now as a PNG.

| Phone | Eyes | `frame()` | `lossless()` |
| --- | --- | --- | --- |
| WDA, `eyes: "wda"` (default) | `WdaEyes` | MJPEG frame (JPEG), else lossless | WDA `/screenshot` (PNG) |
| WDA, `eyes: "dvt"` | `HelperEyes` | DVT PNG | DVT PNG |
| CoreDevice | `HelperEyes` | DVT PNG | DVT PNG |
| BLE | `HelperEyes` | DVT PNG | DVT PNG |

`eyes` is a field of the phone's `devices.json` entry: `"wda"` or `"dvt"`.
It defaults to `"wda"` on a WDA phone and `"dvt"` on CoreDevice and BLE
phones, where `"dvt"` is the only valid value. `captureSource` is the old
name of this field and is still read (`"dvt"` as `"eyes": "dvt"`, `"auto"` as
`"wda"`); `eyes` wins when an entry has both. There are no environment
variables for this.

**`WdaEyes`** (`eyes/wda-eyes.ts`). A frame is one JPEG off WDA's MJPEG
server, opened and closed per capture (~40-70 ms). The first capture is a
lossless screenshot, and a stream frame is only used when it has the same
pixel size, because OCR crops, templates and pixel checks work in screenshot
pixels. A failed or wrong-size frame falls back to the lossless source
(warned once) and leaves the stream alone for 10 s. The lossless source is
WDA `/screenshot` (a PNG, ~240 ms on the XR). It is faster there than a DVT
screenshot (~375 ms) and needs no second connection to the phone, so a WDA
phone runs no device helper. The `wda.dvt` option of `openPhone` makes it a
DVT PNG instead; if a DVT grab fails, that one call falls back to WDA
`/screenshot`. The two are not the same pixels (8-bit sRGB against 16-bit
with a colour profile).

**`HelperEyes`** (`eyes/helper-eyes.ts`). Every image is a lossless PNG from
the phone's device helper (next part). Its `service` option is `dvt` (the
default) or `coredevice`; `BleHands` uses a second, private `HelperEyes` on
`coredevice` for its pointer frames. A failed grab is asked for once more.
On the SE3 a frame takes about 235 ms, on the 11 Pro Max about 960 ms; most
of it passes on the phone and on the cable ("Step 3 notes" in
`docs/hands-eyes-brain-plan.md`).

### The device helper

`src/devices/helper/device_helper.py` is the one Python helper (it runs under
pymobiledevice3's interpreter; `PYMOBILEDEVICE3_PYTHON` names another one).
`device-helper-link.ts` is its Node link, and `shared-helper.ts` keeps one
helper per phone and Node process: eyes, CoreDevice hands, the BLE pointer
eyes, the BLE lock screen helper and the DVT kill of an app each take a lease
on it. The process starts with the first command and stops when the last
lease is given back. The dashboard, a worker child and the MCP server are
different processes and each start their own.

- Commands: `ping`, `info`, `touch`, `button`, `lockstate`, `screenshot`
  (`service: dvt | coredevice`), `kill`, `release`, `open`. Requests and
  replies are JSON lines; a screenshot's PNG follows its reply line as raw
  bytes.
- It opens a service on the phone only when a command needs it. Eyes only
  send `screenshot`, so the eyes of a WDA phone or a BLE phone never open the
  HID touch service. `release` closes services again inside the live process.
- It never opens a media or video stream (that sets `UIScreen.isCaptured`).
- The link sends one command at a time, with a timeout per command, and
  starts a new helper when the old one exited.
- A CoreDevice screenshot (`coredevice`) needs the Developer Disk Image
  mounted; the error says how to mount it. Touches and buttons need iOS 27.

Two things always use `lossless()`: the on-screen keyboard, compared key by
key with PNG references, and `phone_screenshot` saving a `.png` (fixtures,
keyboard references).

No eyes return a video stream. A CoreDevice or BLE phone has none, and the
dashboard shows the last frame.

### Last frame

One wrapper, `withLastFrame` (`src/devices/eyes/with-last-frame.ts`), goes
around the eyes of every phone `openPhone` builds. Every image the eyes
return is also written, in the background, to `.wda/last-frame/<udid>.jpg`
(or `.png`) by whichever process captured it
(`src/devices/eyes/last-frame.ts`). The write goes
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
| `devices.json` | Registered devices: `udid`, `name`, ports, `hands` (`wda`, `coredevice` or `ble`; old name `controlBackend`), `eyes` (`wda` or `dvt`; old name `captureSource`), the BLE fields, `coordinateProfile`, per‑device `coordinates` overrides (hand‑edited, see `docs/coordinates.md`), `passcode`, `disabled`, `pluginData`. Git‑ignored, `0600`. |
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
| `src/devices/` | `phone.ts` and `open-phone.ts` (a `Phone`: eyes, hands, skills), discovery, registry (`devices.json`), registration flow, wda-service, coordinate profiles, passcode lookup. See *Hands, eyes, brain* for the folders. |
| `src/devices/eyes/`, `hands/`, `ble/`, `apps/`, `skills/` | The eyes, the hands, app sessions and the skills of the three kinds of phone |
| `src/devices/wda/` | `wda-client.ts` (the WDA HTTP client), `prepare.ts` (patch + build + sign WDA), `start.ts` (single-device WDA supervisor), `target-device.ts` (resolve which device a CLI command targets), `identity.ts`, diagnostics |
| `src/tiktok/` | TikTok automation entrypoints (`doomscroll.ts`, `post.ts`), OCR, coordinates |
| `src/tiktok-plugin.ts` | The built‑in plugin: task definitions, device panel, routes |
| `src/plugin.ts` | **Stable plugin & auth interfaces** |
| `src/registry.ts` | `PluginRegistry` — task resolution and validation |
| `src/loader.ts` | Dynamic import of `PHONE_FARM_PLUGINS` / `PHONE_FARM_AUTH_PLUGIN` |
| `src/example-plugin.ts` | Minimal reference plugin |
| `static/dashboard/` | HTML templates, browser TS (`tsconfig.web.json` → `static/dashboard/assets/*.js`) |
| `Patches/` | WDA source patches applied by `wda:prepare` |
| `drizzle/` | SQL migrations + journal |
