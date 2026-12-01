# BLE HID firmware (ESP32)

An ESP32 that shows up on the iPhone as a Bluetooth mouse. With AssistiveTouch on, its pointer taps and
drags like a finger, so the phone can be driven without WDA. The Mac talks to the ESP32 over USB serial.

- Board: ESP32 Dev Module (CP210x USB serial, shows up as `/dev/cu.usbserial-0001`)
- FQBN: `esp32:esp32:esp32`, core `esp32` 3.3.x
- Library: `NimBLE-Arduino` 2.5.x (`arduino-cli lib install NimBLE-Arduino`)
- Mouse only (`USE_MOUSE 1`, `USE_KEYBOARD 0`), TX power -9 dBm, name "RB HID"

## Compile

arduino-cli needs the sketch folder to have the same name as the `.ino`, so copy it to a `BleHid` folder
first. Run from the repo root:

```sh
S="${TMPDIR:-/tmp}/BleHid" && mkdir -p "$S" && cp firmware/ble-hid/BleHid.ino "$S/" \
  && arduino-cli compile --fqbn esp32:esp32:esp32 "$S"
```

Expected: `Sketch uses ~619653 bytes (47%) of program storage space.`

## Flash

Only with the ESP32 plugged in, and after the compile above (same shell):

```sh
arduino-cli upload -p /dev/cu.usbserial-0001 --fqbn esp32:esp32:esp32 "$S"
```

After flashing a firmware that changes the HID report map: on the iPhone, Settings > Bluetooth >
"RB HID" (i) > Forget This Device, then pair again (iOS caches the old one).

## Serial protocol

460800 baud, one ASCII line per command, ending in `\n`. Several commands can share a line, separated by `;`.

| Command | Meaning |
| --- | --- |
| `m <dx> <dy>` | relative move, each -127..127 |
| `b <mask>` | button mask (1 = left down, 0 = up) |
| `w <n>` | scroll wheel -127..127 |
| `t <ms>` | wait 0..5000 ms on the ESP32 |
| `P <dBm>` | TX power -12..9 (3 dB steps) for advertising and the live connection, replies `#txpwr <dBm>` (not saved: back to -9 after a reboot) |
| `C <min> <max> <lat> <to>` | request BLE connection parameters (intervals in 1.25 ms units, supervision timeout in 10 ms units), replies `#cparam_req ...` |
| `i` | connection telemetry, replies `#info hdl=.. itvl=.. lat=.. to=.. upd=.. mtu=.. phy=.. txpwr=..` |
| `F` | forget all bonds and advertise again, replies `#forgot` |
| `p` | ping, replies `#pong ...` (below) |

- Every executed line replies `#ok|<line>` (`#ok nc|<line>` if no phone is connected), echoing the line
  exactly as received. The host must check the echo matches what it sent; a lost UART byte would
  otherwise run a different move. Unknown commands reply `#err`.
- `#pong <connected> <encrypted> <kb_sub> <mouse_sub> <dgt_sub> <conn_interval_ms> <notify_retries> <drops> <bonds> <advertising>`
  - `dgt_sub` is always 0 (no digitizer); kept so field positions match `ble_hid.py`.
  - `drops` going up = a report was lost (pointer position is now unknown). A burst in
    `notify_retries` = backpressure, pace reports slower.
- Lines starting with `#` are replies or events: `#ready adv=<0|1> txpwr=<dBm>(<ok>)` at boot,
  `#disc <reason>`, `#adv <0|1>`. The ESP32 ignores input lines starting with `#`.
- Opening the port with DTR on and RTS off does not reset the ESP32.
- Drags go as one batched line (`m ..;t 15;m ..;...;t 3;b 0`), so the ESP32 paces them and the release goes out
  in the same connection event as the last move (`BleSerialLink.moveBatch`). Sending one report per USB round
  trip made iOS see swipes ~2-3x longer than planned, with no flick at the release (Farm Bench, 2026-11-30).
- TX power: -9, +3 and +9 dBm gave the same swipe timing on Farm Bench (10 swipes each, phone ~20 cm away);
  short stalls (50-150 ms) still show up now and then at any power. Default stays -9.

## One-time phone setup

1. Settings > Accessibility > Touch > AssistiveTouch: turn it **on**, then
   - **Always Show Menu**: off
   - **Show Onscreen Keyboard**: on
   - **Mouse Keys**: off
2. Settings > General > Keyboard: **Slide to Type**: off.
3. Settings > Bluetooth: tap **RB HID** to pair. Check the ESP32 answers `p` with `mouse_sub` = 1
   (4th number after `#pong`).
4. Stop WDA on this phone and uninstall it. Keep the USB cable to the Mac: it gives power, CoreDevice/DVT
   screenshots and app launch/kill.

## Host link (`src/devices/ble/serial-link.ts`)

- Opens the port with **DTR on, RTS off**, then flushes the input. Other combinations reset the ESP32 or
  fill the line with junk bytes. The `serialport` package cannot set the lines before `open()`; macOS raises
  both DTR and RTS on open (no reset), and one `TIOCMSET` right after switches to DTR on / RTS off without
  passing through the reset state (RTS on + DTR off). Closing drops DTR (both off, no reset).
- Checks the `#ok|<line>` echo on every command. A mismatch, `#err`, `#ok nc` or a timeout is a fault: the
  link resyncs on `#pong` and waits for the phone to resubscribe.
- `drops` going up or a `notify_retries` burst (> 30 between checks) fails the pre-click check; a burst also
  slows report pacing (x1.5, at most 40 ms per report).
- Press/release are idempotent: a hiccup during a hold re-sends the same button level instead of releasing and
  pressing again (a double tap). A reboot or disconnect during a press is reported, not retried.

Check the link without moving the mouse (prints `#pong` telemetry 5 times):

```sh
npm run ble:ping -- /dev/cu.usbserial-0001
```

or set `BLE_SERIAL_PORT` in `.env.devices` and run `npm run ble:ping`.

## Using the phone from the farm

Registering the phone in `devices.json` (`controlBackend: "ble"`, `bleSerialPort`, `bleCalibration`,
`blePointer`), the Pointer Control settings (Réglages > Accessibilité > Contrôle du pointeur), the Developer
Disk Image mount, and the hardware checks in order (`ble:ping`, `ble:move-check`, `ble:cursor-check`,
`ble:calibrate`, `ble:tap-check`): see [docs/ble-backend.md](../../docs/ble-backend.md).
