import { randomUUID } from "node:crypto";

import { WS, defineChannel, type WebSocketMessage, type WebSocketPeer } from "eve/channels";

import { FRAME_BYTES, level, speak, transcribePcm } from "../lib/voice-audio.js";
import { bearerMatches, delegateAuth } from "../lib/owner";

// The phone line, after ElevenLabs.
//
// The bridge on the PBX opens this socket and does nothing but pump audio: raw 8 kHz PCM in from
// AudioSocket, PCM out to AudioSocket. Everything that used to be ElevenLabs' job happens here —
// deciding when someone stopped talking, transcribing it, running the turn as b with its memory and
// tools, and speaking the answer — so there is one agent loop, and it is b.
//
// Turn detection is deliberately crude: an energy threshold plus a run of silent frames. That is the
// part ElevenLabs did best, so expect to tune these constants against a real call.

/** Louder than this counts as speech. 8 kHz phone audio sits well above it. */
const SPEECH_LEVEL = 0.012;

/** Silence this long ends the utterance. */
const END_SILENCE_MS = 700;

/** Shorter than this is a cough or a click, not something to transcribe. */
const MIN_UTTERANCE_MS = 350;

/** Give up on one utterance rather than holding audio forever. */
const MAX_UTTERANCE_MS = 20_000;

const FRAME_MS = 20;
const BYTES_PER_MS = 16; // 8 kHz, 16-bit mono

/** Said before the first tool call, so a slow turn doesn't open with dead air. */
const FILLER = "One moment.";

const NOTHING_HEARD = new Set(["", "silence", "music", "no speech", "you", "thank you"]);

/** A transcript of a cough, a click, or line noise is not worth a turn. */
function isSpeech(transcript: string) {
  const plain = transcript.toLowerCase().replace(/[^a-z ]/g, "").trim();
  return plain.length > 0 && !NOTHING_HEARD.has(plain);
}

type Call = {
  /** One socket is one b conversation, so the whole call shares context. */
  key: string;
  buffer: Uint8Array[];
  bytes: number;
  silenceMs: number;
  speaking: boolean;
  /** Utterances are answered in order, one at a time. */
  queue: Promise<void>;
  closed: boolean;
};

export default defineChannel({
  routes: [
    WS("/eve/v1/voice/stream", (request, { from }) => {
      // The bridge already holds this token. A browser can't set headers on an upgrade, so a query
      // parameter is accepted too.
      const token = process.env.B_VOICE_TOKEN;
      const query = new URL(request.url).searchParams.get("token");
      const allowed = bearerMatches(request, token) || Boolean(token && query === token);
      if (!allowed) {
        return { open: (peer: WebSocketPeer) => peer.close(1008, "unauthorized") };
      }

      const call: Call = {
        key: `voice-ws-${randomUUID()}`,
        buffer: [],
        bytes: 0,
        silenceMs: 0,
        speaking: false,
        queue: Promise.resolve(),
        closed: false,
      };

      const say = async (peer: WebSocketPeer, text: string) => {
        try {
          for await (const { audio, format } of speak(text)) {
            if (call.closed) return;
            if (!format.startsWith("audio/pcm")) {
              console.error("voice TTS returned the wrong format", format);
              return;
            }
            peer.send(audio);
          }
        } catch (error) {
          console.error("voice TTS failed", error);
        }
      };

      const answer = async (peer: WebSocketPeer, utterance: Uint8Array) => {
        let transcript: string;
        try {
          transcript = await transcribePcm(utterance);
        } catch (error) {
          console.error("voice STT failed", error);
          return;
        }
        if (!isSpeech(transcript)) return;

        let spoke = false;
        let reply = "";
        try {
          // The same door the ElevenLabs Custom LLM used: a delegated owner turn keyed to this call.
          const delivery = await from(call.key).send(transcript, { auth: delegateAuth("voice") });
          for await (const event of delivery.stream()) {
            if (call.closed) break;
            if (event.type === "content.delta" && event.data.kind === "text" && event.data.delta) {
              reply += event.data.delta;
              if (event.data.delta.trim()) spoke = true;
            } else if (event.type === "call.requested" && !spoke) {
              // A tool call before any words: say something so the line isn't silent.
              spoke = true;
              await say(peer, FILLER);
            } else if (event.type === "turn.paused") {
              reply += " That needs an answer in text, so I'll follow up there.";
              break;
            } else if (event.type === "turn.settled") {
              if (event.data.outcome === "failed") reply += " Sorry, that one broke.";
              break;
            }
          }
        } catch (error) {
          console.error("voice turn failed", error);
          return;
        }
        // The filler covered the silent part already; say the rest.
        if (reply.trim()) await say(peer, reply);
      };

      const flush = (peer: WebSocketPeer) => {
        if (call.bytes < MIN_UTTERANCE_MS * BYTES_PER_MS) {
          call.buffer = [];
          call.bytes = 0;
          return;
        }
        const utterance = new Uint8Array(call.bytes);
        let offset = 0;
        for (const part of call.buffer) {
          utterance.set(part, offset);
          offset += part.length;
        }
        call.buffer = [];
        call.bytes = 0;
        call.queue = call.queue
          .then(() => answer(peer, utterance))
          .catch((error) => console.error("voice queue failed", error));
      };

      return {
        open(peer: WebSocketPeer) {
          // Greet, so the caller knows the line is live before they speak.
          call.queue = call.queue.then(() => say(peer, "Hey.")).catch(() => undefined);
        },

        message(peer: WebSocketPeer, message: WebSocketMessage) {
          if (call.closed) return;
          // Control messages from the bridge (JSON) are ignored; only audio counts.
          if (typeof message.data === "string") return;

          const frame = message.uint8Array();
          const heard = level(frame) >= SPEECH_LEVEL;

          call.buffer.push(frame);
          call.bytes += frame.length;
          call.silenceMs = heard ? 0 : call.silenceMs + FRAME_MS;
          if (heard) call.speaking = true;

          const tooLong = call.bytes >= MAX_UTTERANCE_MS * BYTES_PER_MS;
          if (tooLong || (call.speaking && call.silenceMs >= END_SILENCE_MS)) {
            call.speaking = false;
            call.silenceMs = 0;
            flush(peer);
            return;
          }
          // Don't hold audio while nobody is talking.
          if (!call.speaking && call.bytes > FRAME_BYTES * 50) {
            call.buffer = [];
            call.bytes = 0;
          }
        },

        close() {
          call.closed = true;
        },

        error(_peer: WebSocketPeer, error: Error) {
          call.closed = true;
          console.error("voice socket error", error);
        },
      };
    }),
  ],
});
