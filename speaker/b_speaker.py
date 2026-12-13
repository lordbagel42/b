#!/usr/bin/env python3
"""b's speaker: say "Hey B" near this machine and talk with b out loud, like a smart speaker.

Vosk listens for the wake phrase offline. On a wake it chimes and opens b's voice socket
(/eve/v1/voice/stream), where b transcribes, runs the turn with its memory and tools, and speaks
the answer. Vosk also finds where each thing you say ends, and only those utterances are sent. The
conversation ends after a quiet spell and the speaker goes back to listening.

The mic is muted while b talks, so b never hears itself through the speakers. Only the wake
phrase gets through: "Hey B" while b is talking cuts it off and starts a new request. Audio from just before the wake was confirmed is sent with the first utterance,
so "Hey B, what time is it" works in one breath.

It serves what it's doing on STATUS_PORT for the mission-control TUI: waiting (for "Hey B"),
connecting, listening (with when it gives up), thinking, or speaking, plus the recent transcript.
"""

import contextlib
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
from typing import TypedDict

import pyaudio
from vosk import KaldiRecognizer, Model, SetLogLevel
from websockets.exceptions import ConnectionClosed
from websockets.sync.client import ClientConnection, connect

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
        self.heard: queue.Queue[bytes] = queue.Queue()
        self.agent_busy = False
        self.discarding = False  # after a cut-off, until b starts its next answer
        self.muted_until = 0.0
        self.last_output = 0.0
        threading.Thread(target=self._play, daemon=True).start()
        threading.Thread(target=self._listen, daemon=True).start()

    def read(self):
        return self.heard.get()

    def _listen(self):
        # Reads the mic nonstop: when the main loop stalls, such as while a conversation starts, the
        # mic's own small buffer would overflow and drop the middle of what was said.
        while True:
            self.heard.put(self.mic.read(CHUNK, exception_on_overflow=False))

    def muted(self):
        # After a cut-off the mic is live right away: what follows "Hey B" is the new request.
        return not self.discarding and (self.agent_busy or time.monotonic() < self.muted_until)

    def chime(self, sound):
        self.queue.put((sound, False))

    def output(self, audio):
        if self.discarding:
            return
        self.agent_busy = True
        self.queue.put((audio, True))

    def cut(self):
        """Stops b mid-sentence and drops what it already sent."""
        self.discarding = True
        while not self.queue.empty():
            self.queue.get_nowait()
        self.agent_busy = False

    def _play(self):
        while True:
            audio, from_agent = self.queue.get()
            # Written in small pieces so a cut-off takes effect within 100 ms.
            for i in range(0, len(audio), CHUNK * 2):
                if from_agent and self.discarding:
                    break
                self.out.write(audio[i : i + CHUNK * 2])
            if from_agent:
                self.last_output = time.monotonic()
                self.muted_until = self.last_output + ECHO_TAIL
                if self.queue.empty():
                    self.agent_busy = False


class StatusDocument(TypedDict):
    state: str
    since: float
    closes_at: int | None
    lines: list[dict[str, str | float]]


class Status:
    """What the speaker is doing, served at GET /status for the mission-control TUI."""

    def __init__(self):
        self.doc: StatusDocument = {"state": "starting", "since": time.time(), "closes_at": None, "lines": []}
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

    def set(self, state: str, closes_in: float | None = None):
        closes_at = None if closes_in is None else round(time.time() + closes_in)
        if state == self.doc["state"] and closes_at == self.doc["closes_at"]:
            return
        doc = self.doc.copy()
        if state != doc["state"]:
            doc["state"] = state
            doc["since"] = time.time()
        doc["closes_at"] = closes_at
        self.doc = doc

    def line(self, who: str, text: str):
        doc = self.doc.copy()
        doc["lines"] = [*doc["lines"][-19:], {"t": time.time(), "who": who, "text": text}]
        self.doc = doc


def feed_wake(recognizer, audio):
    """Feeds the wake recognizer and says whether it just heard "Hey B"."""
    done = recognizer.AcceptWaveform(audio)
    words = json.loads(recognizer.Result())["text"] if done else json.loads(recognizer.PartialResult())["partial"]
    return bool(WAKE.search(words))


class ConversationState(TypedDict):
    last: float
    open: int
    ws: ClientConnection | None


def converse(model, speaker, status, recent):
    speaker.chime(WAKE_CHIME)
    status.set("connecting")
    # `open` counts utterances sent that b hasn't finished answering; the socket sends one "turn end" each.
    state: ConversationState = {"last": time.monotonic(), "open": 0, "ws": None}
    lock = threading.Lock()
    outbox: queue.Queue[list[bytes] | None] = queue.Queue()  # utterances to send, in order
    ended = threading.Event()

    # Connects while the mic keeps listening: the request usually follows "Hey B" without a pause,
    # and audio not read while connecting would be lost.
    def run_socket():
        try:
            with connect(SOCKET, additional_headers={"authorization": f"Bearer {TOKEN}"}, max_size=None) as ws:
                state["ws"] = ws

                def send():
                    try:
                        while (utterance := outbox.get()) is not None:
                            for chunk in utterance:
                                ws.send(chunk)
                            ws.send(json.dumps({"type": "end"}))
                    except ConnectionClosed:
                        pass

                threading.Thread(target=send, daemon=True).start()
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
                        state["last"] = time.monotonic()
                        if event["state"] == "start":
                            speaker.discarding = False
                        else:
                            with lock:
                                state["open"] = max(0, state["open"] - 1)
        except (OSError, ConnectionClosed) as error:
            log.warning("socket closed: %s", error)
        finally:
            outbox.put(None)
            ended.set()

    threading.Thread(target=run_socket, daemon=True).start()
    speech = KaldiRecognizer(model, RATE)
    # The audio from before the wake was confirmed often holds the request itself.
    utterance = list(recent)
    for chunk in utterance:
        speech.AcceptWaveform(chunk)
    # The mic as heard, even while muted. Kept short: it's mostly b's own voice up to the cut-off.
    preroll_raw = deque(maxlen=PREROLL // 2)
    preroll = deque(maxlen=PREROLL)
    # Listens for "Hey B" on the unmuted mic while b talks, so it can be cut off.
    barge = None
    while not ended.is_set():
        audio = speaker.read()
        preroll_raw.append(audio)
        if not speaker.muted():
            barge = None
        else:
            # A fresh recognizer each time b starts talking, so a "hey" from one answer and a "bee" from
            # the next can't add up to a cut-off.
            barge = barge or KaldiRecognizer(model, RATE, json.dumps(GRAMMAR))
            if feed_wake(barge, audio) and state["ws"] is not None:
                log.info("cut off")
                speaker.cut()
                with contextlib.suppress(ConnectionClosed):
                    state["ws"].send(json.dumps({"type": "stop"}))
                speaker.chime(WAKE_CHIME)
                # Start over with what was just said, so "Hey B, actually..." carries on in one breath.
                speech = KaldiRecognizer(model, RATE)
                utterance = list(preroll_raw)
                for chunk in utterance:
                    speech.AcceptWaveform(chunk)
                barge = None
                continue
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
                with lock:
                    state["open"] += 1
                outbox.put(utterance)  # Vosk heard the end of something said; b answers it
                state["last"] = time.monotonic()
            utterance = []
        quiet = time.monotonic() - max(state["last"], speaker.last_output)
        if state["ws"] is None:
            status.set("connecting")
        elif speaker.agent_busy:
            status.set("speaking")
        elif state["open"]:
            status.set("thinking")
        else:
            status.set("listening", closes_in=IDLE_SECONDS - quiet)
        if not speaker.agent_busy and not utterance and quiet > (ANSWER_SECONDS if state["open"] else IDLE_SECONDS):
            break
    if state["ws"] is not None:
        state["ws"].close()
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
            if feed_wake(wake, audio):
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
