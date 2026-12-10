#!/bin/sh
# Turns this machine's mic and speakers into b's smart speaker: say "Hey B" and talk.
# Rerun it to update.
# usage: curl -fsSL https://raw.githubusercontent.com/lordbagel42/b/main/speaker/install.sh | sh -s -- AGENT_ID
set -eu

[ "$(id -u)" = 0 ] || { echo "run this as root" >&2; exit 1; }
AGENT_ID=${1:?usage: install.sh ELEVENLABS_AGENT_ID}
DIR=/opt/b-speaker
SRC=${B_SPEAKER_SRC:-https://raw.githubusercontent.com/lordbagel42/b/main/speaker/b_speaker.py}
MODEL=vosk-model-small-en-us-0.15

apt-get update -qq && apt-get install -y -qq python3-venv python3-pyaudio alsa-utils curl >/dev/null

mkdir -p "$DIR"
# System site packages bring in Debian's PyAudio, so nothing needs compiling.
[ -x "$DIR/venv/bin/python" ] || python3 -m venv --system-site-packages "$DIR/venv"
"$DIR/venv/bin/pip" install -q --upgrade elevenlabs vosk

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

# Keeps an ELEVENLABS_API_KEY someone added, for when the agent requires auth.
touch /etc/b-speaker.env && chmod 600 /etc/b-speaker.env
sed -i '/^B_SPEAKER_AGENT_ID=/d' /etc/b-speaker.env
echo "B_SPEAKER_AGENT_ID=$AGENT_ID" >>/etc/b-speaker.env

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
