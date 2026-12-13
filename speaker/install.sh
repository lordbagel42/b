#!/bin/sh
# Turns this machine's mic and speakers into b's smart speaker: say "Hey B" and talk.
# Rerun it to update.
# It talks to b with b's B_VOICE_TOKEN, which must be in /etc/b-speaker.env as B_VOICE_TOKEN=...
# usage: curl -fsSL https://raw.githubusercontent.com/lordbagel42/b/main/speaker/install.sh | sh
set -eu

[ "$(id -u)" = 0 ] || { echo "run this as root" >&2; exit 1; }
DIR=/opt/b-speaker
SRC=${B_SPEAKER_SRC:-https://raw.githubusercontent.com/lordbagel42/b/main/speaker/b_speaker.py}
MODEL=vosk-model-small-en-us-0.15

apt-get update -qq && apt-get install -y -qq python3-venv python3-pyaudio alsa-utils curl >/dev/null

mkdir -p "$DIR"
# System site packages bring in Debian's PyAudio, so nothing needs compiling.
[ -x "$DIR/venv/bin/python" ] || python3 -m venv --system-site-packages "$DIR/venv"
"$DIR/venv/bin/pip" uninstall -q -y elevenlabs 2>/dev/null || true
"$DIR/venv/bin/pip" install -q --upgrade vosk websockets

if [ ! -d "$DIR/vosk-model" ]; then
  curl -fsSL -o "/tmp/$MODEL.zip" "https://alphacephei.com/vosk/models/$MODEL.zip"
  "$DIR/venv/bin/python" -c "import zipfile; zipfile.ZipFile('/tmp/$MODEL.zip').extractall('$DIR')"
  mv "$DIR/$MODEL" "$DIR/vosk-model"
  rm "/tmp/$MODEL.zip"
fi

case "$SRC" in
  http*) curl -fsSL -o "$DIR/b_speaker.py" "$SRC" ;;
  *) cp "$SRC" "$DIR/b_speaker.py" ;;
esac

touch /etc/b-speaker.env && chmod 600 /etc/b-speaker.env
sed -i -e '/^B_SPEAKER_AGENT_ID=/d' -e '/^ELEVENLABS_API_KEY=/d' /etc/b-speaker.env
grep -q '^B_VOICE_TOKEN=.' /etc/b-speaker.env || { echo "add B_VOICE_TOKEN=... to /etc/b-speaker.env, then rerun" >&2; exit 1; }

cat >/etc/systemd/system/b-speaker.service <<EOF
[Unit]
Description=b speaker ("Hey B")
After=network-online.target sound.target
Wants=network-online.target

[Service]
EnvironmentFile=/etc/b-speaker.env
Environment=PYTHONUNBUFFERED=1
ExecStart=$DIR/venv/bin/python $DIR/b_speaker.py
Restart=always
RestartSec=5
User=root

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable b-speaker
systemctl restart b-speaker
echo 'b speaker is up. Say "Hey B". Logs: journalctl -u b-speaker -f'
