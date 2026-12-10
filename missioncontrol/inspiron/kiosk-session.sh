#!/bin/sh
# inspiron's physical screen: b's mission-control TUI, which runs in tmux "mc" on the b satellite
# (192.168.0.38). Replaces the old chromium-html kiosk: the page at :8080 is still served, but the
# screen shows the TUI now. 199x52 at DejaVu Sans Mono 10 fills the 1600x900 panel at +0+0.
xset s off -dpms s noblank
unclutter -idle 3 -root &
while :; do
  xterm -geometry 199x52+0+0 -fa "DejaVu Sans Mono" -fs 10 -bg black -fg "#c8c8c8" \
    -e ssh -tt -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=20 \
    root@192.168.0.38 "tmux attach -t mc"
  sleep 3
done
