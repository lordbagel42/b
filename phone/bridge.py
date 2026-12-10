#!/usr/bin/env python3
"""AudioSocket <-> ElevenLabs Conversational AI bridge for b.

Asterisk connects per call to 127.0.0.1:$AUDIOSOCKET_PORT. Audio is slin 8 kHz
both ways and the agent uses pcm_8000, so frames pass through as base64.
"""
import asyncio
import base64
import json
import logging
import os
import struct
import urllib.request

import websockets

KIND_HANGUP, KIND_ID, KIND_SLIN, KIND_ERROR = 0x00, 0x01, 0x10, 0xFF
FRAME = 320  # 20 ms of 8 kHz 16-bit mono
API = "https://api.elevenlabs.io/v1/convai/conversation/get-signed-url?agent_id="

log = logging.getLogger("b-bridge")


def signed_url() -> str:
    req = urllib.request.Request(
        API + os.environ["ELEVENLABS_AGENT_ID"],
        headers={"xi-api-key": os.environ["ELEVENLABS_API_KEY"]},
    )
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.load(r)["signed_url"]


async def read_frame(reader):
    kind, length = struct.unpack(">BH", await reader.readexactly(3))
    return kind, await reader.readexactly(length) if length else b""


async def handle(reader, writer):
    call_id = "?"
    playback = bytearray()
    try:
        kind, payload = await read_frame(reader)
        if kind == KIND_ID:
            call_id = payload.hex()
        log.info("call %s connected", call_id)
        url = await asyncio.to_thread(signed_url)
        async with websockets.connect(url, max_size=None) as ws:
            await ws.send(json.dumps({"type": "conversation_initiation_client_data"}))

            async def from_asterisk():
                while True:
                    try:
                        kind, payload = await read_frame(reader)
                    except asyncio.IncompleteReadError:
                        log.info("call %s: asterisk closed socket", call_id)
                        return
                    if kind == KIND_SLIN:
                        await ws.send(json.dumps(
                            {"user_audio_chunk": base64.b64encode(payload).decode()}))
                    elif kind in (KIND_HANGUP, KIND_ERROR):
                        log.info("call %s: asterisk hangup (kind %#x)", call_id, kind)
                        return

            async def from_agent():
                async for raw in ws:
                    msg = json.loads(raw)
                    t = msg.get("type")
                    if t == "audio":
                        playback.extend(base64.b64decode(msg["audio_event"]["audio_base_64"]))
                    elif t == "interruption":
                        playback.clear()
                    elif t == "ping":
                        ev = msg["ping_event"]
                        if ev.get("ping_ms"):
                            await asyncio.sleep(ev["ping_ms"] / 1000)
                        await ws.send(json.dumps({"type": "pong", "event_id": ev["event_id"]}))
                    elif t in ("user_transcript", "agent_response"):
                        log.info("call %s %s", call_id, t)
                log.info("call %s: agent ended conversation", call_id)

            async def to_asterisk():
                # Pace output at real time; send silence when idle so the
                # channel keeps a steady stream.
                loop = asyncio.get_running_loop()
                nxt = loop.time()
                while True:
                    chunk = bytes(playback[:FRAME])
                    del playback[:FRAME]
                    chunk = chunk.ljust(FRAME, b"\0")
                    writer.write(struct.pack(">BH", KIND_SLIN, FRAME) + chunk)
                    await writer.drain()
                    nxt += 0.02
                    await asyncio.sleep(max(0, nxt - loop.time()))

            tasks = [asyncio.create_task(c()) for c in (from_asterisk, from_agent, to_asterisk)]
            done, pending = await asyncio.wait(tasks[:2], return_when=asyncio.FIRST_COMPLETED)
            if tasks[1] in done and not tasks[0].done():
                # Agent hung up: let remaining speech play out (max 10 s).
                for _ in range(500):
                    if not playback:
                        break
                    await asyncio.sleep(0.02)
            for t in tasks:
                t.cancel()
            for t in done:
                if t.exception():
                    log.warning("call %s: %r", call_id, t.exception())
    except (asyncio.IncompleteReadError, ConnectionError):
        log.info("call %s: socket closed", call_id)
    except Exception:
        log.exception("call %s failed", call_id)
    finally:
        try:
            writer.write(struct.pack(">BH", KIND_HANGUP, 0))
            await writer.drain()
        except Exception:
            pass
        writer.close()
        log.info("call %s done", call_id)


async def main():
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    port = int(os.environ.get("AUDIOSOCKET_PORT", "9097"))
    server = await asyncio.start_server(handle, "127.0.0.1", port)
    log.info("listening on 127.0.0.1:%d", port)
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
