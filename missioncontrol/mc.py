#!/usr/bin/env python3
"""b — MISSION CONTROL : a Textual TUI dashboard for satellite 'b' (192.168.0.38)."""

import asyncio
import json
import os
import platform
import subprocess
import time
import urllib.request
from datetime import datetime

from rich.text import Text
from textual.app import App, ComposeResult
from textual.widgets import Footer, RichLog, Sparkline, Static

# ---------------------------------------------------------------- constants

MACHINE = "b"
IP = "192.168.0.38"
PI_IP = "192.168.0.42"
HISTORY = 60          # sparkline points
SCREENSHOT_PATH = "/tmp/mc-screenshot.svg"

EVENTS_PATH = "/var/lib/mc-events/events.jsonl"

# live-event tag colours (spec: SLACK=cyan CMD=yellow TASK=magenta SYS/AUX=green)
EVENT_TAG_STYLES = {
    "MSG": "bright_cyan",
    "SLACK": "cyan",
    "CMD": "yellow",
    "TASK": "magenta",
    "BUG": "red",
    "SYS": "green",
    "AUX": "green",
}

TAG_STYLES = {
    "INIT": "bright_cyan",
    "VM": "bright_green",
    "SATELLITE": "bright_magenta",
    "GITHUB": "bright_blue",
    "AUDIO": "bright_yellow",
    "VAULT": "bright_red",
    "RECON": "cyan",
    "NET": "bright_yellow",
    "TICK": "green",
    "FLEET": "magenta",
}

# --- live state: everything below comes from b on Vercel, nothing is typed in here -----------
MC_URL = "https://b.raygen.dev/eve/v1/mc"
MC_CONFIG = "/etc/b-satellite/config.json"   # satellite id + pairing secret
POLL_S = 5.0


# --- the "Hey B" speaker on the Inspiron serves what it's doing here ---------------------------
SPEAKER_URL = "http://192.168.0.8:8791/status"
VOICE_STATES = {
    "starting": ("…", "yellow", "starting up"),
    "waiting": ("◌", "dim", 'say "Hey B"'),
    "connecting": ("◎", "yellow", "connecting"),
    "listening": ("●", "bright_green", "listening"),
    "thinking": ("◆", "bright_magenta", "b is working on it"),
    "speaking": ("▶", "bright_cyan", "b is talking"),
}

# ---------------------------------------------------------------- helpers


def read_stat():
    """Return {cpu_name: [idle_jiffies, total_jiffies]} from /proc/stat."""
    cpus = {}
    with open("/proc/stat") as f:
        for line in f:
            if line.startswith("cpu") and line[3].isdigit():
                parts = line.split()
                vals = [int(x) for x in parts[1:]]
                idle = vals[3] + (vals[4] if len(vals) > 4 else 0)  # idle+iowait
                cpus[parts[0]] = [idle, sum(vals)]
    return cpus


def meminfo():
    d = {}
    with open("/proc/meminfo") as f:
        for line in f:
            k, _, v = line.partition(":")
            d[k] = int(v.strip().rstrip(" kB")) * 1024
    return d


def loadavg():
    with open("/proc/loadavg") as f:
        return f.read().split()[:3]


def uptime_str():
    with open("/proc/uptime") as f:
        up = float(f.read().split()[0])
    d, r = divmod(int(up), 86400)
    h, r = divmod(r, 3600)
    m, _ = divmod(r, 60)
    return (f"{d}d " if d else "") + f"{h:02d}h{m:02d}m"


def disk_usage():
    st = os.statvfs("/")
    total = st.f_blocks * st.f_frsize
    free = st.f_bavail * st.f_frsize
    return (total - free), total


def net_counters():
    """rx/tx bytes summed over all non-loopback interfaces."""
    rx = tx = 0
    with open("/proc/net/dev") as f:
        for line in f.readlines()[2:]:
            if ":" not in line:
                continue
            iface, _, rest = line.strip().partition(":")
            if iface.strip() == "lo":
                continue
            vals = rest.split()
            rx += int(vals[0])
            tx += int(vals[8])
    return rx, tx


def ping_rtt(host):
    """Return (ok, rtt_ms or None) using ping -c1 -W1."""
    try:
        out = subprocess.run(
            ["ping", "-c1", "-W1", host],
            capture_output=True, text=True, timeout=3,
        ).stdout
    except Exception:
        return False, None
    if "time=" in out:
        return True, float(out.split("time=")[1].split()[0])
    return False, None


def bar(pct, width=10, full="█", empty="░"):
    filled = int(round(pct / 100.0 * width))
    return full * filled + empty * (width - filled)


def color_for(pct):
    return "green" if pct < 50 else "yellow" if pct < 80 else "red"


def hrule(title):
    return Text(f"── {title} ", style="dim") + Text("─" * 24, style="dim")


def offline_status(last_success):
    if last_success is None:
        return Text("○ offline · no data yet", "bright_red")
    seconds = int(time.monotonic() - last_success)
    minutes, seconds = divmod(seconds, 60)
    age = f"{minutes}m {seconds:02d}s" if minutes else f"{seconds}s"
    return Text.assemble(("○ offline", "bright_red"), (f" · updated {age} ago", "bright_yellow"))


# ---------------------------------------------------------------- app


class MissionControl(App):
    TITLE = "b — MISSION CONTROL"
    CSS = """
    Screen { background: #0b0f14; }
    #hdr { height: 1; layout: horizontal; background: #0f141d; }
    #hdr-label { width: auto; color: #00d7af; text-style: bold; margin-right: 2; }
    #hdr-date  { width: 1fr; color: #5f87d7; }
    #hdr-clock { width: auto; color: #ffdf5f; text-style: bold; margin-right: 3; }
    #hdr-up    { width: auto; color: #d75fd7; }
    #hdr-bolt  { width: auto; margin-right: 2; }
    #cols { height: 1fr; layout: horizontal; }
    #left   { width: 25%; height: 1fr; }
    #sys    { height: 1fr; }
    #voice  { height: 1fr; border-title-color: #ffaf00; }
    #center { width: 1fr; }
    #right  { width: 23%; }
    .col { border: round $accent; background: #0d141d; padding: 0 1; height: 1fr; }
    #sys   { border-title-color: #00d7af; }
    #log   { border-title-color: #ffdf5f; }
    #fleet { border-title-color: #d75fd7; height: auto; min-height: 5; max-height: 50%; }
    #todo  { border-title-color: #ff875f; height: 1fr; }
    #cpu { height: auto; }
    #spark { padding: 0 1; height: 5; }
    #sparklbl { height: 1; color: #5f87d7; text-style: bold; }
    #res { height: auto; }
    RichLog { background: #0d141d; scrollbar-size-vertical: 1; }
    """
    BINDINGS = [
        ("q", "quit", "Quit"),
        ("p", "toggle_pause", "Pause log"),
        ("s", "save_screenshot", "Screenshot"),
    ]

    def __init__(self, **kw):
        super().__init__(**kw)
        self.prev_stat = read_stat()
        self.prev_net = net_counters()
        self.prev_net_t = time.time()
        self.cpu_hist = []
        self.cpu_total_pct = 0.0
        self.paused = False
        self.replaying = False
        self.last_pi = None
        # live-event mirror state
        self.ev_count = 0
        self.ev_last_epoch = None
        self.ev_last_tag = None
        self._flash_seq = 0
        self._ev_offset = 0
        self._ev_first_scan = True
        # live snapshot (fleet / board / events) from b on Vercel
        self.fleet = []
        self.tasks = []
        self.board_error = None
        self.connected = None  # linking until the first poll finishes
        self.last_snapshot = None
        self.last_board = None
        self.mc_since = None
        self._seen = set()
        self._seen_order = []
        self.pi_rtt = None
        # the "Hey B" speaker on the Inspiron (speaker/ in the b repo)
        self.voice = None
        self.last_voice = None

    # ---------------------------------------------------- compose / mount
    def compose(self) -> ComposeResult:
        with Static(id="hdr"):
            yield Static("▛▖ b — MISSION CONTROL", id="hdr-label")
            yield Static("", id="hdr-date")
            yield Static("", id="hdr-clock")
            yield Static("", id="hdr-up")
            yield Static("⚡", id="hdr-bolt")
        with Static(id="cols"):
            with Static(id="left"):
                with Static(id="sys", classes="col"):
                    yield Static("", id="cpu")
                    yield Static("CPU HISTORY 60s", id="sparklbl")
                    yield Sparkline([], id="spark")
                    yield Static("", id="res")
                yield Static("", id="voice", classes="col")
            with Static(id="center"):
                yield RichLog(markup=True, max_lines=1000, id="mlog", classes="col")
            with Static(id="right"):
                yield Static("", id="fleet", classes="col")
                yield Static("", id="todo", classes="col")
        yield Footer()

    def on_mount(self) -> None:
        # titles on the four panels
        titles = {"#sys": "SYSTEM", "#voice": "VOICE · HEY B", "#mlog": "MISSION LOG",
                  "#fleet": "FLEET", "#todo": "NEXT UP"}
        for sel, title in titles.items():
            self.query_one(sel).border_title = title

        self.tick_clock()
        self.tick_system()
        self.query_one("#fleet", Static).update(Text.assemble(("… ", "yellow"), ("linking to b", "dim")))
        self.query_one("#todo", Static).update(Text.assemble(("… ", "yellow"), ("linking to b", "dim")))

        self.set_interval(1.0, self.tick_clock)
        self.set_interval(1.0, self.tick_system)
        self.set_interval(10.0, self.live_tick)
        self.set_interval(30.0, self._probe)
        self.set_interval(30.0, self.net_delta)
        self.set_interval(60.0, self.heartbeat)
        self.run_worker(self.mc_poll(), group="mcpoll", exclusive=False)
        self.run_worker(self.voice_poll(), group="voice", exclusive=False)
        # probe pi immediately rather than waiting for the first 30s tick
        self.run_worker(self._probe_fleet(), exclusive=False)
        # live event mirror: tail events.jsonl forever
        self.run_worker(self.event_tail(), group="evtail", exclusive=False)

    async def _probe_fleet(self) -> None:
        res = await asyncio.to_thread(ping_rtt, PI_IP)
        self.pi_rtt = res
        self.query_one("#fleet", Static).update(self.render_fleet())

    def _probe(self) -> None:
        self.run_worker(self._probe_fleet(), exclusive=False)

    # ---------------------------------------------------- log helper
    def log_line(self, tag, msg, ts=None):
        if self.paused:
            return
        ts = ts or datetime.now().strftime("%H:%M:%S")
        color = TAG_STYLES.get(tag, "white")
        line = Text.assemble(
            (ts + " ", "dim"),
            (f"[{tag}]", f"bold {color}"),
            (" " + msg, ""),
        )
        self.query_one("#mlog", RichLog).write(line)

    # ---------------------------------------------------- header ticks
    def tick_clock(self) -> None:
        now = datetime.now()
        self.query_one("#hdr-clock", Static).update(
            f"◉ {now.strftime('%H:%M:%S')}"
        )
        self.query_one("#hdr-date", Static).update(now.strftime("%a %d %b %Y"))
        self.query_one("#hdr-up", Static).update(f"⏱ up {uptime_str()}")
        if self.connected is False or self.board_error:
            self.refresh_state()
        if self.voice is None and self.last_voice is not None:
            self.query_one("#voice", Static).update(self.render_voice())

    # ---------------------------------------------------- system panel
    def tick_system(self) -> None:
        cur = read_stat()
        cores = []
        pct_total = 0.0
        for name in cur:
            if name == "cpu":
                continue
            prev = self.prev_stat.get(name)
            if prev is None:
                continue
            dtot = cur[name][1] - prev[1]
            didl = cur[name][0] - prev[0]
            pct = max(0.0, min(100.0, (1 - didl / dtot) * 100)) if dtot > 0 else 0.0
            cores.append(pct)
            pct_total += pct
        self.prev_stat = cur
        n = max(1, len(cores))
        self.cpu_total_pct = pct_total / n

        lines = [Text()]
        for i, pct in enumerate(cores[:8]):
            c = color_for(pct)
            lines.append(Text.assemble(
                (f" core{i:02d} ", "dim"),
                (bar(pct, 18), c),
                (f" {pct:5.1f}%", c),
            ))
        self.query_one("#cpu", Static).update(Text("\n").join(lines))
        self.query_one("#sparklbl", Static).update(
            f"CPU HISTORY {HISTORY}s · avg {self.cpu_total_pct:5.1f}%"
        )

        self.cpu_hist.append(self.cpu_total_pct)
        self.cpu_hist = self.cpu_hist[-HISTORY:]
        self.query_one("#spark", Sparkline).data = self.cpu_hist

        # mem / load / disk / kernel
        mi = meminfo()
        total = mi["MemTotal"]
        used = total - mi.get("MemAvailable", 0)
        pct_mem = used / total * 100
        l1, l5, l15 = loadavg()
        used_d, total_d = disk_usage()
        pct_d = used_d / total_d * 100 if total_d else 0

        res = Text.assemble(
            ("\n", ""),
            (" MEM ", "bright_cyan"), (" ", ""),
            (bar(pct_mem, 22), color_for(pct_mem)),
            (f" {used / 1048576:5.0f}/{total / 1048576:.0f}M\n", ""),
            (" LOAD", "bright_cyan"), ("  ", ""),
            (f"1m {l1:>6}  5m {l5:>6}  15m {l15:>6}\n", ""),
            (" DISK", "bright_cyan"), (" ", ""),
            (bar(pct_d, 22), color_for(pct_d)),
            (f" {pct_d:4.1f}% of /\n", ""),
            (" KERN", "bright_cyan"), ("  ", ""),
            (f"Debian 12 · {platform.release()}\n", ""),
            (" HOST", "bright_cyan"), ("  ", ""),
            (f"{MACHINE} · {IP} · {n} vCPU\n", ""),
            (" EVT ", "bright_cyan"), ("  ", ""),
            self.render_events(),
        )
        self.query_one("#res", Static).update(res)

    def render_events(self):
        """one SYSTEM-panel line: total events + age of the last one."""
        age = "—"
        if self.ev_last_epoch:
            age = f"{int(time.time() - self.ev_last_epoch)}s ago"
        last = f" · last {self.ev_last_tag} " if self.ev_last_tag else ""
        link = Text("● live", "bright_green") if self.connected else offline_status(self.last_snapshot)
        if self.connected is None:
            link = Text("… linking to b", "yellow")
        return Text.assemble(
            (f"events: {self.ev_count}", "bright_green"),
            (f"{last} · {age}\n", ""),
            link,
        )

    # ---------------------------------------------------- live event mirror
    def _handle_event(self, tag, msg, ts) -> None:
        """New event: log it, bump counters, flash the ⚡ in the header."""
        self.ev_count += 1
        self.ev_last_epoch = time.time()
        self.ev_last_tag = tag
        hhmmss = ""
        if ts:
            # "2026-12-09T07:21:45+00:00" -> "07:21:45"
            t = ts.split("T")[-1]
            hhmmss = t.split("+")[0].split("-")[0].split(".")[0][:8]
        self.log_line2(tag, msg, hhmmss or None)
        # flash the header bolt bright, dim it again after 2.5s
        self._flash_seq += 1
        seq = self._flash_seq
        self.query_one("#hdr-bolt", Static).update(
            Text("⚡", style="bold bright_yellow"))
        self.set_timer(2.5, lambda: self._dim_bolt(seq))

    def _dim_bolt(self, seq) -> None:
        if seq == self._flash_seq:
            self.query_one("#hdr-bolt", Static).update(
                Text("⚡", style="dim #444444"))

    def log_line2(self, tag, msg, ts=None) -> None:
        """Log a live bus event with the EVENT_TAG_STYLES colour map."""
        if self.paused:
            return
        ts = ts or datetime.now().strftime("%H:%M:%S")
        style = EVENT_TAG_STYLES.get(tag, "default")
        line = Text.assemble(
            (ts + " ", "dim"),
            (f"[{tag}]", f"bold {style}"),
            (" " + msg, ""),
        )
        self.query_one("#mlog", RichLog).write(line)

    async def event_tail(self) -> None:
        """Worker: poll events.jsonl every 1s, remembering byte offset."""
        while True:
            try:
                st = os.stat(EVENTS_PATH)
            except FileNotFoundError:
                await asyncio.sleep(1.0)
                continue
            size = st.st_size
            if size < self._ev_offset:      # truncated/recreated -> rewind
                self._ev_offset = 0
                if not self._ev_first_scan:
                    self.ev_count = 0
            if size > self._ev_offset:
                with open(EVENTS_PATH, "rb") as f:
                    f.seek(self._ev_offset)
                    data = f.read(size - self._ev_offset)
                cut = data.rfind(b"\n")
                if cut >= 0:
                    chunk, self._ev_offset = data[:cut + 1], self._ev_offset + cut + 1
                    for raw in chunk.splitlines():
                        if not raw.strip():
                            continue
                        try:
                            ev = json.loads(raw)
                            tag = str(ev.get("tag", "SYS"))
                            msg = str(ev.get("msg", ""))
                            ts = str(ev.get("ts", ""))
                        except Exception:
                            tag, msg, ts = "AUX", raw.decode("utf-8", "replace"), ""
                        if not msg:
                            continue
                        # on the first scan just count backlog silently
                        if self._ev_first_scan:
                            self.ev_count += 1
                            self.ev_last_epoch = time.time()
                            self.ev_last_tag = tag
                        else:
                            self._handle_event(tag, msg, ts)
                self._ev_first_scan = False
            await asyncio.sleep(1.0)

    # ---------------------------------------------------- log streams
    # ---------------------------------------------------- live snapshot from b (Vercel)
    def _creds(self):
        try:
            with open(MC_CONFIG) as f:
                cfg = json.load(f)
            return cfg.get("id", ""), cfg.get("secret", "")
        except Exception:
            return "", ""

    async def mc_poll(self) -> None:
        """Poll b for fleet, board and events; every panel is rendered from this."""
        sid, secret = self._creds()
        if not sid or not secret:
            self.log_line("SYS", "cannot authenticate: no /etc/b-satellite/config.json")
            self.connected = False
            self.refresh_state()
            return
        self.log_line("INIT", "linking to b …")

        def fetch(url):
            req = urllib.request.Request(url, headers={
                "x-satellite-id": sid,
                "x-satellite-secret": secret,
                "accept": "application/json",
            })
            with urllib.request.urlopen(req, timeout=10) as r:
                return json.loads(r.read().decode())

        while True:
            url = MC_URL + (f"?since={self.mc_since}" if self.mc_since else "")
            try:
                snap = await asyncio.to_thread(fetch, url)
                self._apply_snapshot(snap)
            except Exception as e:
                if self.connected:
                    self.log_line("SYS", f"link lost: {type(e).__name__}")
                self.connected = False
                self.refresh_state()
            await asyncio.sleep(POLL_S)

    def _apply_snapshot(self, snap) -> None:
        if not self.connected:
            self.connected = True
            self.log_line(
                "INIT",
                f"linked to b — {len(snap.get('fleet') or [])} satellites, "
                f"{len(snap.get('tasks') or [])} open tasks",
            )
        self.fleet = snap.get("fleet") or []
        self.board_error = snap.get("boardError")
        if not self.board_error:
            self.tasks = snap.get("tasks") or []
        for ev in snap.get("events") or []:
            key = ev.get("key")
            if not key or key in self._seen:
                continue
            self._seen.add(key)
            self._seen_order.append(key)
            if len(self._seen_order) > 500:
                self._seen.discard(self._seen_order.pop(0))
            ts = ev.get("ts") or ""
            self._handle_event(ev.get("tag", "SYS"), ev.get("msg", ""), ts)
            if len(ts) >= 19 and (not self.mc_since or ts > self.mc_since):
                self.mc_since = ts
        self.last_snapshot = time.monotonic()
        if not self.board_error:
            self.last_board = self.last_snapshot
        self.refresh_state()

    def refresh_state(self) -> None:
        self.query_one("#fleet", Static).update(self.render_fleet())
        self.query_one("#todo", Static).update(self.render_todo())

    def live_tick(self) -> None:
        if self.replaying:
            return
        mi = meminfo()
        used = (mi["MemTotal"] - mi.get("MemAvailable", 0)) / 1048576
        self.log_line(
            "TICK",
            f"cpu {self.cpu_total_pct:4.1f}% · mem {used:.0f}M · load {loadavg()[0]}",
        )

    def heartbeat(self) -> None:
        try:
            out = subprocess.run(
                ["systemctl", "is-active", "b-satellite", "b-satellite-tunnel"],
                capture_output=True, text=True, timeout=10,
            )
            states = out.stdout.split()
        except Exception as e:
            self.log_line("SATELLITE", f"heartbeat check failed: {e}")
            return
        if len(states) >= 2 and all(s == "active" for s in states):
            self.log_line("SATELLITE", "heartbeat OK — b-satellite + tunnel active")
        else:
            self.log_line(
                "SATELLITE",
                f"ALERT: b-satellite={states[0] if states else '?'} "
                f"b-satellite-tunnel={states[1] if len(states) > 1 else '?'}",
            )

    def net_delta(self) -> None:
        now = time.time()
        rx, tx = net_counters()
        dt = now - self.prev_net_t
        if dt <= 0:
            return
        drx = (rx - self.prev_net[0]) / dt / 1024
        dtx = (tx - self.prev_net[1]) / dt / 1024
        self.prev_net, self.prev_net_t = (rx, tx), now
        self.log_line("NET", f"Δ rx {drx:7.1f}KB/s · tx {dtx:7.1f}KB/s")

    # ---------------------------------------------------- fleet / todo
    def render_fleet(self, pi=None) -> Text:
        """Every paired Satellite, with what last actually happened on it."""
        if pi is not None:
            self.pi_rtt = pi
        out = [Text.assemble(
            ("● ", "bright_green"), ("b  ", "bold bright_cyan"),
            (f"{IP}  ", "dim"), ("this VM", "bright_green"),
            (f" · up {uptime_str()}", "bright_magenta"),
        )]
        for m in self.fleet:
            if m.get("name") == "b":
                continue
            ok = m.get("status") == "paired"
            when = ""
            ts = m.get("lastCommandAt") or ""
            if len(ts) >= 19:
                when = f" · {ts[11:19]}"
            out.append(Text.assemble(
                ("● " if ok else "○ ", "bright_green" if ok else "bright_red"),
                (f"{(m.get('name') or '?')[:6]:<6}", ""),
                (f"{(m.get('hostname') or '?')[:13]:<13}", "dim"),
                (f" {(m.get('arch') or '')[:5]:<5}", "dim"),
                (when, "bright_magenta"),
            ))
            if m.get("lastCommand"):
                out.append(Text.assemble(
                    ("    " + m["lastCommand"][:44], "dim"),
                    (f"  x{m['lastExit']}" if m.get("lastExit") not in (None, 0) else "", "bright_red"),
                ))
        if len(out) == 1:
            out.append(Text.assemble(("… ", "yellow"), ("waiting for the fleet", "dim")))
        rtt = self.pi_rtt
        if rtt and rtt[0]:
            out.append(Text.assemble(("   pi ", "dim"), (f"rtt {rtt[1]:.1f}ms", "dim")))
        elif rtt and rtt[0] is False:
            out.append(Text.assemble(("   pi ", "dim"), ("unreachable", "bright_red")))
        if self.connected is False:
            out.insert(0, offline_status(self.last_snapshot))
        return Text("\n").join(out)

    # ---------------------------------------------------- voice (Inspiron speaker)
    async def voice_poll(self) -> None:
        """Worker: fetch the speaker's state twice a second; None while it can't be reached."""
        def fetch():
            with urllib.request.urlopen(SPEAKER_URL, timeout=2) as r:
                return json.loads(r.read().decode())
        while True:
            try:
                self.voice = await asyncio.to_thread(fetch)
                if self.voice is not None:
                    self.last_voice = time.monotonic()
            except Exception:
                self.voice = None
            self.query_one("#voice", Static).update(self.render_voice())
            await asyncio.sleep(0.5)

    def render_voice(self) -> Text:
        """What the speaker is doing right now, then the latest lines of the conversation that fit."""
        v = self.voice
        if v is None:
            return offline_status(self.last_voice)
        mark, colour, label = VOICE_STATES.get(v.get("state"), ("?", "dim", v.get("state", "?")))
        head = Text.assemble((f"{mark} ", colour), (label, f"bold {colour}"))
        if v.get("state") == "listening" and v.get("closes_at"):
            head.append(f" · stops in {max(0, int(v['closes_at'] - time.time()))}s", "dim")
        elif v.get("state") == "waiting" and v.get("since"):
            head.append(f" · idle {int((time.time() - v['since']) // 60)}m", "dim")
        size = self.query_one("#voice", Static).content_size
        width, rows = max(10, size.width), max(1, size.height - 2)
        lines, used = [], 0
        for line in reversed(v.get("lines") or []):
            who = "you" if line.get("who") == "you" else "b"
            text = f"{who} › {line.get('text', '')}"
            need = -(-len(text) // width)  # wrapped rows, rounded up
            if used + need > rows:
                break
            used += need
            old = time.time() - line.get("t", 0) > 300
            lines.insert(0, Text.assemble(
                (f"{who} › ", "dim" if old else ("bright_yellow" if who == "you" else "bright_cyan")),
                (line.get("text", ""), "dim" if old else ""),
            ))
        return Text("\n").join([head, Text(), *lines])

    def render_todo(self) -> Text:
        """NEXT UP is the board: open tasks, most important first."""
        out = []
        if self.connected is False or self.board_error:
            out.append(offline_status(self.last_board))
        if self.board_error:
            out.append(Text(f"  ✗ {self.board_error}", "bright_red"))
        if not self.tasks and self.last_board is not None:
            out.append(Text.assemble(("  ○ ", "bright_yellow"), ("board empty", "dim")))
        for t in self.tasks[:8]:
            doing = t.get("status") == "doing"
            blocked = t.get("status") == "blocked"
            mark = "  ◆ " if doing else ("  ✗ " if blocked else "  ○ ")
            colour = "bright_green" if doing else ("bright_red" if blocked else "bright_yellow")
            out.append(Text.assemble((mark, colour), (t.get("title", ""), ""), (f"  p{t.get('priority', 3)}", "dim")))
        more = len(self.tasks) - 8
        if more > 0:
            out.append(Text.assemble((f"  … {more} more", "dim")))
        return Text("\n").join(out)

    # ---------------------------------------------------- actions
    def action_toggle_pause(self) -> None:
        self.paused = not self.paused
        if self.paused:
            self.query_one("#mlog", RichLog).write(
                Text("— log paused (press p to resume) —", style="dim italic")
            )

    def action_save_screenshot(self) -> None:
        mlog = self.query_one("#mlog", RichLog)
        if hasattr(self, "export_screenshot"):
            try:
                svg = self.export_screenshot()
                with open(SCREENSHOT_PATH, "w") as f:
                    f.write(svg)
                mlog.write(Text(f"saved screenshot → {SCREENSHOT_PATH}", style="green"))
                self.notify(f"screenshot → {SCREENSHOT_PATH}")
            except Exception as e:
                mlog.write(Text(f"screenshot failed: {e}", style="red"))
        else:
            mlog.write(Text(
                "export_screenshot unavailable in this textual", style="red"))


if __name__ == "__main__":
    MissionControl().run()
