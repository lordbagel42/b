// The wire protocol of the voice socket (channels/voice-stream.ts), as its clients speak it:
// phone/bridge.py, speaker/b_speaker.py and huddle/bridge.mjs.
//
// Connecting: `?rate=8000|16000`, `?device=speaker|huddle` (neither is the phone line), `?channel=C…`
// for a huddle, and B_VOICE_TOKEN as `Authorization: Bearer …` or `?token=`. Headers: `x-b-call-id`
// (the PBX's ID for an outbound leg) and `x-b-recording-consent`.
// Client to b: binary signed 16-bit little-endian mono PCM, and the text events in clientEvent.
// b to client: binary PCM, one sentence per message; `{"type":"clear"}`; and, to the speaker only,
// `{"type":"heard"|"said","text"}` and `{"type":"turn","state":"start"|"end"}`.

import type { WebSocketPeer } from "eve/channels";

import { bearerMatches } from "../owner.js";
import { SAMPLE_RATE } from "./voice-audio.js";
import type { Call } from "./voice-call.js";

export type Connection = {
  device: "phone" | "speaker" | "huddle";
  /** Huddle only: its Slack channel. */
  channel?: string;
  /** Samples per second of the audio both ways: 8000 for the phone line, 16000 for the speaker. */
  rate: number;
  /** Whether this call's audio may be archived. */
  recorded: boolean;
  /** `x-b-call-id`: the ID an outbound call's opening is filed under (lib/voice/call-ends.ts takeOpening). */
  callId: string | null;
};

/** Who is connecting and how, or why the socket is closed with 1008 instead. */
export function connection(request: Request): Connection | { refused: string } {
  const params = new URL(request.url).searchParams;
  // The bridge already holds this token. A browser can't set headers on an upgrade, so a query
  // parameter is accepted too.
  if (!bearerMatches(request, process.env.B_VOICE_TOKEN, params.get("token"))) return { refused: "unauthorized" };

  const device = params.get("device") === "speaker" ? "speaker" : params.get("device") === "huddle" ? "huddle" : "phone";
  const channel = params.get("channel") ?? undefined;
  if (device === "huddle" && !/^[CGD][A-Z0-9]+$/.test(channel ?? "")) return { refused: "a huddle needs ?channel=C…" };
  return {
    device,
    channel,
    rate: params.get("rate") === "16000" ? 16000 : SAMPLE_RATE,
    // The huddle bridge sends a mixed track. A current speaker ID isn't room consent.
    recorded: device !== "huddle" || request.headers.get("x-b-recording-consent") === "all",
    callId: request.headers.get("x-b-call-id"),
  };
}

/**
 * What a text frame from the client asks for. The speaker marks the end of each utterance, drops one
 * that had no words, and says "stop" when it's cut b off; the huddle bridge reports who is talking.
 * Frames are matched by substring, so one frame can ask for more than one of these.
 */
export function clientEvent(call: Call, text: string) {
  const speaker = call.device === "speaker";
  return {
    end: speaker && text.includes('"end"'),
    discard: speaker && text.includes('"discard"'),
    stop: speaker && text.includes('"stop"'),
    // Chime's external user ID carries the Slack user ID; anything else leaves b not knowing.
    talking: call.device === "huddle" && text.includes('"speaker"') ? { id: text.match(/\b[UW][A-Z0-9]{8,}\b/)?.[0] } : undefined,
  };
}

// Only the speaker understands these; the phone bridge just pumps audio.
export function tell(call: Call, peer: WebSocketPeer, event: Record<string, string>) {
  if (call.device === "speaker" && !call.closed) peer.send(JSON.stringify(event));
}

/** Drops what the client still has queued to play. */
export function clear(peer: WebSocketPeer) {
  peer.send(JSON.stringify({ type: "clear" }));
}
