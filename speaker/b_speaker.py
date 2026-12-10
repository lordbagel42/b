#!/usr/bin/env python3
"""b's speaker: say "Hey B" near this machine and talk with b out loud, like a smart speaker.

Vosk listens for the wake phrase offline. On a wake it chimes and opens b's voice socket
(/eve/v1/voice/stream), where b transcribes, runs the turn with its memory and tools, and speaks
the answer. Vosk also finds where each thing you say ends, and only those utterances are sent. The
conversation ends after a quiet spell and the speaker goes back to listening.

The mic is muted while b talks, so b never hears itself through the speakers: to cut b off, wait
for it to finish. Audio from just before the wake was confirmed is sent with the first utterance,
so "Hey B, what time is it" works in one breath.

It serves what it's doing on STATUS_PORT for the mission-control TUI: waiting (for "Hey B"),
connecting, listening (with when it gives up), thinking, or speaking, plus the recent transcript.
"""

import json
import logging
import math
import os
import queue
import re
import threading
import time
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pyaudio
from vosk import KaldiRecognizer, Model, SetLogLevel
from websockets.exceptions import ConnectionClosed
from websockets.sync.client import connect

RATE = 16000
CHUNK = 1600  # 100 ms
TOKEN = os.environ["B_VOICE_TOKEN"]
SOCKET = os.environ.get("B_SPEAKER_URL", "wss://b.raygen.dev") + "/eve/v1/voice/stream?rate=16000&device=speaker"
MODEL = os.environ.get("B_SPEAKER_VOSK_MODEL", "/opt/b-speaker/vosk-model")
IDLE_SECONDS = float(os.environ.get("B_SPEAKER_IDLE_SECONDS", "15"))  # quiet time that ends a conversation
ANSWER_SECONDS = 120  # how long to wait for b to answer something it was asked
# GET /status returns what the speaker is doing, for the mission-control TUI on the b VM. LAN only.
STATUS_PORT = int(os.environ.get("B_SPEAKER_STATUS_PORT", "8791"))
ECHO_TAIL = 0.4  # seconds the mic stays muted after b's audio, for buffering and room echo
PREROLL = 10  # chunks (1 s) kept before speech starts, so its first syllable isn't clipped

# Restricting Vosk to a few phrases makes it fast and accurate. The extra words are decoys: without
# them, near misses such as "baby" or "hey babe" are forced onto "hey b".
GRAMMAR = [
    "hey b",
    "hey bee",
    "baby",
    "maybe",
    "they",
    "be",
    "bee",
    "b",
    "hey",
    "okay",
    "hey babe",
    "hey there",
    "abby",
    "obey",
    "heavy",
    "siri",
    "what",
    "careful",
    "hey what",
    "hey you",
    "hi",
    "the",
    "a",
    "and",
    "is",
    "it",
    "be careful",
    "[unk]",
]
WAKE = re.compile(r"\bhey (b|bee)\b")

log = logging.getLogger("b-speaker")


def tone(*notes, seconds=0.12, volume=0.25):
    out = bytearray()
    for freq in notes:
        n = int(RATE * seconds)
        for i in range(n):
            fade = min(1, i / 160, (n - i) / 160)
            out += int(32767 * volume * fade * math.sin(2 * math.pi * freq * i / RATE)).to_bytes(2, "little", signed=True)
    return bytes(out)


WAKE_CHIME = tone(660, 990)
DONE_CHIME = tone(990, 660)


class Speaker:
    """Owns the mic and speakers for the whole run; each conversation borrows them."""

    def __init__(self):
        pa = pyaudio.PyAudio()
        self.mic = pa.open(format=pyaudio.paInt16, channels=1, rate=RATE, input=True, frames_per_buffer=CHUNK)
        self.out = pa.open(format=pyaudio.paInt16, channels=1, rate=RATE, output=True, frames_per_buffer=CHUNK)
        self.queue: queue.Queue[tuple[bytes, bool]] = queue.Queue()
        self.agent_busy = False
        self.muted_until = 0.0
        self.last_output = 0.0
        threading.Thread(target=self._play, daemon=True).start()

    def read(self):
        return self.mic.read(CHUNK, exception_on_overflow=False)

    def muted(self):
        return self.agent_busy or time.monotonic() < self.muted_until

    def chime(self, sound):
        self.queue.put((sound, False))

    def output(self, audio):
        self.agent_busy = True
        self.queue.put((audio, True))

    def _play(self):
        while True:
            audio, from_agent = self.queue.get()
            self.out.write(audio)
            if from_agent:
                self.last_output = time.monotonic()
                self.muted_until = self.last_output + ECHO_TAIL
                if self.queue.empty():
                    self.agent_busy = False


class Status:
    """What the speaker is doing, served at GET /status for the mission-control TUI."""

    def __init__(self):
        self.doc = {"state": "starting", "since": time.time(), "closes_at": None, "lines": []}
        status = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                body = json.dumps(status.doc).encode() if self.path == "/status" else b"not found"
                self.send_response(200 if self.path == "/status" else 404)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(("0.0.0.0", STATUS_PORT), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()

    def set(self, state, closes_in=None):
        closes_at = None if closes_in is None else round(time.time() + closes_in)
        if state != self.doc["state"]:
            self.doc = {**self.doc, "state": state, "since": time.time(), "closes_at": closes_at}
        elif closes_at != self.doc["closes_at"]:
            self.doc = {**self.doc, "closes_at": closes_at}

    def line(self, who, text):
        self.doc = {**self.doc, "lines": [*self.doc["lines"], {"t": time.time(), "who": who, "text": text}][-20:]}


def converse(model, speaker, status, recent):
    speaker.chime(WAKE_CHIME)
    status.set("connecting")
    state = {"last": time.monotonic(), "waiting": False}
    with connect(SOCKET, additional_headers={"authorization": f"Bearer {TOKEN}"}, max_size=None) as ws:

        def receive():
            try:
                for message in ws:
                    if isinstance(message, bytes):
                        speaker.output(message)
                        continue
                    event = json.loads(message)
                    if event.get("type") in ("heard", "said"):
                        who = "you" if event["type"] == "heard" else "b"
                        log.info("%s: %s", who, event["text"])
                        status.line(who, event["text"])
                    elif event.get("type") == "turn":
                        state.update(last=time.monotonic(), waiting=event["state"] == "start")
            except ConnectionClosed as closed:
                log.info("socket closed: %s", closed)

        threading.Thread(target=receive, daemon=True).start()
        speech = KaldiRecognizer(model, RATE)
        # The audio from before the wake was confirmed often holds the request itself.
        utterance = list(recent)
        for chunk in utterance:
            speech.AcceptWaveform(chunk)
        preroll = deque(maxlen=PREROLL)
        while True:
            audio = speaker.read()
            if speaker.muted():
                audio = bytes(len(audio))
            done = speech.AcceptWaveform(audio)
            words = json.loads(speech.Result())["text"] if done else json.loads(speech.PartialResult())["partial"]
            if words and not utterance:
                utterance = list(preroll)  # speech just started
            if utterance:
                utterance.append(audio)
                state["last"] = time.monotonic()
            else:
                preroll.append(audio)
            if done:
                if words:
                    # Vosk heard the end of something said: send it, and b answers it.
                    for chunk in utterance:
                        ws.send(chunk)
                    ws.send(json.dumps({"type": "end"}))
                    state.update(last=time.monotonic(), waiting=True)
                utterance = []
            quiet = time.monotonic() - max(state["last"], speaker.last_output)
            if speaker.agent_busy:
                status.set("speaking")
            elif state["waiting"]:
                status.set("thinking")
            else:
                status.set("listening", closes_in=IDLE_SECONDS - quiet)
            if not speaker.agent_busy and not utterance and quiet > (ANSWER_SECONDS if state["waiting"] else IDLE_SECONDS):
                break
    speaker.chime(DONE_CHIME)


def main():
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    SetLogLevel(-1)
    status = Status()
    model = Model(MODEL)
    speaker = Speaker()
    log.info('listening for "Hey B"')
    while True:
        status.set("waiting")
        wake = KaldiRecognizer(model, RATE, json.dumps(GRAMMAR))
        recent = deque(maxlen=10)
        while True:
            audio = speaker.read()
            recent.append(audio)
            words = (
                json.loads(wake.Result())["text"] if wake.AcceptWaveform(audio) else json.loads(wake.PartialResult())["partial"]
            )
            if WAKE.search(words):
                break
        log.info("wake")
        try:
            converse(model, speaker, status, recent)
        except Exception:
            log.exception("conversation failed")
            time.sleep(2)
        log.info("listening again")


if __name__ == "__main__":
    main()
