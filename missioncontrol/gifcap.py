#!/usr/bin/env python3
"""Animated GIF capture of the mission-control TUI (mc.py).

Runs a LIVE headless instance via Textual's run_test() harness at 180x48
(same geometry as the real tmux session `mc`). While it runs:
  - a background thread fires varied demo events at the local bus
    (POST http://127.0.0.1:8900/event) every ~1.5s so the log grows,
    the sparkline shifts and the header bolt flashes (the same events
    also reach the real tmux session via the shared events.jsonl),
  - the main loop calls export_screenshot() every ~1.5s, saving
    /tmp/mc-gif/frame_NN.svg — 12 frames over ~18-20s.

Then convert with rsvg-convert -w 1800 and stitch with ffmpeg
(palettegen/paletteuse) into /tmp/mc-dashboard.gif."""

import asyncio
import json
import os
import sys
import threading
import time
import urllib.request

sys.path.insert(0, "/opt/b-missioncontrol")
from mc import MissionControl  # noqa: E402

OUTDIR = "/tmp/mc-gif"
NFRAMES = 12
INTERVAL = 1.5  # seconds between frames
SETTLE = 2.5     # let panels/timeline replay settle before frame 1
SIZE = (180, 48)

DEMO_EVENTS = [
    ("SLACK", "raygen: dashboard looking good"),
    ("CMD", "qm config 101 --verbose", "warn"),
    ("TASK", "capture gif for the owner"),
    ("SYS", "frame 01: harness settled, bus healthy"),
    ("AUX", "photon rain: 8900 accepting frames"),
    ("SLACK", "raygen: ooh, the bolt flashed!"),
    ("CMD", "qm start 101 && qm status 101"),
    ("TASK", "gif: halfway there, sparkline moving"),
    ("SYS", "frame 08: evt counter climbing"),
    ("AUX", "aux telemetry: 42 photons, 0 drops"),
    ("SLACK", "b: ship it when it looks alive"),
    ("CMD", "rsvg-convert -w 1800 frame_12.svg"),
    ("TASK", "gif: final frame, stitching next"),
    ("SYS", "frame 12: capture complete"),
]


def post_event(tag: str, msg: str, level: str | None = None) -> None:
    payload = {"tag": tag, "msg": msg}
    if level:
        payload["level"] = level
    req = urllib.request.Request(
        "http://127.0.0.1:8900/event",
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=3) as r:
        r.read()


def event_thread(stop: threading.Event) -> None:
    """Fire a fresh demo event every ~INTERVAL seconds until told to stop."""
    for tag, msg, *rest in DEMO_EVENTS:
        if stop.is_set():
            return
        level = rest[0] if rest else None
        try:
            post_event(tag, msg, level)
            print(f"event: [{tag}] {msg}", flush=True)
        except Exception as e:  # noqa: BLE001
            print(f"event failed: {e}", file=sys.stderr, flush=True)
        stop.wait(INTERVAL)
    stop.wait(INTERVAL)  # one extra beat so the last event shows up


async def main():
    os.makedirs(OUTDIR, exist_ok=True)
    stop = threading.Event()
    threading.Thread(target=event_thread, args=(stop,), daemon=True).start()
    started = time.monotonic()
    app = MissionControl()
    async with app.run_test(size=SIZE) as pilot:
        await asyncio.sleep(SETTLE)
        for i in range(1, NFRAMES + 1):
            await asyncio.sleep(INTERVAL)
            svg = app.export_screenshot()
            path = f"{OUTDIR}/frame_{i:02d}.svg"
            with open(path, "w") as f:
                f.write(svg)
            print(f"frame {i:02d}: {len(svg)} bytes -> {path}", flush=True)
    stop.set()
    print(f"capture done in {time.monotonic() - started:.1f}s")


if __name__ == "__main__":
    asyncio.run(main())