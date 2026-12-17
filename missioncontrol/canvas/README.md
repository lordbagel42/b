# Mission Control canvas

A second, temporary view for the Inspiron wall display (1600x900, Debian 13 Proxmox host
`inspiron`, 192.168.0.8), next to the default mission-control TUI.

How it fits together:

- `server.py` (`b-canvas.service`, port 8787) holds the current UI spec in memory and in
  `/var/lib/b-canvas/state.json`. It serves `render.html`, answers `/spec.json`, and takes
  authenticated `POST /show` / `POST /reset` requests.
- `render.html` is the spec renderer. Chromium loads it from `http://127.0.0.1:8787/`,
  polls `/spec.json` every 4 s, and draws the spec (see "Spec format" below).
- `view.py` runs inside the X session (`/root/kiosk-session.sh` execs it). Every 2 s it
  asks `/healthz` which view is wanted and makes exactly one window exist: the mission
  control xterm (ssh + `tmux attach -t mc` on 192.168.0.38) or the kiosk chromium. It
  fails safe to mission control when the server is unreachable, starts mission control
  at boot, and never touches `b-speaker.service` or the far-side tmux session.
- `agent/lib/satellites/screen.ts` + `agent/tools/screen_show.ts` / `screen_reset.ts` are how b
  pushes a spec: b writes the JSON to the `pi` Satellite and curls the box from there
  (see "How b pushes a spec" in the repo), so the token never leaves the Satellite.

**TTL behaviour.** A pushed spec shows for `ttl_minutes` (default 5, clamped 1–30 by the
server), then expires: `/spec.json` goes back to `{"view": "missioncontrol"}`, the state
file is cleared, and `view.py` swaps the panel back to mission control within ~2 s.
Mission control is what shows at boot and the panel always starts on mission control —
a server restart or reboot always starts on mission control first. (A server restart
keeps a still-live spec from `state.json`, so the supervisor will put that canvas back
up within a couple of seconds and it still expires at its original time; after a reboot
the TTL has in practice already elapsed.)

**Pushing a spec does not wake a DPMS-off panel.** If the panel has gone to sleep,
`xset s off -dpms s noblank` in the kiosk session should normally prevent that, but a
manually blanked panel stays blank: use `wake: true` in `screen_show`, or
`GET /shot.png?wake=1`, to force it on.

## Install on the Inspiron (Debian 13, root)

```sh
apt-get install -y git imagemagick x11-apps   # git (clone below), import (screenshots) and xset (waking)
# chromium and python3 are already installed; the server/view are stdlib-only python3.

mkdir -p /opt/b-canvas /var/lib/b-canvas /etc/b-canvas
install -d -m700 /etc/b-canvas
openssl rand -hex 32 > /etc/b-canvas/token && chmod 600 /etc/b-canvas/token
# The same token value must exist on the pi satellite b pushes from:
#   /root/.b-canvas/token   (mode 0600)

git clone --depth 1 https://github.com/lordbagel42/b /tmp/b-src && install -m644 /tmp/b-src/missioncontrol/canvas/{server.py,view.py,render.html} /opt/b-canvas/
install -m644 /tmp/b-src/missioncontrol/canvas/b-canvas.service /etc/systemd/system/b-canvas.service
install -m755 /tmp/b-src/missioncontrol/inspiron/kiosk-session.sh /root/kiosk-session.sh

systemctl daemon-reload
systemctl enable --now b-canvas.service
systemctl restart kiosk.service   # briefly blanks the panel; the session now execs view.py
```

The Inspiron runs Debian 13 with git now installed, so a `git clone --depth 1 -b main` of this repo is the way to refresh `/opt/b-canvas` (render.html is read from disk per request, so a renderer-only change needs no service restart; server.py and view.py need `systemctl restart b-canvas` / `kiosk` respectively).

To update later, re-run the `install` lines above, then
`systemctl restart b-canvas.service && systemctl restart kiosk.service`.

The server refuses to start if `/etc/b-canvas/token` is missing or empty — check
`journalctl -u b-canvas` if it will not come up. It creates `/var/lib/b-canvas` if
missing. Flags (also env `B_CANVAS_*`): `--host 0.0.0.0 --port 8787
--state-dir /var/lib/b-canvas --token-file /etc/b-canvas/token --default-ttl 5
--max-ttl 30`.

## Check it

```sh
curl -s localhost:8787/healthz
# {"ok": true, "view": "missioncontrol"}   (or "canvas" while a spec is live)
journalctl -u b-canvas -f
journalctl -u kiosk -f     # view.py logs each transition, e.g. "view: missioncontrol -> canvas (...)"
```

Push a spec by hand, and reset it:

```sh
cat > /tmp/push.json <<'JSON'
{"spec": {"root": "t", "elements": {"t": {"type": "text", "props": {"text": "hello", "size": "xl"}}}}, "ttl_minutes": 5, "title": "test"}
JSON
curl -sS -X POST -H "X-B-Token: $(cat /etc/b-canvas/token)" -H "content-type: application/json" --data-binary @/tmp/push.json localhost:8787/show
curl -sS -X POST -H "X-B-Token: $(cat /etc/b-canvas/token)" localhost:8787/reset
```

`GET /status` (auth) reports view/title/expiry/age/revision. `GET /spec.json` needs no
token from localhost (that is how the kiosk chromium loads it) but requires the token
from any other host. Auth is `X-B-Token` or `?token=`, compared in constant time.

Grab a screenshot of the real panel:

```sh
DISPLAY=:0 import -window root /tmp/shot.png
# or, over HTTP (auth; wake=1 forces DPMS on first):
curl -sS -H "X-B-Token: $(cat /etc/b-canvas/token)" localhost:8787/shot.png?wake=1 > /tmp/shot.png
```

## Spec format

Mirror of the Atom device screens: `{root, state?, theme?, elements}` with `elements` a
flat map of key → element; containers refer to children by key. Every element is
`{type, props?, children?, visible?}`; `visible: false` hides it and its subtree. The
footer in the bottom-right corner shows `<title> · canvas · Nm` (minutes left) where
title comes from the `/show` body's `title`, then `spec.title`, then the root's
`props.title`, else `b`.

Common props on every element: `width`, `height` (px number, `"fill"`, or `"50%"`),
`grow` (flex grow), `padding` (n | `[v,h]` | `[t,r,b,l]`), `gap`, `align` / `justify`
(containers), `background`, `border`, `radius`, `color`. `variant: "card"` gives a
rounded card surface (background `#131a22`, 1px `#1f2a35` outline, radius 16, padding 20,
overridable per-prop). Sizes (`size`): `xs` 14, `sm` 17, `md` 21, `lg` 28, `xl` 40,
`xxl` 56, `huge` 84, or a raw px number. Colour tokens: `"muted"` (`#8b98a8`), `"accent"`
(theme accent, default `#22d3ee`), or any hex value. Theme: `{accent, bg}` hex
(background default `#0a0e14`). Numbers may use `mono: true` for a monospace font.

| Type | Props / notes |
|---|---|
| `column`, `row` | containers; `gap`, `padding`, `align`, `justify`, `grow` |
| `grid` | container, fills row by row; `columns` |
| `stack` | children stacked; each child's own `props.place`: `fill`/`center`/`top`/`bottom`/`left`/`right`/`top-left`/`top-right`/`bottom-left`/`bottom-right` |
| `pages` | shows only the child whose key or index equals `props.active` |
| `text` | `text`, `size`, `color`, `mono`, `align`, `weight`/`bold` |
| `icon` | `name`, `size`, `color` — see icon list below |
| `image` | `src` (https URL), `fit` (`cover`/`contain`/`fill`/`none`/`scale-down`), `alt` |
| `stat` | `label`, `value`, `unit`, `icon`, `sub`, `size`, `color`, `mono` |
| `badge` | `text` (or `label`/`value`), `color` |
| `divider` | `color`, `orientation: "vertical"` |
| `spacer` | `size` (px) |
| `progress` | `value`, `min`, `max`, `label`, `color`, `thickness` |
| `gauge` | 270° arc, `value`, `min`, `max`, `unit`, `label`, `color`, `size` |
| `sparkline` | `data` (numbers) or `series`, `min`, `max`, `color`, `height`; no axes |
| `chart` | `kind`: `line`/`area`/`bar`/`pie`/`donut`; `title`; `categories`; `series: [{name, values, color?}]` (line/area/bar); `segments: [{label, value, color?}]` (pie/donut); `min`, `max`, `unit`, `xLabel`, `yLabel`, `height`, `legend` (default on for >1 series and pie/donut) |
| `table` | `headers`, `rows` (max ~10 shown), `align?`, `caption?` |
| `fields` | `items: [{label, value}]`, `columns` (default 2) |

Icons (`props.name`, stroke SVG, unknown names fall back to an emoji if one is mapped,
else a small dot — never a hole): `thermometer`, `droplet`, `humidity`, `wind`, `sun`,
`moon`, `cloud`, `rain`, `snow`, `zap`, `clock`, `activity`, `gauge`, `check`, `alert`,
`info`, `star`, `heart`, `bot`, `message`, `battery`.

Limits and robustness: unknown element types render a muted `unknown element: X`
placeholder instead of breaking the page; malformed specs keep the previous frame.
Specs over 32 KB warn, over 64 KB are rejected (400), over 200 elements warns. The
renderer fetches nothing but `/spec.json` (plus `image` `src` URLs). Line charts are
smoothed (Catmull-Rom → cubic bézier) with gridlines, thinned x labels, and a dot +
label on each series' last point; area adds a gradient fill; bars are grouped with
rounded tops; pie/donut slices get percentage labels when they fit and the donut hole
shows the total.

### Worked example: a weather panel

```json
{
  "theme": {"accent": "#22d3ee"},
  "root": "app",
  "elements": {
    "app": {"type": "column", "props": {"padding": 40, "gap": 24}, "children": ["title", "hero", "fields1", "table1"]},
    "title": {"type": "text", "props": {"text": "Boise", "size": "lg", "color": "muted"}},
    "hero": {"type": "row", "props": {"gap": 32, "grow": 1}, "children": ["temp", "chart1"]},
    "temp": {"type": "stat", "props": {"label": "now", "value": 41, "unit": "°F", "icon": "thermometer"}},
    "chart1": {"type": "chart", "variant": "card", "props": {"kind": "line", "grow": 1, "title": "today °F", "categories": ["12a", "2a", "4a", "6a", "8a", "10a"], "series": [{"name": "temp", "values": [38, 37, 36, 39, 44, 41]}]}},
    "fields1": {"type": "fields", "props": {"columns": 3, "items": [{"label": "humidity", "value": "38%"}, {"label": "wind", "value": "7 mph"}, {"label": "feels like", "value": "39°F"}]}},
    "table1": {"type": "table", "props": {"caption": "next days", "headers": ["day", "high", "low", "cond"], "rows": [["tue", 52, 31, "sun"], ["wed", 48, 29, "snow"], ["thu", 45, 27, "cloud"]]}}
  }
}
```

Push it as the `spec` field of `POST /show` with `{"ttl_minutes": 5, "title": "weather"}`
(and b can do the same for you with `screen_show`).
