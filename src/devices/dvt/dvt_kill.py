"""Kill a running app by bundle id over the DVT process-control service.

A fallback for closing an app when devicectl / CoreDeviceService hangs or fails ("Failed to allocate RSD
device", 60 s timeouts): the DVT channel goes through remoted's native tunnel (or the userspace one), not
through CoreDeviceService.

  python dvt_kill.py --udid <udid> --bundle <bundle id> [--transport native|userspace]

Prints one JSON line: {"pid": <pid or 0>, "killed": true|false}. Exit 0 when the app is not running afterwards.
"""

import argparse
import asyncio
import json
import sys

from pymobiledevice3.remote import native_tunnel, userspace_tunnel
from pymobiledevice3.services.dvt.instruments.dvt_provider import DvtProvider
from pymobiledevice3.services.dvt.instruments.process_control import ProcessControl


async def open_rsd(a):
    if a.transport == "native":
        return await native_tunnel.establish_native_rsd(serial=a.udid)
    return await userspace_tunnel.establish_userspace_rsd(serial=a.udid, remotepairing_fallback=False)


async def main(a) -> int:
    rsd = await asyncio.wait_for(open_rsd(a), timeout=a.timeout)
    try:
        async with DvtProvider(rsd) as dvt, ProcessControl(dvt) as pc:
            pid = await pc.process_identifier_for_bundle_identifier(a.bundle)
            if pid:
                await pc.kill(pid)
                await asyncio.sleep(0.5)
            left = await pc.process_identifier_for_bundle_identifier(a.bundle)
            print(json.dumps({"pid": pid, "killed": bool(pid) and not left, "running": bool(left)}), flush=True)
            return 1 if left else 0
    finally:
        if a.transport != "native":
            await rsd.close()


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--udid", required=True)
    p.add_argument("--bundle", required=True)
    p.add_argument("--transport", choices=["native", "userspace"], default="native")
    p.add_argument("--timeout", type=float, default=20)
    sys.exit(asyncio.run(main(p.parse_args())))
