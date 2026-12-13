#!/usr/bin/env python3
"""b — MISSION CONTROL event bus.

Tiny stdlib-only HTTP server (http.server) on 0.0.0.0:8900.
POST /event (or POST /) with a JSON body {"tag": ..., "msg": ..., "level": ...}
appends one JSON line to /var/lib/mc-events/events.jsonl (open-append-close).
Form-encoded bodies and query args are also accepted for convenience.
GET /healthz -> 200. Logs go to stdout (journald via systemd), never to the
events file.

Started by b-mc-bus.service.
"""

import json
import sys
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

HOST = "0.0.0.0"
PORT = 8900
EVENTS_FILE = "/var/lib/mc-events/events.jsonl"
ALLOWED_PATHS = ("/", "/event", "/events")


def record(tag, msg, level):
    """Append one JSON line to the events file; print to stdout (journal)."""
    ts = datetime.now().astimezone().isoformat(timespec="seconds")
    line = {"ts": ts, "tag": tag, "msg": msg, "level": level}
    with open(EVENTS_FILE, "a") as f:
        f.write(json.dumps(line, ensure_ascii=False) + "\n")
    print(f"[bus] {ts} [{tag}] {msg}", flush=True)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    # -- plumbing --------------------------------------------------------
    def log_message(self, format: str, *args) -> None:  # keep default request log to journal too
        sys.stdout.write("%s - %s\n" % (self.address_string(), format % args))
        sys.stdout.flush()

    def _reply(self, code, body=b"ok\n", ctype="text/plain; charset=utf-8"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _extract(self, query, body):
        """Return (tag, msg, level) from query string / body (json or form)."""
        tag = query.get("tag", [None])[0]
        msg = query.get("msg", query.get("message", [None]))[0]
        level = query.get("level", [None])[0]
        if msg is None and body:
            ctype = (self.headers.get("Content-Type") or "").lower()
            stripped = body.strip()
            if "json" in ctype or stripped.startswith(b"{"):
                try:
                    d = json.loads(stripped)
                except ValueError:
                    d = {}
                if isinstance(d, dict):
                    tag = tag or d.get("tag")
                    msg = d.get("msg", d.get("message", ""))
                    level = level or d.get("level")
            else:  # form-encoded
                form = parse_qs(body.decode("utf-8", "replace"))
                tag = tag or form.get("tag", [None])[0]
                msg = form.get("msg", form.get("message", [None]))[0]
                level = level or form.get("level", [None])[0]
        return (str(tag or "SYS"), str(msg or ""), str(level or "info"))

    # -- routes ----------------------------------------------------------
    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/healthz":
            self._reply(200, b'{"status":"ok"}\n', "application/json")
            return
        if parsed.path in ALLOWED_PATHS:  # convenience: query args
            tag, msg, _ = self._extract(parse_qs(parsed.query), b"")
            if msg:
                record(tag, msg, parse_qs(parsed.query).get("level", ["info"])[0])
                self._reply(200)
            else:
                self._reply(200, b'{"status":"ok","hint":"POST /event"}\n',
                            "application/json")
            return
        self._reply(404, b"not found\n")

    def do_POST(self):
        parsed = urlparse(self.path)
        if parsed.path not in ALLOWED_PATHS:
            self._reply(404, b"not found\n")
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        body = self.rfile.read(length) if length > 0 else b""
        tag, msg, level = self._extract(parse_qs(parsed.query), body)
        if not msg:
            self._reply(400, b'{"error":"empty msg"}\n', "application/json")
            return
        record(tag, msg, level)
        self._reply(200)


def main():
    print(f"[bus] listening on {HOST}:{PORT}, appending to {EVENTS_FILE}",
          flush=True)
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
