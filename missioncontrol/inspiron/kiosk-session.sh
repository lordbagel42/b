#!/bin/sh
# inspiron's physical screen: b's mission-control TUI is the default view. It runs in tmux "mc"
# on the b satellite (192.168.0.38), attached over ssh in a fullscreen xterm; 199x52 at
# DejaVu Sans Mono 10 fills the 1600x900 panel at +0+0.
#
# The canvas is a temporary second view: a chromium kiosk served by b-canvas.service
# (python3 /opt/b-canvas/server.py). When b pushes a spec, the panel shows the canvas
# instead of mission control, then auto-returns to mission control after the spec's TTL
# (default 5 min, max 30). Mission control is what shows at boot and after anything
# restarts; view.py fails safe to it when the canvas server is unreachable.
#
# view.py (below) owns the two windows and nothing else: it polls the canvas server's
# /healthz and swaps between the xterm and chromium. It never touches b-speaker.service
# or the tmux session on 192.168.0.38 (detaching the xterm leaves that tmux alive).
xset s off -dpms s noblank
unclutter -idle 3 -root &
exec python3 /opt/b-canvas/view.py
