"""Screenshot helper for DvtScreenCapture (src/devices/dvt-capture.ts).

It keeps one developer-services session open to a phone and takes a screenshot
each time it is asked to. It runs under pymobiledevice3's own interpreter,
which ships the DVT client.

  --service dvt         Instruments DVT `takeScreenshot` (what Xcode/Instruments use)  [default]
  --service coredevice  com.apple.coredevice.screencaptureservice (iOS 17+)
  --transport native    Apple's own remoted tunnel (what Xcode/devicectl use)           [default]
  --transport userspace pymobiledevice3's no-root userspace tunnel

Protocol:
  stdin:  one line per request ("grab"); EOF closes the session
  stdout: per request, a 4-byte big-endian length, then that many PNG bytes
          (length 0 means the grab failed; the reason is on stderr)
  stderr: JSON status lines, {"event": "ready", "setupMs": ...} once at start
"""
import argparse
import asyncio
import json
import struct
import sys
import time

from pymobiledevice3.remote import native_tunnel, userspace_tunnel
from pymobiledevice3.remote.core_device.screen_capture_service import ScreenCaptureService
from pymobiledevice3.services.dvt.instruments.dvt_provider import DvtProvider
from pymobiledevice3.services.dvt.instruments.screenshot import Screenshot


def status(**fields) -> None:
    sys.stderr.write(json.dumps(fields) + "\n")
    sys.stderr.flush()


async def open_rsd(a):
    if a.transport == "native":
        return await native_tunnel.establish_native_rsd(serial=a.udid)
    return await userspace_tunnel.establish_userspace_rsd(serial=a.udid, remotepairing_fallback=False)


async def main(a) -> None:
    started = time.monotonic()
    rsd = await asyncio.wait_for(open_rsd(a), timeout=a.setup_timeout)
    try:
        if a.service == "coredevice":
            capture = ScreenCaptureService(rsd)
            await capture.connect()

            async def grab() -> bytes:
                return (await capture.capture_screenshot())["image"]

            async def close() -> None:
                await capture.close()
        else:
            dvt = DvtProvider(rsd)
            await dvt.__aenter__()
            shot = Screenshot(dvt)
            await shot.__aenter__()
            grab = shot.get_screenshot

            async def close() -> None:
                await shot.__aexit__(None, None, None)
                await dvt.__aexit__(None, None, None)

        status(event="ready", setupMs=round((time.monotonic() - started) * 1000), service=a.service, transport=a.transport)
        loop = asyncio.get_running_loop()
        out = sys.stdout.buffer
        try:
            while True:
                line = await loop.run_in_executor(None, sys.stdin.readline)
                if not line:
                    break
                if line.strip() != "grab":
                    continue
                try:
                    png = await asyncio.wait_for(grab(), timeout=a.grab_timeout)
                except Exception as error:  # report and keep serving; the caller decides whether to restart
                    status(event="error", error=f"{type(error).__name__}: {error}")
                    png = b""
                out.write(struct.pack(">I", len(png)))
                out.write(png)
                out.flush()
        finally:
            await close()
    finally:
        if a.transport != "native":  # the native tunnel belongs to remoted, not to us
            await rsd.close()


parser = argparse.ArgumentParser()
parser.add_argument("--udid", required=True)
parser.add_argument("--service", choices=["dvt", "coredevice"], default="dvt")
parser.add_argument("--transport", choices=["native", "userspace"], default="native")
parser.add_argument("--setup-timeout", type=float, default=20)
parser.add_argument("--grab-timeout", type=float, default=5)
try:
    asyncio.run(main(parser.parse_args()))
except Exception as error:
    status(event="fatal", error=f"{type(error).__name__}: {error}")
    sys.exit(1)
