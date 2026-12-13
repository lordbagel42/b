import { createHash } from "node:crypto";

import { SessionStrandedError, defineChannel, POST, type RouteHandlerArgs } from "eve/channels";
import { SessionNotActiveError, type Session } from "eve/sessions";

import { UNSENT_PROMISE_MARKER, callEnded, sessionHistory, wakeSession } from "../lib/call-ends";
import { bearerMatches, delegateAuth } from "../lib/owner";

// An OpenAI-compatible Chat Completions endpoint for the ElevenLabs phone agent's Custom LLM, so a
// phone call talks to the real b, with its memory and tools. Set the agent's Custom LLM server URL
// to https://<host>/eve/v1/voice (ElevenLabs appends /chat/completions) and its API key to
// B_VOICE_TOKEN. The token holder acts for the owner, like the MCP channel's.
//
// ElevenLabs posts the whole transcript every turn; b keeps its own, so only the newest user
// message is sent. One call is one b conversation, keyed by the conversation ID when ElevenLabs
// sends one (custom LLM extra body, or `{{system__conversation_id}}` in the system prompt), else
// by a hash of the call's opening messages, which stay the same for the whole call.

type ChatMessage = { role: string; content?: string | { type: string; text?: string }[] | null };
type ChatRequest = {
  messages?: ChatMessage[];
  model?: string;
  user_id?: string;
  elevenlabs_extra_body?: { conversation_id?: string; [key: string]: unknown };
};

// Said once per answer, before b's first tool call when it hasn't said anything yet, so a slow
// answer doesn't start with dead air. Saying it before every tool call repeated it a dozen times.
const FILLER = { call: "One sec, checking... ", speaker: "One sec. " };

// ElevenLabs retries a Custom LLM that streams no text for its cascade timeout (set to the maximum,
// 15 s, on both agents), re-sending the question to b as a new turn until it drops the call. So after
// this long without text b says the filler, or this if it already spoke. Lone spaces would keep the
// stream alive but stop ElevenLabs speaking anything until the whole answer is done.
const KEEPALIVE_MS = 12_000;
const STILL = { call: "Still on it... ", speaker: "Still on it. " };

function text(message: ChatMessage | undefined) {
  const content = message?.content;
  if (typeof content === "string") return content;
  return (content ?? []).map((part) => part.text ?? "").join("");
}

function conversationKey(body: ChatRequest, messages: ChatMessage[]) {
  const extra = body.elevenlabs_extra_body?.conversation_id;
  if (typeof extra === "string" && extra) return extra;
  const fromPrompt = text(messages.find((m) => m.role === "system")).match(/\bconv_[A-Za-z0-9]+/)?.[0];
  if (fromPrompt) return fromPrompt;
  const firstUser = messages.findIndex((m) => m.role === "user");
  const opening = messages.slice(0, firstUser + 1).map((m) => `${m.role}:${text(m)}`).join("\n");
  return `derived-${createHash("sha256").update(`${body.user_id ?? ""}\n${opening}`).digest("hex").slice(0, 32)}`;
}

type Device = keyof typeof FILLER;

// The wake-up a call gets once it has gone quiet: nobody hears this turn, so promises made on the
// call are kept through other apps. ElevenLabs never tells b a call ended, so silence stands in.
const CALL_ENDED = callEnded();

// Starts with the marker memory.ts checks, so this turn is never flagged again.
const UNSENT_PROMISE = [
  `${UNSENT_PROMISE_MARKER} (like "texting you now"), but you never called send_message or post_file, so nothing was sent.]`,
  "Send it now with send_message on the channel you promised, then reply with exactly: nothing open. Any other reply to this turn is posted in the chat.",
  "Only an imminent send counts (\"texting you now\", \"sending that over\"). A promise about a later event (\"PR when the worker's back\", \"I'll tell you when the print finishes\") isn't one: that gets kept when the event happens.",
  "If it was already handled or you didn't actually promise one, reply with exactly: nothing open. That reply is dropped, so nobody sees it.",
].join("\n");

const completions =
  (device: Device) =>
  async (request: Request, { from }: RouteHandlerArgs) => {
    if (!bearerMatches(request, process.env.B_VOICE_TOKEN)) return new Response("unauthorized", { status: 401 });
    const body = (await request.json()) as ChatRequest;
    const messages = body.messages ?? [];
    const latest = text(messages.filter((m) => m.role === "user").at(-1)).trim();
    if (!latest) return new Response("no user message", { status: 400 });

    const delivery = await from(conversationKey(body, messages)).send(latest, { auth: delegateAuth("voice", device === "speaker" ? "speaker" : undefined) });

    const id = `chatcmpl-${delivery.deliveryId}`;
    const created = Math.floor(Date.now() / 1000);
    const model = body.model ?? "b";
    const encoder = new TextEncoder();
    const chunk = (delta: { role?: string; content?: string }, finish: string | null = null) =>
      encoder.encode(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const textParts = new Set<string>();
        // Whether anything was said yet; the filler only fills silence before the first tool call.
        let spoke = false;
        let lastContent = Date.now();
        const say = (content: string) => {
          controller.enqueue(chunk({ content }));
          lastContent = Date.now();
        };
        controller.enqueue(chunk({ role: "assistant" }));
        const keepalive = setInterval(() => {
          try {
            if (Date.now() - lastContent < KEEPALIVE_MS) return;
            say(spoke ? STILL[device] : FILLER[device]);
            spoke = true;
          } catch {
            clearInterval(keepalive); // ElevenLabs hung up
          }
        }, 500);
        try {
          for await (const event of delivery.stream({ signal: request.signal })) {
            if (event.type === "content.delta") {
              if (event.data.kind === "text") textParts.add(event.data.partId);
              if (!textParts.has(event.data.partId) || !event.data.delta) continue;
              say(event.data.delta);
              // Models often write a bare newline before a tool call; that isn't speech.
              if (event.data.delta.trim()) spoke = true;
            } else if (event.type === "content.completed" && event.data.kind === "text") {
              // Text that arrived whole, with no deltas, such as a turn's error notice.
              if (textParts.has(event.data.partId) || typeof event.data.value !== "string") continue;
              say(event.data.value);
              if (event.data.value.trim()) spoke = true;
            } else if (event.type === "call.requested") {
              if (!spoke && !event.data.capability.hidden) say(FILLER[device]);
              spoke = true;
            } else if (event.type === "turn.paused") {
              say(" That needs your answer on Slack or iMessage, so I'll wait for you there.");
              break;
            } else if (event.type === "turn.settled") {
              if (event.data.outcome === "failed") say(" Sorry, I hit an error with that.");
              break;
            }
          }
        } catch (error) {
          if (!request.signal.aborted) console.error("voice stream failed", error);
        }
        clearInterval(keepalive);
        try {
          controller.enqueue(chunk({}, "stop"));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        } catch {
          // ElevenLabs hung up or the caller interrupted.
        }
      },
    });
    return new Response(stream, {
      headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
    });
  };

export default defineChannel({
  routes: [
    // Called every couple of minutes by the call-ends schedule.
    POST("/eve/v1/voice/ended", async (request, { attachSession, from }) => {
      if (!bearerMatches(request, process.env.B_VOICE_TOKEN)) return new Response("unauthorized", { status: 401 });
      const { endedCalls, markHandled } = await import("../lib/call-ends.js");
      // Delivers a wake-up turn into a session. attachSession is fixed to one eve session id and
      // never creates or follows a replacement, so once that session's run is gone (ended,
      // expired, or on a deleted deployment) its send() throws SessionNotActiveError (or
      // SessionStrandedError) forever — eve has no resume/reactivate for an exact session id.
      // from(address).send() is the channel operation that creates a session when nobody owns
      // the address; the old session id is a stable address nobody else uses. The fresh session
      // starts with no eve history, so seed it with the ended conversation from b_transcript
      // (for a call, what was promised on it) before the wake-up message. The idempotency key
      // makes a retry of a delivery that secretly landed fail soft instead of doubling the turn.
      type WakeAuth = Parameters<Session["send"]>[1]["auth"];
      const deliverWake = async (sessionId: string, message: string, auth: WakeAuth, idempotencyKey: string) => {
        try {
          await attachSession(sessionId).send(message, { auth, idempotencyKey });
          return;
        } catch (error) {
          const gone = SessionStrandedError.is(error) || (SessionNotActiveError.is(error) && !error.retryable);
          if (!gone) throw error;
          const history = await sessionHistory(sessionId).catch(() => []);
          await from(sessionId).send(message, { auth, idempotencyKey, ...(history.length ? { history } : {}) });
        }
      };
      const woken: string[] = [];
      for (const sessionId of await endedCalls()) {
        // Marked first (the claim), then retried a bounded number of times inside this sweep by
        // wakeSession, so a failed wake-up is never repeated into a loop by a later sweep.
        if (!(await markHandled(sessionId))) continue;
        const sent = await wakeSession(
          sessionId,
          () => deliverWake(sessionId, CALL_ENDED, delegateAuth("voice"), `call-end-wake:${sessionId}`),
          { label: "call-end wake-up failed" },
        );
        if (sent) woken.push(sessionId);
      }
      // Same sweep for text turns that promised a message and sent none (memory.ts flags them).
      // claimUnsentPromises claims each promise once (woken_at), so the same bounded in-sweep
      // retry and gone-session fallback apply here; the message text itself is unchanged.
      const { claimUnsentPromises } = await import("../lib/call-ends.js");
      for (const p of await claimUnsentPromises()) {
        const message = `${UNSENT_PROMISE}\nWhat you said: "${p.said}"`;
        const key = `unsent-promise-wake:${p.session_id}:${createHash("sha256").update(message).digest("hex").slice(0, 16)}`;
        const sent = await wakeSession(p.session_id, () => deliverWake(p.session_id, message, p.auth as never, key), {
          label: "unsent-promise wake-up failed",
        });
        if (sent) woken.push(p.session_id);
      }
      return Response.json({ woken });
    }),

    POST("/eve/v1/voice/chat/completions", completions("call")),
    // The "Hey B" speaker on the Inspiron (speaker/ in this repo), through its own ElevenLabs agent.
    POST("/eve/v1/speaker/chat/completions", completions("speaker")),
  ],
  // Approvals, choices, and sign-ins a call can't show are texted to the owner (lib/call-handoff.ts).
  events: {
    "interaction.opened"(event, ctx) {
      ctx.waitUntil(
        import("../lib/call-handoff.js")
          .then(({ handOff }) => handOff(ctx.session.id, event.data))
          .catch((error) => console.error("call handoff failed", error)),
      );
    },
  },
});
