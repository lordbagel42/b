#!/bin/sh
# Turns this machine into one of b's Satellites. b gets full control of it, so use a dedicated box.
# Rerun it on a paired Satellite to update it.
# On a machine whose network b must not scan (a VPS, where sweeping the provider's neighbors breaks their
# AUP), also run `touch /var/lib/b-satellite/no-scan`. B_SATELLITE_ALLOW_SCAN=1 overrides that opt-out.
# usage: curl -fsSL https://b.raygen.dev/eve/v1/satellite/install.sh | sh -s -- --name homelab --labels homelab,kubectl
set -eu

[ "$(id -u)" = 0 ] || { echo "run this as root" >&2; exit 1; }
command -v systemctl >/dev/null || { echo "a Satellite needs systemd" >&2; exit 1; }

DIR=/opt/b-satellite
SRC=${B_SATELLITE_SRC:-https://raw.githubusercontent.com/lordbagel42/b/main/satellite/satellite.ts}

if command -v apt-get >/dev/null; then
  apt-get update -qq && apt-get install -y -qq curl unzip ca-certificates bash iproute2 iputils-ping >/dev/null
fi

mkdir -p "$DIR"
[ -x "$DIR/bin/bun" ] || curl -fsSL https://bun.sh/install | BUN_INSTALL="$DIR" bash >/dev/null

if ! command -v cloudflared >/dev/null; then
  case "$(uname -m)" in
    x86_64) ARCH=amd64 ;;
    aarch64 | arm64) ARCH=arm64 ;;
    armv7l) ARCH=arm ;;
    *) echo "unsupported architecture $(uname -m)" >&2; exit 1 ;;
  esac
  curl -fsSL -o /usr/local/bin/cloudflared "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-$ARCH"
  chmod +x /usr/local/bin/cloudflared
fi

curl -fsSL -o "$DIR/satellite.ts" "$SRC"
# Rerunning the installer on a paired Satellite only updates it.
[ -f /etc/b-satellite/config.json ] || "$DIR/bin/bun" "$DIR/satellite.ts" pair "$@"

cat >/etc/systemd/system/b-satellite.service <<EOF
[Unit]
Description=b Satellite
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=$DIR/bin/bun $DIR/satellite.ts serve
Restart=always
RestartSec=3
User=root
# Long jobs run detached from the daemon; restarting it must not kill them.
KillMode=process

[Install]
WantedBy=multi-user.target
EOF

cat >/etc/systemd/system/b-satellite-tunnel.service <<EOF
[Unit]
Description=b Satellite tunnel
After=network-online.target
Wants=network-online.target

[Service]
EnvironmentFile=/etc/b-satellite/tunnel.env
ExecStart=/usr/local/bin/cloudflared --no-autoupdate tunnel run
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable b-satellite b-satellite-tunnel
systemctl restart b-satellite b-satellite-tunnel
echo "Satellite is up. b can reach it now."
