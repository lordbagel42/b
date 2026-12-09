import { defineChannel, POST } from "eve/channels";
import { nextPrompt } from "eve/events";

import { ownerSmsNumber, smsAuth } from "../lib/owner";
import { fetchTelnyxMedia, sendSms, verifyTelnyx } from "../lib/telnyx";

// SMS and MMS through a Telnyx number, for b's owner only, who can't approve anything over SMS
// because a sender number can be forged (see smsAuth). Telnyx posts inbound texts and delivery
// reports to /eve/v1/telnyx; reads TELNYX_PUBLIC_KEY, TELNYX_API_KEY, and TELNYX_NUMBER (b's
// number), plus B_OWNER_SMS (falling back to B_OWNER_WHATSAPP). Texts from anyone else are dropped
// without a reply: each one costs money, and a reply could loop with an auto-responder.

const MAX_BODY_BYTES = 256 * 1024;

type Inbound = {
  data?: {
    event_type?: string;
    payload?: {
      id: string;
      direction?: string;
      from: { phone_number: string };
      to: { phone_number: string }[];
      text?: string | null;
      media?: { url: string; content_type: string }[];
    };
  };
};

type State = { from: string; to: string; shownPrompt: string | null };

// One text per Telnyx send, retrying nothing: a resend could double a text the owner already got.
async function post(state: State, text: string) {
  if (text.trim()) await sendSms(state.from, text.trim(), state.to);
}

export default defineChannel<State, { state: State }>({
  state: { from: "", to: "", shownPrompt: null },
  context: (state) => ({ state }),
  fetchFile: (url) => fetchTelnyxMedia(url).then((bytes) => ({ bytes })),
  uploadPolicy: { maxBytes: 25 * 1024 * 1024 },
  routes: [
    POST("/eve/v1/telnyx", async (request, { from }) => {
      if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) return new Response("too large", { status: 413 });
      const rawBody = await request.text();
      if (rawBody.length > MAX_BODY_BYTES) return new Response("too large", { status: 413 });
      if (!verifyTelnyx(request, rawBody)) return new Response("bad signature", { status: 403 });
      const { data } = JSON.parse(rawBody) as Inbound;
      // Delivery reports (message.sent, message.finalized) need no action.
      if (data?.event_type !== "message.received" || !data.payload) return new Response(null, { status: 200 });
      const message = data.payload;
      const sender = message.from.phone_number;
      const ours = message.to[0]?.phone_number ?? process.env.TELNYX_NUMBER ?? "";
      if (!ownerSmsNumber || sender !== ownerSmsNumber) return new Response(null, { status: 200 });

      const text = message.text ?? "";
      const media = message.media ?? [];
      await from(`${sender}:${ours}`).send(
        media.length
          ? [
              ...(text ? [{ type: "text" as const, text }] : []),
              ...media.map((m) => ({ type: "file" as const, data: new URL(m.url), mediaType: m.content_type })),
            ]
          : text,
        {
          auth: smsAuth(sender),
          answerText: text,
          state: { from: sender, to: ours },
          idempotencyKey: `telnyx:${message.id}`,
        },
      );
      return new Response(null, { status: 200 });
    }),
  ],
  events: {
    // Text written before a tool call ("on it") and the answer both go out as they finish.
    async "content.completed"({ data }, { channel }) {
      if (data.kind !== "text" || typeof data.value !== "string") return;
      try {
        await post(channel.state, data.value);
      } catch (error) {
        // Throwing would retry the step and resend texts that already went out.
        console.error("sms send failed", { phase: data.phase, error });
      }
    },
    // SMS has no buttons, so each approval or question goes out as numbered options; replying
    // with a number or label answers it.
    async committed(_line, { channel, view }) {
      const prompt = nextPrompt(view);
      if (prompt === undefined || prompt.interactionId === channel.state.shownPrompt) return;
      channel.state.shownPrompt = prompt.interactionId;
      const options = (prompt.request.options ?? []).map((option, index) => `${index + 1}. ${option.label}`);
      await post(channel.state, [prompt.request.prompt, ...options].join("\n"));
    },
    async "turn.settled"({ data }, { channel }) {
      if (data.outcome !== "failed") return;
      await post(channel.state, `I hit an error handling that (error id ${data.error?.id ?? "unknown"}). Try again?`);
    },
    async "session.ended"({ data }, { channel }) {
      if (data.outcome !== "failed") return;
      await post(channel.state, `This chat broke and can't recover (error id ${data.error?.id ?? "unknown"}). Text again to start fresh.`);
    },
  },
});
