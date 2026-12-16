import { WS, defineChannel, type WebSocketMessage, type WebSocketPeer } from "eve/channels";

import { close, createCall, ended, greet, reset } from "../lib/voice/voice-call.js";
import { flush, hear } from "../lib/voice/voice-endpoint.js";
import { callEvents } from "../lib/voice/voice-handoff.js";
import { interrupt } from "../lib/voice/voice-playback.js";
import { clientEvent, connection } from "../lib/voice/voice-protocol.js";

// The bridge on the PBX opens this socket and does nothing but pump audio: raw 8 kHz PCM in from
// AudioSocket, PCM out to AudioSocket. Everything else happens here — deciding when someone stopped
// talking, transcribing it, running the turn as b with its memory and tools, and speaking the
// answer — so there is one agent loop, and it is b.
//
// The Hey B speaker on the Inspiron (speaker/ in this repo) uses this socket too, with
// `?rate=16000&device=speaker`. It finds the end of each utterance itself with an offline recognizer,
// which copes with a noisy room far better than an energy threshold, and says so with
// `{"type":"end"}`, or `{"type":"stop"}` when "Hey B" cut b off mid-answer. In return it gets JSON events, so it knows when b is working and when a turn is over:
// `{"type":"heard"|"said","text"}` and `{"type":"turn","state":"start"|"end"}`.
//
// A Slack huddle (huddle/bridge.mjs on a Satellite) comes in as `?rate=16000&device=huddle&channel=C…`.
// It is a phone line with a room full of people on it, so: b answers only when someone says its name,
// and the bridge reports who is talking (`{"type":"speaker","id"}`, from Chime's volume indicators), so
// only the owner's voice runs as the owner. Anyone else, or nobody identified, is a guest.
//
// This file is the route and its wiring. One connection's state is a Call (lib/voice/voice-call.ts, which
// also greets and ends it), and the rest is functions over it:
// - lib/voice/voice-protocol.ts: who may connect, and the events each side sends.
// - lib/voice/voice-endpoint.ts: listening, from audio frames to a queued utterance.
// - lib/voice/voice-turn.ts: one utterance as a b turn, spoken as it is written.
// - lib/voice/voice-playback.ts: speaking, and being cut off.
// - lib/voice/voice-speculation.ts: replies prepared before they are known to be needed.
// - lib/voice/voice-words.ts: what counts as speech, an acknowledgement, a sentence, a hang-up.

export default defineChannel({
  routes: [
    WS("/eve/v1/voice/stream", (request, { from, waitUntil }) => {
      const line = connection(request);
      if ("refused" in line) return { open: (peer: WebSocketPeer) => peer.close(1008, line.refused) };
      const call = createCall(line, from, waitUntil);

      return {
        open(peer: WebSocketPeer) {
          greet(call, peer);
        },

        message(peer: WebSocketPeer, message: WebSocketMessage) {
          if (call.closed) return;
          // eve hands every frame over as bytes; a text frame's raw data is still a string.
          if (typeof message.rawData === "string") {
            const event = clientEvent(call, message.rawData);
            if (event.end) flush(call, peer);
            if (event.discard) reset(call);
            if (event.stop) {
              reset(call);
              interrupt(call);
            }
            if (event.talking) call.speaker = event.talking.id;
            return;
          }
          hear(call, peer, message.uint8Array());
        },

        close() {
          close(call);
          ended(call, "The line closed: they hung up or the call dropped,");
        },

        error(_peer: WebSocketPeer, error: Error) {
          close(call);
          console.error("voice socket error", error);
          ended(call, "The call dropped on a connection error");
        },
      };
    }),
  ],
  events: callEvents,
});
