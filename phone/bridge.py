#!/usr/bin/env python3
"""AudioSocket <-> b's voice socket, for the PBX's b-voice calls.

Asterisk connects per call to 127.0.0.1:$AUDIOSOCKET_PORT. Audio is slin 8 kHz
both ways, and b's socket (agent/channels/voice-stream.ts) takes and returns the
same raw PCM, so frames pass through untouched. b does everything else: it hears
when the caller stops, transcribes, runs the turn, and speaks the answer.
"""

import asyncio
import contextlib
import logging
import os
import struct

import websockets

KIND_HANGUP, KIND_ID, KIND_SLIN, KIND_ERROR = 0x00, 0x01, 0x10, 0xFF
FRAME = 320  # 20 ms of 8 kHz 16-bit mono
URL = os.environ.get("B_VOICE_URL", "wss://b.raygen.dev") + "/eve/v1/voice/stream?rate=8000"

log = logging.getLogger("b-bridge")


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
        headers = {"authorization": f"Bearer {os.environ['B_VOICE_TOKEN']}"}
        # AudioSocket carries the per-leg B_CALL_ID UUID, not the calls API's call_id.
        if kind == KIND_ID and len(payload) == 16 and any(payload):
            headers["x-b-call-id"] = call_id
        async with websockets.connect(URL, additional_headers=headers, max_size=None) as ws:

            async def from_asterisk():
                while True:
                    try:
                        kind, payload = await read_frame(reader)
                    except asyncio.IncompleteReadError:
                        log.info("call %s: asterisk closed socket", call_id)
                        return
                    if kind == KIND_SLIN:
                        await ws.send(payload)
                    elif kind in (KIND_HANGUP, KIND_ERROR):
                        log.info("call %s: asterisk hangup (kind %#x)", call_id, kind)
                        return

            async def from_agent():
                async for message in ws:
                    if isinstance(message, bytes):
                        playback.extend(message)  # b's speech, a sentence at a time
                    elif '"clear"' in message:
                        playback.clear()  # the caller talked over b
                log.info("call %s: b closed the socket", call_id)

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
            done, _pending = await asyncio.wait(tasks[:2], return_when=asyncio.FIRST_COMPLETED)
            if tasks[1] in done and not tasks[0].done():
                # Agent hung up: let remaining speech play out (max 10 s).
                for _ in range(500):
                    if not playback:
                        break
                    await asyncio.sleep(0.02)
            for t in tasks:
                t.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            for t in done:
                if t.exception():
                    log.warning("call %s: %r", call_id, t.exception())
    except (asyncio.IncompleteReadError, ConnectionError):
        log.info("call %s: socket closed", call_id)
    except Exception:
        log.exception("call %s failed", call_id)
    finally:
        with contextlib.suppress(OSError):  # Asterisk already hung up
            writer.write(struct.pack(">BH", KIND_HANGUP, 0))
            await writer.drain()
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
