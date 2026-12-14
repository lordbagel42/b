"""Exercise the real mic loop and socket writer without devices, models or network."""

import importlib.util
import json
import os
import sys
import threading
import unittest
from pathlib import Path
from unittest.mock import MagicMock, Mock, patch


class Recognizer:
    def __init__(self, model, rate, grammar=None):
        self.wake = grammar is not None

    def AcceptWaveform(self, frame):
        if self.wake:
            self.words = "hey bee" if frame == b"wake" else ""
        else:
            self.words = "request" if frame in (b"partial", b"final") else ""
        return frame in (b"final", b"empty")

    def PartialResult(self):
        return json.dumps({"partial": self.words})

    def Result(self):
        return json.dumps({"text": self.words})


class StreamingTest(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location("b_speaker", Path(__file__).with_name("b_speaker.py"))
        assert spec and spec.loader
        app = importlib.util.module_from_spec(spec)
        modules = {name: Mock() for name in ("pyaudio", "vosk", "websockets.exceptions", "websockets.sync.client")}
        with patch.dict(sys.modules, modules), patch.dict(os.environ, B_VOICE_TOKEN="fixture"):
            spec.loader.exec_module(app)
        self.app = app
        self.mic = Mock(agent_busy=False, last_output=0)
        self.mic.muted.return_value = False
        self.enterContext(patch.multiple(
            app, KaldiRecognizer=Recognizer, Status=Mock(), logging=Mock(), time=Mock(),
            Speaker=Mock(return_value=self.mic), connect=MagicMock(),
        ))
        app.time.monotonic.return_value = 0

        closed = threading.Event()
        self.sent = []
        self.live = threading.Event()

        def send(frame):
            self.sent.append(frame if isinstance(frame, bytes) else json.loads(frame)["type"])
            if frame == b"middle":
                self.live.set()

        def receive(ws):
            closed.wait(5)
            return iter(())

        ws = MagicMock()
        ws.send.side_effect = send
        ws.close.side_effect = closed.set
        ws.__iter__ = receive
        app.connect.return_value.__enter__.return_value = ws

    def play(self, *frames):
        def audio():
            yield b"ambient"
            self.app.connect.assert_not_called()
            yield b"wake"
            for frame in frames:
                self.mic.muted.return_value = frame in (b"echo", b"wake")
                yield frame
                if frame == b"middle":
                    self.assertTrue(self.live.wait(2), "PCM must arrive before Vosk final")
            self.app.time.monotonic.return_value = self.app.ANSWER_SECONDS + self.app.IDLE_SECONDS + 1
            yield b"quiet"
            raise KeyboardInterrupt

        self.mic.read.side_effect = audio()
        with self.assertRaises(KeyboardInterrupt):
            self.app.main()
        self.app.connect.assert_called_once()
        self.app.time.sleep.assert_not_called()

    def test_idle_sends_nothing(self):
        self.play(b"quiet", b"empty", b"quiet")
        self.assertEqual(self.sent, [])

    def test_streams_before_final_and_never_replays_preroll(self):
        self.play(b"onset", b"partial", b"middle", b"final", b"final")
        self.assertEqual(self.sent, [b"onset", b"partial", b"middle", b"final", "end", b"final", "end"])

    def test_empty_final_discards(self):
        self.play(b"partial", b"empty", b"final")
        self.assertEqual(self.sent, [b"partial", b"empty", "discard", b"final", "end"])

    def test_barge_discards_interrupted_input_and_excludes_echo(self):
        self.play(b"partial", b"echo", b"wake", b"new", b"final")
        self.mic.cut.assert_called_once()
        self.assertEqual(self.sent, [b"partial", "discard", "stop", b"new", b"final", "end"])

    def test_interrupted_capture_discards_before_close(self):
        self.play(b"partial")
        self.assertEqual(self.sent, [b"partial", b"quiet", "discard"])
