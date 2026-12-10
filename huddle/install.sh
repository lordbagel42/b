#!/bin/sh
# Runs b's Slack huddle bridge (bridge.mjs) on this machine. Rerun it to update.
# Needs node 20+ and chromium, and B_VOICE_TOKEN=... in /etc/b-huddle.env.
# usage: curl -fsSL https://raw.githubusercontent.com/lordbagel42/b/main/huddle/install.sh | sh
set -eu

[ "$(id -u)" = 0 ] || { echo "run this as root" >&2; exit 1; }
DIR=/opt/b-huddle
SRC=${B_HUDDLE_SRC:-https://raw.githubusercontent.com/lordbagel42/b/main/huddle}

command -v chromium >/dev/null || { apt-get update -qq && apt-get install -y -qq chromium >/dev/null; }
mkdir -p "$DIR"
for f in bridge.mjs page.html chime-entry.js package.json; do
  case "$SRC" in
    http*) curl -fsSL -o "$DIR/$f" "$SRC/$f" ;;
    *) cp "$SRC/$f" "$DIR/$f" ;;
  esac
done
cd "$DIR" && npm install --silent --no-audit --no-fund && npm run --silent build

touch /etc/b-huddle.env && chmod 600 /etc/b-huddle.env
grep -q '^B_VOICE_TOKEN=.' /etc/b-huddle.env || { echo "add B_VOICE_TOKEN=... to /etc/b-huddle.env, then rerun" >&2; exit 1; }

cat >/etc/systemd/system/b-huddle.service <<UNIT
[Unit]
Description=b Slack huddle bridge
After=network-online.target
Wants=network-online.target

[Service]
EnvironmentFile=/etc/b-huddle.env
ExecStart=$(command -v node) $DIR/bridge.mjs
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable b-huddle
systemctl restart b-huddle
echo 'huddle bridge is up on 127.0.0.1:8791. Logs: journalctl -u b-huddle -f'
