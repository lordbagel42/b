#!/bin/sh
# b dashboard kiosk: X on the physical display (vt7), chromium fullscreen
exec xinit /root/kiosk-session.sh -- :0 vt7 -nolisten tcp -dpi 96
