import { createHash } from "node:crypto";

import { SessionStrandedError, defineChannel, POST } from "eve/channels";
import { SessionNotActiveError, type Session } from "eve/sessions";

import { UNSENT_PROMISE_MARKER, callEnded, sessionHistory, wakeSession } from "../lib/voice/call-ends.js";
import { bearerMatches, delegateAuth } from "../lib/owner.js";
import { callEvents } from "../lib/voice/voice-handoff.js";

// The sweep that keeps promises nobody is on the line to hear: a call that has gone quiet, and a
// text turn that said it would send something and didn't. The calls themselves run on the voice
// socket (channels/voice-stream.ts).

// The wake-up a call gets once it has gone quiet: nobody hears this turn, so promises made on the
// call are kept through other apps. Only a phone line closing tells b a call is over
// (lib/voice/voice-call.ts ended), and that turn can be lost, so silence stands in for the rest.
const CALL_ENDED = callEnded();

// Starts with the marker memory.ts checks, so this turn is never flagged again.
const UNSENT_PROMISE = [
  `${UNSENT_PROMISE_MARKER} (like "texting you now"), but you never called send_message or post_file, so nothing was sent.]`,
  "Send it now with send_message on the channel you promised, then reply with exactly: nothing open. Any other reply to this turn is posted in the chat.",
  'Only an imminent send counts ("texting you now", "sending that over"). A promise about a later event ("PR when the worker\'s back", "I\'ll tell you when the print finishes") isn\'t one: that gets kept when the event happens.',
  "If it was already handled or you didn't actually promise one, reply with exactly: nothing open. That reply is dropped, so nobody sees it.",
].join("\n");

export default defineChannel({
  routes: [
    // Called every couple of minutes by the call-ends schedule.
    POST("/eve/v1/voice/ended", async (request, { attachSession, from }) => {
      if (!bearerMatches(request, process.env.B_VOICE_TOKEN)) return new Response("unauthorized", { status: 401 });
      const { endedCalls, markHandled } = await import("../lib/voice/call-ends.js");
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
      const { claimUnsentPromises } = await import("../lib/voice/call-ends.js");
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
  ],
  // For the sessions deliverWake starts in place of ones that are gone: they belong to this channel.
  events: callEvents,
});
