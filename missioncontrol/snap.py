#!/usr/bin/env python3
"""Screenshot wrapper for mc.py — runs the TUI headless via Textual's
run_test() harness for a few seconds (so intervals tick and the timeline
replay advances), then calls App.export_screenshot() and saves the SVG."""

import asyncio
import sys

sys.path.insert(0, "/opt/b-missioncontrol")
from mc import MissionControl  # noqa: E402

OUT = "/tmp/mc-screenshot.svg"
SECONDS = float(sys.argv[1]) if len(sys.argv) > 1 else 6.0
SIZE = (160, 48)


async def main():
    app = MissionControl()
    async with app.run_test(size=SIZE) as pilot:
        await asyncio.sleep(SECONDS)
        svg = app.export_screenshot()
    with open(OUT, "w") as f:
        f.write(svg)
    print(f"wrote {OUT} ({len(svg)} bytes)")


if __name__ == "__main__":
    asyncio.run(main())