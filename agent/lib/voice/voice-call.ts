// One connection to the voice socket (channels/voice-stream.ts): everything b keeps about it between
// frames, and how it starts and ends. The other lib/voice-*.ts files are functions over this object;
// none of it is shared between connections.

import { randomUUID } from "node:crypto";

import type { RouteHandlerArgs, WebSocketPeer } from "eve/channels";
import type { Session } from "eve/sessions";

import { callEnded } from "./call-ends.js";
import { delegateAuth, ownerSlackId } from "../owner.js";
import { createVoiceArchive } from "./voice-archive.js";
import { interrupt, say } from "./voice-playback.js";
import type { Connection } from "./voice-protocol.js";
import type { Prediction } from "./voice-speculation.js";

export type Call = {
  device: "phone" | "speaker" | "huddle";
  /** Huddle only: its Slack channel, and the Slack user the bridge last heard talking. */
  channel?: string;
  speaker?: string;
  /** Samples per second of the audio both ways: 8000 for the phone line, 16000 for the speaker. */
  rate: number;
  bytesPerMs: number;
  /** One socket is one b conversation, so the whole call shares context. */
  key: string;
  /** This connection's handles on eve: its sessions, and work that outlives the socket. */
  from: RouteHandlerArgs["from"];
  waitUntil: RouteHandlerArgs["waitUntil"];
  /** Absent for a huddle nobody consented to record. */
  archive?: ReturnType<typeof createVoiceArchive>;

  // The utterance being heard (lib/voice/voice-endpoint.ts). reset() clears it.
  buffer: Uint8Array[];
  bytes: number;
  silenceMs: number;
  speaking: boolean;
  voicedMs: number;
  // Follow the background on a noisy line, but keep quiet consonants and corrections
  // on a clean one. Require a normal speech peak before opening a phone turn.
  levels: number[];
  // Reserve an extra attempt for longer phone remarks with two pauses. Never use a
  // transcript for a command if the caller adds more words.
  draft?: Prediction & { result: Promise<string | null | undefined>; pending: boolean };
  attempts: number;
  /** What the newest draft heard, which sets how long a pause ends the utterance. */
  partial: string;
  // A growing prefix can prepare speech, never supply the transcript for a turn.
  preview?: Prediction;
  nextPreviewMs: number;
  /** The short transcription that decides whether talking over b cuts it off. */
  probe?: AbortController;
  // Only one full-clip request at a time, independent of the slower answer queue.
  transcription: Promise<string | undefined>;

  // What b is saying (lib/voice/voice-playback.ts).
  /** One per clip being made or waiting its turn to be sent. */
  playback: Set<AbortController>;
  /** Phone only: when what b has sent so far finishes playing, and how long the caller has talked over it. */
  playingUntil: number;
  bargeMs: number;
  /** The last sentence b spoke, so a "yeah" can tell an answer to its question from someone just listening. */
  lastSaid: string;

  // Turns (lib/voice/voice-turn.ts).
  /** Utterances are answered in order, one at a time. */
  queue: Promise<void>;
  /** Numbers utterances as they're queued; those up to `hushed` were interrupted. */
  turns: number;
  hushed: number;
  /** The turn b is answering now. */
  answering: number;
  /** Speculative work for turns already queued (lib/voice/voice-speculation.ts), cancelled when b is cut off. */
  predictions: Set<AbortController>;
  recent: { role: "user" | "assistant"; content: string }[];
  /** Whether small talk can take the short path (lib/voice/phone-chat.ts): an inbound phone call, until a turn pauses for approval. */
  chatting: boolean;
  /** Phone only: the call has a shared page, whose taps are polled for (lib/voice/voice-turn.ts watchPage). */
  watchingPage: boolean;

  closed: boolean;
  /** When the line connected, and the b conversation once the first turn starts one. */
  startedAt: number;
  sessionId?: string;
  ended?: boolean;
  /** `x-b-call-id`, which claims the opening of an outbound call. */
  callId: string | null;
  /** An outbound call b placed: what it said on pickup, and the conversation that placed it. */
  opening?: string;
  openedFrom?: string;
  /** The session started during the greeting, if this connection created it. */
  warmup?: Promise<Session | undefined>;
};

export function createCall(line: Connection, from: Call["from"], waitUntil: Call["waitUntil"]): Call {
  return {
    device: line.device,
    channel: line.channel,
    rate: line.rate,
    bytesPerMs: (line.rate * 2) / 1000,
    key: `voice-ws-${randomUUID()}`,
    from,
    waitUntil,
    archive: line.recorded ? createVoiceArchive(line.device, line.rate) : undefined,
    buffer: [],
    bytes: 0,
    silenceMs: 0,
    speaking: false,
    voicedMs: 0,
    levels: [],
    attempts: 0,
    partial: "",
    nextPreviewMs: 1500,
    transcription: Promise.resolve(undefined),
    playback: new Set(),
    playingUntil: 0,
    bargeMs: 0,
    lastSaid: "",
    queue: Promise.resolve(),
    turns: 0,
    hushed: 0,
    answering: 0,
    predictions: new Set(),
    recent: [],
    chatting: false,
    watchingPage: false,
    closed: false,
    startedAt: Date.now(),
    callId: line.callId,
  };
}

/** Forgets the utterance being heard, and the transcripts and speech started for it. */
export function reset(call: Call) {
  call.preview?.cancel.abort();
  call.preview = undefined;
  call.nextPreviewMs = 1500;
  call.draft?.cancel.abort();
  call.draft = undefined;
  call.attempts = 0;
  call.partial = "";
  call.probe?.abort();
  call.probe = undefined;
  call.buffer = [];
  call.bytes = call.silenceMs = call.bargeMs = call.voicedMs = 0;
  call.speaking = false;
}

// Greet, so the caller knows the line is live before they speak. The speaker chimes instead.
// A call b placed with something to say opens with it (start_call's message).
export function greet(call: Call, peer: WebSocketPeer) {
  if (call.device !== "phone") return;
  call.queue = call.queue
    .then(async () => {
      const { takeOpening } = await import("./call-ends.js");
      const opening = await takeOpening(call.callId).catch(() => null);
      call.opening = opening?.text;
      call.openedFrom = opening?.session_id ?? undefined;
      // Start Eve during the greeting. Outbound calls need history on their first send.
      if (!call.closed && !call.openedFrom) {
        call.chatting = !!ownerSlackId;
        call.warmup = call
          .from(call.key)
          .create({ auth: delegateAuth("voice", "phone") })
          .then(({ created, session }) => (created ? session : undefined))
          .catch(() => undefined);
      }
      await say(call, peer, call.opening ?? "Hey.");
    })
    .catch((error) => console.warn("voice greeting failed", error));
}

export function close(call: Call) {
  call.closed = true;
  interrupt(call);
  reset(call);
  call.archive?.close();
  if (call.warmup && !call.sessionId) {
    // An in-flight first send may still claim this session after the socket closes.
    call.waitUntil(
      Promise.all([call.warmup, call.queue]).then(([session]) => {
        if (session && !call.sessionId) return session.end({ reason: "Call closed before first message" });
      }),
    );
    call.warmup = undefined;
  }
}

// The phone line closing is the end of the call: b hears it at once instead of from the sweep.
export function ended(call: Call, how: string) {
  if (call.device !== "phone" || call.ended || !call.sessionId) return;
  call.ended = true;
  const minutes = Math.max(1, Math.round((Date.now() - call.startedAt) / 60_000));
  const auth = delegateAuth("voice");
  const sessionId = call.sessionId;
  if (call.watchingPage) {
    void import("../pages/pages.js")
      .then(({ endCallPage }) => endCallPage(sessionId))
      .catch((error) => console.error("call page close failed", error));
  }
  call
    .from(call.key)
    .send(callEnded(`${how} at ${new Date().toISOString().slice(11, 16)} UTC, after about ${minutes} min`), {
      auth,
      turnPolicy: "queue",
    })
    .then(() => import("./call-ends.js").then(({ markHandled }) => markHandled(sessionId)))
    .catch((error) => console.error("call-end turn failed", error));
}
