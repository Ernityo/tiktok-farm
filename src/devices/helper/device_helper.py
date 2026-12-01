"""The one device helper (Node side: src/devices/helper/device-helper-link.ts).

One long-running process per phone and Node process, over one tunnel. It serves
the phone's eyes (screenshots) and, where the phone uses them, its hands
(touches, buttons, lock state) and the DVT kill of an app.

Nothing is opened on the phone at start but the tunnel. Each service opens the
first time a command needs it, so a phone only gets what it uses:

  channel     service on the phone                                 opened by
  dvt         Instruments DVT (screenshot channel, process control) screenshot {service: dvt}, kill
  capture     com.apple.coredevice.screencaptureservice             screenshot {service: coredevice}
  touch       com.apple.coredevice.hid.universalhidservice          touch
  buttons     com.apple.coredevice.hid.indigo                       button
  lockstate   RemoteXPC notification proxy                          lockstate
  (display)   CoreDevice device info, one short request             info, touch

A phone whose eyes only ask for screenshots never gets the HID touch service.
`release` closes named channels again inside the live process.

It NEVER opens a media/video stream and never uses pymobiledevice3's
`touch_session`: the stream sets UIScreen.isCaptured on the phone, and on iOS 27
touches land without it (docs/ios27-coredevice-control-plan.md, step 0).

Runs under pymobiledevice3's own interpreter.

Protocol:
  stdin:  one JSON object per line, each with an "id"; EOF = clean shutdown
  stdout: one JSON line per request: {"id", "ok": true, ...} or {"id", "ok": false, "error"}.
          A reply with "bytes": N is followed, right after its newline, by N raw bytes
          (the screenshot; no base64).
  stderr: JSON status lines; {"event": "ready", "setupMs", "productVersion", ...} once at start

Commands ("cmd"):
  ping        -> {pong: true}
  info        -> {udid, productVersion, productType, buildVersion, touchServiceId, display, open: [channels]}
  touch       {frames: [{t: ms, contacts: [{id: 0..4, x: 0..65535, y: 0..65535, down: bool}]}]}
              -> {sentMs: [actual send offset per frame], lateMs: max lateness, durationMs}
  button      {name: home|lock|volumeUp|volumeDown, action: press|down|up, holdMs?: 50}
              -> {usagePage, usageCode}
  lockstate   -> {locked: bool}
  screenshot  {service?: dvt|coredevice} -> {bytes: N, format: "png", service, deviceMs} + N bytes
  kill        {bundleId} -> {pid, killed, running}   (DVT process control)
  open        {channels: [touch|buttons|lockstate|dvt|capture]} -> {open: [channels now open]}
              (opens services before their first use; no command needs it)
  release     {channels: [touch|buttons|lockstate|dvt|capture]} -> {open: [channels still open]}

`--info` prints the info object to stdout and exits (no channel opened).
"""
import argparse
import asyncio
import json
import sys
import time

from pymobiledevice3.remote import native_tunnel, userspace_tunnel
from pymobiledevice3.remote.core_device.hid_service import (
    DIGITIZER_SURFACE_MAIN_TOUCHSCREEN,
    DIGITIZER_SURFACE_TOUCHSCREEN_GESTURE,
    HID_BUTTON_STATE_DOWN,
    HID_BUTTON_STATE_UP,
    TOUCHSCREEN_CONTACT_COUNT_MAXIMUM,
    IndigoHIDService,
    TouchscreenContact,
    UniversalHIDServiceService,
)
from pymobiledevice3.remote.core_device.screen_capture_service import ScreenCaptureService
from pymobiledevice3.remote.xpc_message import XpcUInt64Type
from pymobiledevice3.services.dvt.instruments.dvt_provider import DvtProvider
from pymobiledevice3.services.dvt.instruments.process_control import ProcessControl
from pymobiledevice3.services.dvt.instruments.screenshot import Screenshot
from pymobiledevice3.services.notification_proxy import RemoteNotificationProxyService

LOCKSTATE_NOTIFICATION = "com.apple.springboard.lockstate"

# Consumer page (0x0C) usages, as in pymobiledevice3 cli/developer/core_device.py `_NAMED_BUTTONS`.
BUTTONS = {
    "home": (0x0C, 0x40),  # Menu
    "lock": (0x0C, 0x30),  # Power; keep it a tap: a ~0.4 s hold opens Siri
    "volumeUp": (0x0C, 0xE9),  # Volume Increment
    "volumeDown": (0x0C, 0xEA),  # Volume Decrement
}
CHANNELS = ("touch", "buttons", "lockstate", "dvt", "capture")
SCREENSHOT_SERVICES = ("dvt", "coredevice")
DEFAULT_HOLD_MS = 50  # a 0 s hold reads as bounce noise to backboardd
MAX_HOLD_MS = 10_000
MAX_FRAMES = 10_000
MAX_TIMELINE_MS = 60_000
SPIN_SECONDS = 0.002  # busy-wait the last 2 ms before a frame for tighter timing
SCREENSHOT_TIMEOUT_SECONDS = 8
OPEN_TIMEOUT_SECONDS = 15


def status(**fields) -> None:
    sys.stderr.write(json.dumps(fields) + "\n")
    sys.stderr.flush()


class CommandError(Exception):
    """A bad request: reported to the caller, the helper keeps serving."""


def parse_frames(frames) -> list[tuple[float, list[TouchscreenContact]]]:
    """Validate a touch timeline and turn it into (t_ms, contacts) frames.

    Rules: 1..MAX_FRAMES frames, t non-decreasing from >= 0, <= 5 contacts per frame,
    ids 0..4 unique per frame, coords 0..65535; a contact that is down must appear in
    every later frame until it is sent up (down: false), an up contact must have been
    down, and nothing may still be down after the last frame.
    """
    if not isinstance(frames, list) or not frames:
        raise CommandError("touch needs a non-empty frames list")
    if len(frames) > MAX_FRAMES:
        raise CommandError(f"at most {MAX_FRAMES} frames, got {len(frames)}")
    parsed = []
    previous_t = 0.0
    down: set[int] = set()
    for index, frame in enumerate(frames):
        if not isinstance(frame, dict):
            raise CommandError(f"frame {index} is not an object")
        t = frame.get("t")
        if not isinstance(t, (int, float)) or isinstance(t, bool) or t < 0:
            raise CommandError(f"frame {index}: t must be a number >= 0")
        if t < previous_t:
            raise CommandError(f"frame {index}: t {t} goes back from {previous_t}")
        if t > MAX_TIMELINE_MS:
            raise CommandError(f"frame {index}: t {t} is past the {MAX_TIMELINE_MS} ms limit")
        previous_t = t
        contacts = frame.get("contacts")
        if not isinstance(contacts, list) or not contacts:
            raise CommandError(f"frame {index}: contacts must be a non-empty list")
        if len(contacts) > TOUCHSCREEN_CONTACT_COUNT_MAXIMUM:
            raise CommandError(f"frame {index}: at most {TOUCHSCREEN_CONTACT_COUNT_MAXIMUM} contacts, got {len(contacts)}")
        seen: set[int] = set()
        out = []
        for contact in contacts:
            if not isinstance(contact, dict):
                raise CommandError(f"frame {index}: contact is not an object")
            identity, x, y, is_down = contact.get("id"), contact.get("x"), contact.get("y"), contact.get("down")
            if not isinstance(identity, int) or isinstance(identity, bool) or not 0 <= identity < TOUCHSCREEN_CONTACT_COUNT_MAXIMUM:
                raise CommandError(f"frame {index}: contact id must be 0..{TOUCHSCREEN_CONTACT_COUNT_MAXIMUM - 1}")
            if identity in seen:
                raise CommandError(f"frame {index}: contact id {identity} appears twice")
            seen.add(identity)
            for name, value in (("x", x), ("y", y)):
                if not isinstance(value, int) or isinstance(value, bool) or not 0 <= value <= 0xFFFF:
                    raise CommandError(f"frame {index}: contact {identity} {name} must be an integer 0..65535")
            if not isinstance(is_down, bool):
                raise CommandError(f"frame {index}: contact {identity} down must be true or false")
            if not is_down and identity not in down:
                raise CommandError(f"frame {index}: contact {identity} goes up without being down")
            out.append(TouchscreenContact(identity, x, y, is_down))
        missing = down - seen
        if missing:
            raise CommandError(f"frame {index}: contacts {sorted(missing)} are down but missing (send them up first)")
        down = {c.identity for c in out if c.touching}
        parsed.append((float(t), out))
    if down:
        raise CommandError(f"timeline ends with contacts {sorted(down)} still down")
    return parsed


async def read_display(rsd):
    """The display in use, for scaling points to touch space (best effort: None if unavailable)."""
    try:
        from pymobiledevice3.remote.core_device.device_info import DeviceInfoService, select_display

        async with DeviceInfoService(rsd) as info:
            display = select_display(await info.get_display_info())
        out = {k: v for k, v in display.items() if isinstance(v, (str, int, float, bool)) or v is None}
        size, scale = display.get("nativeSize"), display.get("pointScale")
        if isinstance(size, list) and len(size) == 2:
            out["nativeSize"] = [float(size[0]), float(size[1])]  # pixels, portrait
            if isinstance(scale, (int, float)) and scale > 0:
                out["pointSize"] = [float(size[0]) / scale, float(size[1]) / scale]
        return out
    except Exception as error:
        status(event="warning", warning=f"display info unavailable: {type(error).__name__}: {error}")
        return None


async def remove_touchscreen_gesture_surface(hid: UniversalHIDServiceService) -> bool:
    """Remove dtuhidd's built-in touchscreenGesture surface (1281, Generic Desktop Mouse).

    dtuhidd registers 1281 automatically on connect, which makes iOS expose a
    virtual GCMouse (mice = 1). Its removeService handler allows removing any
    service ID without touching 257 (mainTouchscreen).
    """
    try:
        await hid.service.send_request({
            "featureIdentifier": "com.apple.coredevice.feature.remote.universalhidservice",
            "messageType": "Request",
            "payload": {"removeService": {"_0": XpcUInt64Type(DIGITIZER_SURFACE_TOUCHSCREEN_GESTURE)}},
        })
        return True
    except Exception as error:
        status(event="warning", warning=f"removeService({DIGITIZER_SURFACE_TOUCHSCREEN_GESTURE}) failed: {type(error).__name__}: {error}")
        return False


async def quietly(closer) -> None:
    try:
        await closer()
    except Exception:
        pass


class Helper:
    """The open channels of one phone. Every `ensure_*` opens its service once; `release` closes it."""

    def __init__(self, rsd):
        self.rsd = rsd
        self.display = None
        self.display_read = False
        self.hid: UniversalHIDServiceService | None = None
        self.touch_service_id: int | None = None
        self.indigo: IndigoHIDService | None = None
        self.notify: RemoteNotificationProxyService | None = None
        self.dvt: DvtProvider | None = None
        self.shot: Screenshot | None = None
        self.capture: ScreenCaptureService | None = None

    # ---- channels

    def open_channels(self) -> list[str]:
        state = {"touch": self.hid, "buttons": self.indigo, "lockstate": self.notify, "dvt": self.dvt, "capture": self.capture}
        return [name for name in CHANNELS if state[name] is not None]

    async def ensure_display(self):
        if not self.display_read:
            self.display = await read_display(self.rsd)
            self.display_read = True
        return self.display

    async def ensure_touch(self) -> UniversalHIDServiceService:
        if self.hid is None:
            started = time.monotonic()
            display = await self.ensure_display()
            hid = UniversalHIDServiceService(self.rsd)
            await asyncio.wait_for(hid.connect(), timeout=OPEN_TIMEOUT_SECONDS)
            removed = await remove_touchscreen_gesture_surface(hid)
            try:
                touch_service_id = await hid.touchscreen_service_id(display.get("uniqueId") if display else None)
            except Exception as error:
                status(event="warning", warning=f"touchscreen lookup failed, using {DIGITIZER_SURFACE_MAIN_TOUCHSCREEN}: {error}")
                touch_service_id = DIGITIZER_SURFACE_MAIN_TOUCHSCREEN
            self.hid, self.touch_service_id = hid, touch_service_id
            status(event="opened", channel="touch", ms=round((time.monotonic() - started) * 1000), touchServiceId=touch_service_id, removedGestureSurface=removed)
        return self.hid

    async def ensure_dvt(self) -> DvtProvider:
        if self.dvt is None:
            started = time.monotonic()
            dvt = DvtProvider(self.rsd)
            await asyncio.wait_for(dvt.__aenter__(), timeout=OPEN_TIMEOUT_SECONDS)
            self.dvt = dvt
            status(event="opened", channel="dvt", ms=round((time.monotonic() - started) * 1000))
        return self.dvt

    async def ensure_shot(self) -> Screenshot:
        if self.shot is None:
            shot = Screenshot(await self.ensure_dvt())
            await asyncio.wait_for(shot.__aenter__(), timeout=OPEN_TIMEOUT_SECONDS)
            self.shot = shot
        return self.shot

    async def ensure_capture(self) -> ScreenCaptureService:
        if self.capture is None:
            started = time.monotonic()
            capture = ScreenCaptureService(self.rsd)
            await asyncio.wait_for(capture.connect(), timeout=OPEN_TIMEOUT_SECONDS)
            self.capture = capture
            status(event="opened", channel="capture", ms=round((time.monotonic() - started) * 1000))
        return self.capture

    async def ensure_buttons(self) -> IndigoHIDService:
        if self.indigo is None:
            indigo = IndigoHIDService(self.rsd)
            await asyncio.wait_for(indigo.connect(), timeout=OPEN_TIMEOUT_SECONDS)
            self.indigo = indigo
        return self.indigo

    async def ensure_lockstate(self) -> RemoteNotificationProxyService:
        if self.notify is None:
            notify = RemoteNotificationProxyService(self.rsd)
            await asyncio.wait_for(notify.connect(), timeout=OPEN_TIMEOUT_SECONDS)
            self.notify = notify
        return self.notify

    async def drop(self, channel: str) -> None:
        """Close one channel (no error when it is not open, or when closing fails)."""
        if channel == "touch":
            hid, self.hid, self.touch_service_id = self.hid, None, None
            if hid is not None:
                await quietly(hid.close)
        elif channel == "buttons":
            indigo, self.indigo = self.indigo, None
            if indigo is not None:
                await quietly(indigo.close)
        elif channel == "lockstate":
            notify, self.notify = self.notify, None
            if notify is not None:
                await quietly(notify.close)
        elif channel == "dvt":
            shot, self.shot = self.shot, None
            dvt, self.dvt = self.dvt, None
            if shot is not None:
                await quietly(lambda: shot.__aexit__(None, None, None))
            if dvt is not None:
                await quietly(lambda: dvt.__aexit__(None, None, None))
        elif channel == "capture":
            capture, self.capture = self.capture, None
            if capture is not None:
                await quietly(capture.close)

    # ---- commands

    async def info(self) -> dict:
        return {
            "udid": self.rsd.udid,
            "productVersion": self.rsd.product_version,
            "productType": self.rsd.product_type,
            "buildVersion": self.rsd.product_build_version,
            "touchServiceId": self.touch_service_id,
            "display": await self.ensure_display(),
            "open": self.open_channels(),
        }

    async def touch(self, request: dict) -> dict:
        frames = parse_frames(request.get("frames"))
        hid = await self.ensure_touch()
        loop_start = time.monotonic()
        sent = []
        for t_ms, contacts in frames:
            target = loop_start + t_ms / 1000
            delay = target - time.monotonic()
            if delay > SPIN_SECONDS:
                await asyncio.sleep(delay - SPIN_SECONDS)
            while time.monotonic() < target:
                pass
            sent.append(round((time.monotonic() - loop_start) * 1000, 2))
            await hid.send_multitouch(contacts, self.touch_service_id)
        late = max(s - t for s, (t, _) in zip(sent, frames))
        return {"sentMs": sent, "lateMs": round(late, 2), "durationMs": round((time.monotonic() - loop_start) * 1000, 2)}

    async def button(self, request: dict) -> dict:
        name, action = request.get("name"), request.get("action", "press")
        if name not in BUTTONS:
            raise CommandError(f"unknown button {name!r} (known: {', '.join(BUTTONS)})")
        if action not in ("press", "down", "up"):
            raise CommandError(f"button action must be press, down or up, got {action!r}")
        hold_ms = request.get("holdMs", DEFAULT_HOLD_MS)
        if not isinstance(hold_ms, (int, float)) or isinstance(hold_ms, bool) or not 0 <= hold_ms <= MAX_HOLD_MS:
            raise CommandError(f"holdMs must be 0..{MAX_HOLD_MS}")
        page, code = BUTTONS[name]
        indigo = await self.ensure_buttons()
        try:
            if action in ("press", "down"):
                await indigo.send_button(page, code, HID_BUTTON_STATE_DOWN)
            if action == "press":
                await asyncio.sleep(hold_ms / 1000)
            if action in ("press", "up"):
                await indigo.send_button(page, code, HID_BUTTON_STATE_UP)
        except Exception:
            await self.drop("buttons")
            raise
        return {"usagePage": page, "usageCode": code}

    async def lockstate(self) -> dict:
        notify = await self.ensure_lockstate()
        try:
            state = await asyncio.wait_for(notify.notify_get_state(LOCKSTATE_NOTIFICATION), timeout=10)
        except Exception:
            await self.drop("lockstate")
            raise
        return {"locked": bool(state)}

    async def screenshot(self, request: dict) -> tuple[dict, bytes]:
        service = request.get("service", "dvt")
        if service not in SCREENSHOT_SERVICES:
            raise CommandError(f"screenshot service must be one of {', '.join(SCREENSHOT_SERVICES)}, got {service!r}")
        channel = "capture" if service == "coredevice" else "dvt"
        try:
            if service == "coredevice":
                capture = await self.ensure_capture()
                started = time.monotonic()
                image = (await asyncio.wait_for(capture.capture_screenshot(), timeout=SCREENSHOT_TIMEOUT_SECONDS))["image"]
            else:
                shot = await self.ensure_shot()
                started = time.monotonic()
                image = await asyncio.wait_for(shot.get_screenshot(), timeout=SCREENSHOT_TIMEOUT_SECONDS)
        except Exception:
            await self.drop(channel)  # the next screenshot opens it again
            raise
        device_ms = round((time.monotonic() - started) * 1000, 1)
        if not image:
            raise RuntimeError(f"the {service} screenshot came back empty")
        return {"bytes": len(image), "format": "png", "service": service, "deviceMs": device_ms}, bytes(image)

    async def kill(self, request: dict) -> dict:
        bundle_id = request.get("bundleId")
        if not isinstance(bundle_id, str) or not bundle_id:
            raise CommandError("kill needs a bundleId")
        try:
            async with ProcessControl(await self.ensure_dvt()) as control:
                pid = await control.process_identifier_for_bundle_identifier(bundle_id)
                if pid:
                    await control.kill(pid)
                    await asyncio.sleep(0.5)
                left = await control.process_identifier_for_bundle_identifier(bundle_id)
        except Exception:
            await self.drop("dvt")
            raise
        return {"pid": pid or 0, "killed": bool(pid) and not left, "running": bool(left)}

    @staticmethod
    def channel_list(request: dict) -> list[str]:
        channels = request.get("channels")
        if not isinstance(channels, list) or any(channel not in CHANNELS for channel in channels):
            raise CommandError(f"{request.get('cmd')} needs a channels list out of {', '.join(CHANNELS)}")
        return channels

    async def open(self, request: dict) -> dict:
        ensure = {"touch": self.ensure_touch, "buttons": self.ensure_buttons, "lockstate": self.ensure_lockstate, "dvt": self.ensure_shot, "capture": self.ensure_capture}
        for channel in self.channel_list(request):
            await ensure[channel]()
        return {"open": self.open_channels()}

    async def release(self, request: dict) -> dict:
        for channel in self.channel_list(request):
            await self.drop(channel)
        return {"open": self.open_channels()}

    async def handle(self, request: dict) -> tuple[dict, bytes | None]:
        cmd = request.get("cmd")
        if cmd == "ping":
            return {"pong": True}, None
        if cmd == "info":
            return await self.info(), None
        if cmd == "touch":
            return await self.touch(request), None
        if cmd == "button":
            return await self.button(request), None
        if cmd == "lockstate":
            return await self.lockstate(), None
        if cmd == "screenshot":
            return await self.screenshot(request)
        if cmd == "kill":
            return await self.kill(request), None
        if cmd == "open":
            return await self.open(request), None
        if cmd == "release":
            return await self.release(request), None
        raise CommandError(f"unknown cmd {cmd!r}")

    async def close(self) -> None:
        for channel in CHANNELS:
            await self.drop(channel)


async def open_rsd(a):
    if a.transport == "native":
        return await native_tunnel.establish_native_rsd(serial=a.udid)
    return await userspace_tunnel.establish_userspace_rsd(serial=a.udid, remotepairing_fallback=False)


async def serve(helper: Helper) -> None:
    loop = asyncio.get_running_loop()
    out = sys.stdout.buffer
    while True:
        line = await loop.run_in_executor(None, sys.stdin.readline)
        if not line:
            break
        line = line.strip()
        if not line:
            continue
        request_id = None
        request = None
        payload = None
        try:
            request = json.loads(line)
            if not isinstance(request, dict):
                raise CommandError("request must be a JSON object")
            request_id = request.get("id")
            fields, payload = await helper.handle(request)
            reply = {"id": request_id, "ok": True, **fields}
        except CommandError as error:
            reply = {"id": request_id, "ok": False, "error": str(error)}
        except json.JSONDecodeError as error:
            reply = {"id": None, "ok": False, "error": f"bad JSON: {error}"}
        except Exception as error:  # report and keep serving; the caller decides whether to restart
            reply = {"id": request_id, "ok": False, "error": f"{type(error).__name__}: {error}"}
            status(event="error", cmd=request.get("cmd") if isinstance(request, dict) else None, error=reply["error"])
        out.write(json.dumps(reply).encode("utf-8") + b"\n")
        if payload is not None:
            out.write(payload)
        out.flush()


async def main(a) -> None:
    started = time.monotonic()
    rsd = await asyncio.wait_for(open_rsd(a), timeout=a.setup_timeout)
    try:
        if a.info:
            display = await read_display(rsd)
            print(json.dumps({
                "udid": rsd.udid,
                "productVersion": rsd.product_version,
                "productType": rsd.product_type,
                "buildVersion": rsd.product_build_version,
                "display": display,
            }), flush=True)
            return
        helper = Helper(rsd)
        status(
            event="ready",
            setupMs=round((time.monotonic() - started) * 1000),
            productVersion=rsd.product_version,
            productType=rsd.product_type,
            transport=a.transport,
        )
        try:
            await serve(helper)
        finally:
            await helper.close()
    finally:
        if a.transport != "native":  # the native tunnel belongs to remoted, not to us
            await rsd.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--udid", required=True)
    parser.add_argument("--transport", choices=["native", "userspace"], default="native")
    parser.add_argument("--setup-timeout", type=float, default=20)
    parser.add_argument("--info", action="store_true", help="print device info as JSON and exit")
    try:
        asyncio.run(main(parser.parse_args()))
    except Exception as error:
        status(event="fatal", error=f"{type(error).__name__}: {error}")
        sys.exit(1)
