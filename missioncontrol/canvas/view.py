#!/usr/bin/env python3
"""X view supervisor for the Inspiron kiosk session.

Runs as the only thing inside the X session (see inspiron/kiosk-session.sh). Owns exactly
two windows and nothing else: the mission-control xterm (ssh + tmux attach on
192.168.0.38) and the canvas chromium. Never touches b-speaker.service, the far-side
tmux session, or anything else on the box. Fails safe to mission control when the
canvas server cannot be reached.
"""
import json
import os
import signal
import subprocess
import sys
import time
import urllib.request

CANVAS_URL = os.environ.get("B_CANVAS_URL", "http://127.0.0.1:8787")
HEALTH_URL = CANVAS_URL.rstrip("/") + "/healthz"

XTERM_CMD = [
    "xterm", "-geometry", "199x52+0+0", "-fa", "DejaVu Sans Mono", "-fs", "10",
    "-bg", "black", "-fg", "#c8c8c8",
    "-e", "ssh", "-tt", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
    "-o", "ServerAliveInterval=20", "root@192.168.0.38", "tmux attach -t mc",
]
CHROMIUM_CMD = [
    "/usr/bin/chromium", "--kiosk", "--app=http://127.0.0.1:8787/",
    "--window-position=0,0", "--window-size=1600,900",
    "--no-sandbox", "--noerrdialogs", "--disable-infobars", "--no-first-run",
    "--no-default-browser-check", "--disable-session-crashed-bubble",
    "--disable-dev-shm-usage", "--disable-gpu", "--disable-extensions",
    "--disable-sync", "--disable-background-networking",
    "--disable-features=Translate,BackForwardCache,OptimizationHints",
    "--renderer-process-limit=2", "--js-flags=--max-old-space-size=128",
    "--mute-audio", "--autoplay-policy=no-user-gesture-required",
]

stop_requested = False


class Managed:
    """A process we started (Popen) or adopted after our own restart (bare pid)."""

    def __init__(self, cmd, popen=None, pid=None):
        self.cmd = cmd
        self.popen = popen
        self.pid = popen.pid if popen is not None else pid

    def running(self):
        if self.pid is None:
            return False
        if self.popen is not None:
            return self.popen.poll() is None
        try:
            os.kill(self.pid, 0)
            return True
        except OSError:
            return False


def proc_root():
    # Indirected through the env so tests can point adoption at a fake /proc.
    return os.environ.get("B_CANVAS_PROC_ROOT", "/proc")


def cmdline_of(pid):
    try:
        with open(os.path.join(proc_root(), str(pid), "cmdline"), "rb") as fh:
            raw = fh.read()
    except OSError:
        return None
    parts = [p.decode("utf-8", "replace") for p in raw.split(b"\0") if p]
    return parts or None


def adopt(cmd):
    """After our own restart, adopt a window we launched previously, by exact cmdline."""
    try:
        names = os.listdir(proc_root())
    except OSError:
        return None
    for name in names:
        if not name.isdigit():
            continue
        if cmdline_of(int(name)) == cmd:
            return Managed(cmd, pid=int(name))
    return None


def start(cmd, chromium=False):
    popen = subprocess.Popen(cmd, start_new_session=chromium)
    return Managed(cmd, popen=popen)


def _signal(proc, sig, group):
    if proc.popen is not None:
        pid, pgid = proc.popen.pid, proc.popen.pid
    else:
        pid = proc.pid
        try:
            pgid = os.getpgid(pid)
        except OSError:
            return
    try:
        if group and pgid == pid:
            # Only signal a process group we own (chromium is started in its own session,
            # so its pgid is its pid); never signal a group we merely share.
            os.killpg(pgid, sig)
        elif proc.popen is not None:
            proc.popen.send_signal(sig)  # SIGTERM/SIGKILL to the single process only
        else:
            os.kill(pid, sig)
    except (ProcessLookupError, PermissionError, OSError):
        pass


def stop(proc, group, grace):
    """SIGTERM, wait up to `grace` seconds, then SIGKILL. Only ever our own processes."""
    if proc is None or not proc.running():
        return
    _signal(proc, signal.SIGTERM, group)
    deadline = time.time() + grace
    while time.time() < deadline:
        if not proc.running():
            return
        time.sleep(0.1)
    _signal(proc, signal.SIGKILL, group)
    deadline = time.time() + 2
    while time.time() < deadline and proc.running():
        time.sleep(0.1)


def desired_view():
    try:
        with urllib.request.urlopen(HEALTH_URL, timeout=1.5) as res:
            data = json.loads(res.read().decode("utf-8", "replace"))
        view = data.get("view")
        if view in ("canvas", "missioncontrol"):
            return view, "canvas server reports canvas" if view == "canvas" else "canvas server reports missioncontrol"
    except Exception:
        pass
    return "missioncontrol", "canvas server unreachable, failing safe to missioncontrol"


def log_transition(old, new, reason):
    print(f"view: {old} -> {new} ({reason})", flush=True)


def main():
    os.environ.setdefault("DISPLAY", ":0")

    def on_signal(_signum, _frame):
        global stop_requested
        stop_requested = True

    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)

    xterm = adopt(XTERM_CMD)
    chromium = adopt(CHROMIUM_CMD)
    showing = None  # None until we have put a window up

    # Always start (or adopt) the xterm once at boot, whatever the server says.
    if xterm is None or not xterm.running():
        print("starting mission control xterm", flush=True)
        xterm = start(XTERM_CMD)
    if chromium is not None and chromium.running():
        # A leftover canvas from before our restart: mission control is the boot view,
        # and the first health check below will bring canvas back if it is still live.
        stop(chromium, group=True, grace=5)
        chromium = None
    showing = "missioncontrol"
    log_transition("none", "missioncontrol", "boot")

    while not stop_requested:
        want, reason = desired_view()
        if stop_requested:
            break
        if want == "canvas":
            if xterm is not None and xterm.running():
                stop(xterm, group=False, grace=3)  # tmux on the far side survives the detach
                xterm = None
            if chromium is None or not chromium.running():
                chromium = start(CHROMIUM_CMD, chromium=True)
            if showing != "canvas":
                log_transition(showing, "canvas", reason)
                showing = "canvas"
        else:
            if chromium is not None and chromium.running():
                stop(chromium, group=True, grace=5)
                chromium = None
            if xterm is None or not xterm.running():
                xterm = None
                time.sleep(3)  # exactly like the old kiosk-session loop
                if stop_requested:
                    break
                xterm = start(XTERM_CMD)
            if showing != "missioncontrol":
                log_transition(showing, "missioncontrol", reason)
                showing = "missioncontrol"
        # Sleep ~2 s between polls, waking early on a signal.
        end = time.time() + 2
        while not stop_requested and time.time() < end:
            time.sleep(0.1)

    if xterm is not None:
        stop(xterm, group=False, grace=3)
    if chromium is not None:
        stop(chromium, group=True, grace=5)
    return 0


if __name__ == "__main__":
    sys.exit(main())
