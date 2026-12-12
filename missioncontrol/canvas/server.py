#!/usr/bin/env python3
"""b canvas server: serves render.html and holds the current UI spec for the Inspiron panel.

Stdlib only. Refuses to start without a token file. The spec lives in memory and in
<state-dir>/state.json (written atomically) so a server restart keeps a still-live spec;
expiry is evaluated on read and an expired spec is treated as absent (mission control).
"""
import argparse
import hmac
import json
import os
import re
import subprocess
import sys
import threading
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

ELEMENT_TYPES = {
    "column", "row", "grid", "stack", "pages",
    "text", "icon", "image", "stat", "badge", "divider", "spacer",
    "progress", "gauge", "sparkline", "chart", "table", "fields",
}
ICON_NAMES = {
    "thermometer", "droplet", "humidity", "wind", "sun", "moon", "cloud",
    "rain", "snow", "zap", "clock", "activity", "gauge", "check", "alert",
    "info", "star", "heart", "bot", "message", "battery",
}
KEY_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,48}$")
MAX_SPEC_BYTES = 64 * 1024
WARN_SPEC_BYTES = 32 * 1024
LOCAL_ADDRS = {"127.0.0.1", "::1"}


def now_iso():
    return datetime.now(timezone.utc).isoformat()


def parse_iso(text):
    if not text:
        return None
    try:
        dt = datetime.fromisoformat(str(text).replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def validate_spec(spec):
    """Return (warnings, error). Warnings suggest fixes; a non-None error means unusable."""
    warnings = []
    if not isinstance(spec, dict):
        return warnings, "spec must be an object"
    if not isinstance(spec.get("root"), str) or not spec.get("root"):
        return warnings, "spec.root must be a non-empty string"
    elements = spec.get("elements")
    if not isinstance(elements, dict):
        return warnings, "spec.elements must be an object"

    try:
        size = len(json.dumps(spec).encode("utf-8"))
    except (TypeError, ValueError):
        return warnings, "spec is not JSON-serializable"
    if size > MAX_SPEC_BYTES:
        return warnings, f"spec is {size} bytes, over the 64 KB limit"
    if size > WARN_SPEC_BYTES:
        warnings.append(f"spec is {size} bytes, over the 32 KB soft limit")
    if len(elements) > 200:
        warnings.append(f"spec has {len(elements)} elements, over the 200 soft limit")
    for key in elements:
        if not KEY_RE.match(str(key)):
            return warnings, f"invalid element key: {key!r}"

    if spec["root"] not in elements:
        warnings.append(f"root '{spec['root']}' is not in elements")
    for key, el in elements.items():
        if not isinstance(el, dict):
            warnings.append(f"element '{key}' is not an object")
            continue
        etype = el.get("type")
        if not isinstance(etype, str) or not etype:
            warnings.append(f"element '{key}' has no type")
        elif etype not in ELEMENT_TYPES:
            warnings.append(f"unknown element type '{etype}' in '{key}'")
        children = el.get("children", [])
        if children is not None and not isinstance(children, list):
            warnings.append(f"element '{key}' children must be a list")
        elif isinstance(children, list):
            for child in children:
                if child not in elements:
                    warnings.append(f"element '{key}' references missing child '{child}'")
        if etype == "icon":
            name = (el.get("props") or {}).get("name") if isinstance(el.get("props"), dict) else None
            if name not in ICON_NAMES:
                warnings.append(f"unknown icon '{name}' in '{key}'")
    return warnings, None


class State:
    def __init__(self, state_dir):
        self.dir = Path(state_dir)
        self.dir.mkdir(parents=True, exist_ok=True)
        self.path = self.dir / "state.json"
        self.lock = threading.Lock()
        self.spec = None
        self.title = None
        self.expires_at = None  # datetime | None
        self.shown_at = None
        self.revision = 0
        self._load()

    def _load(self):
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        expires = parse_iso(data.get("expires_at"))
        if data.get("spec") is None or expires is None or expires <= datetime.now(timezone.utc):
            return
        self.spec = data["spec"]
        self.title = data.get("title")
        self.expires_at = expires
        self.shown_at = parse_iso(data.get("shown_at"))
        self.revision = int(data.get("revision") or 0)

    def _persist(self):
        tmp = self.dir / f".state.json.tmp.{os.getpid()}"
        payload = {
            "spec": self.spec,
            "title": self.title,
            "expires_at": self.expires_at.isoformat() if self.expires_at else None,
            "shown_at": self.shown_at.isoformat() if self.shown_at else None,
            "revision": self.revision,
        }
        tmp.write_text(json.dumps(payload), encoding="utf-8")
        os.replace(tmp, self.path)

    def _clear_file(self):
        try:
            self.path.unlink()
        except FileNotFoundError:
            pass

    def _expire_if_needed(self):
        if self.spec is not None and self.expires_at is not None and self.expires_at <= datetime.now(timezone.utc):
            self.spec = None
            self.title = None
            self.expires_at = None
            self.shown_at = None
            self._clear_file()

    def current(self):
        with self.lock:
            self._expire_if_needed()
            return self.spec, self.title, self.expires_at, self.shown_at, self.revision

    def show(self, spec, title, ttl_minutes, default_ttl, max_ttl):
        ttl = default_ttl if ttl_minutes is None else ttl_minutes
        ttl = max(1, min(int(round(float(ttl))), int(max_ttl)))
        with self.lock:
            self.spec = spec
            self.title = title or None
            self.shown_at = datetime.now(timezone.utc)
            self.expires_at = self.shown_at + timedelta(minutes=ttl)
            self.revision += 1
            self._persist()
            return self.expires_at, ttl, self.revision

    def reset(self):
        with self.lock:
            self.spec = None
            self.title = None
            self.expires_at = None
            self.shown_at = None
            self.revision += 1
            self._clear_file()
            return self.revision


class Handler(BaseHTTPRequestHandler):
    server_version = "b-canvas/1"
    token = ""
    state: State  # Installed by main before accepting requests.
    default_ttl = 5
    max_ttl = 30
    render_path = Path(__file__).with_name("render.html")

    def log_message(self, format: str, *args) -> None:
        # One line per request, but GET /spec.json (every 4 s) and GET /healthz (every 2 s
        # from view.py) are polled constantly: keep the journal quiet for both.
        path = urlparse(self.path).path
        if self.command == "GET" and path in ("/spec.json", "/healthz"):
            return
        code = args[1] if len(args) > 1 else "?"
        line = f"{self.command} {self.path} {code} {self.client_address[0]}"
        sys.stdout.write(line + "\n")
        sys.stdout.flush()

    # -- helpers --
    def _send(self, status, body, content_type="application/json"):
        if isinstance(body, (dict, list)):
            body = json.dumps(body).encode("utf-8")
        elif isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _send_json(self, status, obj):
        self._send(status, obj, "application/json")

    def _authed(self, query):
        given = self.headers.get("X-B-Token") or (query.get("token") or [""])[0] or ""
        return hmac.compare_digest(given, self.token)

    def _is_local(self):
        addr = self.client_address[0]
        if addr.startswith("::ffff:"):
            addr = addr[len("::ffff:"):]
        return addr in LOCAL_ADDRS

    def _read_json(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            raise ValueError("bad Content-Length")
        if length < 0 or length > 1024 * 1024:
            raise ValueError("request body too large")
        raw = self.rfile.read(length) if length else b""
        return json.loads(raw.decode("utf-8")) if raw else {}

    # -- routing --
    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        parsed = urlparse(self.path)
        path, query = parsed.path, parse_qs(parsed.query)

        if path in ("/", "/index.html"):
            try:
                html = self.render_path.read_bytes()
            except OSError:
                return self._send_json(404, {"error": "render.html not found"})
            return self._send(200, html, "text/html; charset=utf-8")

        if path == "/healthz":
            spec, *_ = self.state.current()
            return self._send_json(200, {"ok": True, "view": "canvas" if spec is not None else "missioncontrol"})

        if path == "/spec.json":
            if not self._is_local() and not self._authed(query):
                return self._send_json(401, {"error": "unauthorized"})
            spec, title, expires, _shown, _rev = self.state.current()
            return self._send_json(200, {
                "view": "canvas" if spec is not None else "missioncontrol",
                "spec": spec,
                "title": title,
                "expires_at": expires.isoformat() if expires else None,
                "now": now_iso(),
            })

        if path == "/status":
            if not self._authed(query):
                return self._send_json(401, {"error": "unauthorized"})
            spec, title, expires, shown, revision = self.state.current()
            now = datetime.now(timezone.utc)
            return self._send_json(200, {
                "view": "canvas" if spec is not None else "missioncontrol",
                "title": title,
                "expires_at": expires.isoformat() if expires else None,
                "seconds_left": max(0, int((expires - now).total_seconds())) if expires and spec is not None else None,
                "age_seconds": int((now - shown).total_seconds()) if shown and spec is not None else None,
                "revision": revision,
            })

        if path == "/shot.png":
            if not self._authed(query):
                return self._send_json(401, {"error": "unauthorized"})
            return self._shot(query)

        return self._send_json(404, {"error": "not found"})

    def do_POST(self):
        parsed = urlparse(self.path)
        path, query = parsed.path, parse_qs(parsed.query)
        if path not in ("/show", "/reset"):
            return self._send_json(404, {"error": "not found"})
        if not self._authed(query):
            return self._send_json(401, {"error": "unauthorized"})
        if path == "/reset":
            # Body is optional/ignored, but drain it so the connection stays sane.
            try:
                self._read_json()
            except Exception:
                pass
            self.state.reset()
            return self._send_json(200, {"ok": True, "view": "missioncontrol"})
        if path == "/show":
            try:
                body = self._read_json()
            except Exception as exc:
                return self._send_json(400, {"error": f"bad JSON body: {exc}"})
            if not isinstance(body, dict) or "spec" not in body:
                return self._send_json(400, {"error": "body must be an object with a spec"})
            warnings, error = validate_spec(body.get("spec"))
            if error:
                return self._send_json(400, {"error": error, "warnings": warnings})
            ttl = body.get("ttl_minutes", None)
            if ttl is not None:
                try:
                    float(ttl)
                except (TypeError, ValueError):
                    return self._send_json(400, {"error": "ttl_minutes must be a number", "warnings": warnings})
            expires, applied_ttl, _rev = self.state.show(
                body["spec"], body.get("title"), ttl, self.default_ttl, self.max_ttl)
            return self._send_json(200, {
                "ok": True,
                "view": "canvas",
                "expires_at": expires.isoformat(),
                "ttl_minutes": applied_ttl,
                "warnings": warnings,
            })
        return self._send_json(404, {"error": "not found"})

    def _shot(self, query):
        wake = (query.get("wake") or [""])[0] in ("1", "true", "yes")
        env = {**os.environ, "DISPLAY": ":0"}
        if wake:
            try:
                subprocess.run(["xset", "dpms", "force", "on"], env=env, timeout=5,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            except Exception:
                pass  # best effort; the capture below reports the real failure
        try:
            proc = subprocess.run(
                ["import", "-window", "root", "png:-"],
                env=env, timeout=10, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            )
        except subprocess.TimeoutExpired:
            return self._send_json(503, {"error": "screenshot timed out after 10s"})
        except OSError as exc:
            return self._send_json(503, {"error": str(exc)})
        if proc.returncode != 0 or not proc.stdout:
            err = proc.stderr.decode("utf-8", "replace").strip()
            return self._send_json(503, {"error": err or f"import exited {proc.returncode}"})
        return self._send(200, proc.stdout, "image/png")


def env_int(name, fallback):
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return fallback
    try:
        return int(raw)
    except ValueError:
        return fallback


def main(argv=None):
    p = argparse.ArgumentParser(description="b canvas server")
    p.add_argument("--host", default=os.environ.get("B_CANVAS_HOST", "0.0.0.0"))
    p.add_argument("--port", type=int, default=env_int("B_CANVAS_PORT", 8787))
    p.add_argument("--state-dir", default=os.environ.get("B_CANVAS_STATE_DIR", "/var/lib/b-canvas"))
    p.add_argument("--token-file", default=os.environ.get("B_CANVAS_TOKEN_FILE", "/etc/b-canvas/token"))
    p.add_argument("--default-ttl", type=int, default=env_int("B_CANVAS_DEFAULT_TTL", 5))
    p.add_argument("--max-ttl", type=int, default=env_int("B_CANVAS_MAX_TTL", 30))
    args = p.parse_args(argv)

    try:
        token = Path(args.token_file).read_text(encoding="utf-8").strip()
    except OSError as exc:
        print(f"b-canvas: cannot read token file {args.token_file}: {exc}; refusing to start without auth", file=sys.stderr)
        return 1
    if not token:
        print(f"b-canvas: token file {args.token_file} is empty; refusing to start without auth", file=sys.stderr)
        return 1

    Handler.token = token
    Handler.state = State(args.state_dir)
    Handler.default_ttl = args.default_ttl
    Handler.max_ttl = args.max_ttl
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"b-canvas listening on {args.host}:{args.port} (state {args.state_dir})", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
