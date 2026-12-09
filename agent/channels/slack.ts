import { connectSlackCredentials } from "@vercel/connect/eve";
import {
  defineSlackRenderer,
  slackChannel,
  type SlackChannelState,
  type SlackInboundMessageContext,
  type SlackMessage,
} from "eve/channels/slack";

import { ownerSlackId as ownerId, repliesAllowed, slackAuth } from "../lib/owner";

// Sent when someone outside the allowlist pings b: no session, no model tokens.
const GATED_REPLY = "hey! b only replies to his owner these days — nothing personal, he's just expensive to poke :wave:";

const RESET = /^\s*\/?reset\s*$/i;
// Owner-only bail-out: "leave", "leave thread", "leave this thread", "stop listening", with or
// without a leading slash and trailing punctuation. Whole-message only.
const LEAVE = /^\s*\/?(?:leave(?:\s+(?:this|the)\s+thread)?|stop listening(?:\s+to\s+this\s+thread)?)\s*[.!?]?\s*$/i;

// Sender name and pronouns, cached per user for 6 hours. Failures fall back to the bare ID.
const profileCache = new Map<string, { tag: string; fetchedAt: number }>();
const PROFILE_TTL_MS = 6 * 60 * 60 * 1000;

async function senderTag(ctx: SlackInboundMessageContext, userId: string): Promise<string> {
  const role = userId === ownerId ? "owner" : "guest";
  const cached = profileCache.get(userId);
  if (cached && Date.now() - cached.fetchedAt < PROFILE_TTL_MS) return cached.tag;
  try {
    const data = (await ctx.slack.request("users.info", { user: userId })) as {
      ok?: boolean;
      user?: { name?: string; profile?: { display_name?: string; real_name?: string; pronouns?: string } };
    };
    const profile = data.user?.profile ?? {};
    const name = profile.display_name || profile.real_name || data.user?.name || userId;
    const tag = `[sender: ${userId} · ${name} · ${role}${profile.pronouns ? ` · pronouns: ${profile.pronouns}` : ""}]`;
    profileCache.set(userId, { tag, fetchedAt: Date.now() });
    return tag;
  } catch {
    return `[sender: ${userId} · ${role}]`;
  }
}

// One policy for mentions, DMs, and replies in threads b already serves: commands first, then the
// reply gate, then a turn as the sender with their name and role attached.
async function accept(ctx: SlackInboundMessageContext, message: SlackMessage, addressed: boolean) {
  const userId = message.author?.userId;
  if (!userId || message.author?.isBot) return null;
  if (!addressed && !(await ctx.isSubscribed())) return null;
  if (!ctx.edit && userId === ownerId && RESET.test(message.text)) {
    await ctx.end({ reason: "owner reset" }).catch(() => undefined);
    await ctx.thread.post("ok, clean slate. i don't remember anything from before this.");
    return null;
  }
  if (!ctx.edit && userId === ownerId && LEAVE.test(message.text)) {
    await ctx.end({ reason: "owner left the thread" }).catch(() => undefined);
    await ctx.thread.post("left. i won't see anything else in this thread — @ me fresh if you need me back.");
    return null;
  }
  if (!repliesAllowed(userId)) {
    if (addressed && !ctx.edit) await ctx.thread.post(GATED_REPLY);
    return null;
  }
  return { auth: slackAuth(userId), guidance: await senderTag(ctx, userId) };
}

// Replies stream into Slack with its native streaming API (chat.startStream / appendStream /
// stopStream). A stream opens only once the text has a full sentence, because Slack builds the
// push notification from the first text it sees. Text that never reaches that point, and
// narration eve shows in the thread status, fall through to eve's default rendering.
type Stream = { partId: string; text: string; ts: string | null; sent: number; lastAt: number };
type StreamState = SlackChannelState & { bStream?: Stream | null; bStreamOff?: boolean };

const APPEND_INTERVAL_MS = 1000;

function readyToStream(text: string) {
  return text.length >= 200 || /[.!?…:]\s|\n/.test(text);
}

async function slackCall(request: (op: string, body: unknown) => Promise<unknown>, op: string, body: unknown) {
  const response = (await request(op, body)) as { ok?: boolean; error?: string };
  if (response.ok === false) throw new Error(`${op} failed: ${response.error ?? "unknown error"}`);
  return response as { ok: true; ts?: string };
}

export const nativeStreaming = defineSlackRenderer({
  events: {
    async "content.delta"(event, ctx, next) {
      const { slack, state: raw } = ctx.channel;
      const state = raw as StreamState;
      const { partId, kind, delta } = event.data;
      let stream = state.bStream?.partId === partId ? state.bStream : null;
      if (kind === "text") stream = { partId, text: "", ts: null, sent: 0, lastAt: 0 };
      if (!stream) return next();
      stream.text += delta;
      if (!state.bStreamOff && slack.channelId && slack.threadTs) {
        try {
          if (!stream.ts && readyToStream(stream.text)) {
            const started = await slackCall((op, body) => slack.request(op, body), "chat.startStream", {
              channel: slack.channelId,
              thread_ts: slack.threadTs,
              ...(state.triggeringUserId && { recipient_user_id: state.triggeringUserId }),
              ...(state.teamId && { recipient_team_id: state.teamId }),
              markdown_text: stream.text,
            });
            stream.ts = started.ts ?? null;
            stream.sent = stream.text.length;
            stream.lastAt = Date.now();
          } else if (stream.ts && Date.now() - stream.lastAt >= APPEND_INTERVAL_MS && stream.text.length > stream.sent) {
            await slackCall((op, body) => slack.request(op, body), "chat.appendStream", {
              channel: slack.channelId,
              ts: stream.ts,
              markdown_text: stream.text.slice(stream.sent),
            });
            stream.sent = stream.text.length;
            stream.lastAt = Date.now();
          }
        } catch {
          // This workspace or conversation can't stream; replies post whole for the rest of the session.
          if (!stream.ts) state.bStreamOff = true;
        }
      }
      state.bStream = stream;
      await next();
    },
    async "content.completed"(event, ctx, next) {
      const state = ctx.channel.state as StreamState;
      const stream = state.bStream;
      if (event.data.kind !== "text" || !stream || stream.partId !== event.data.partId || !stream.ts) {
        if (event.data.kind === "text") state.bStream = null;
        return next();
      }
      state.bStream = null;
      const { slack } = ctx.channel;
      const text = typeof event.data.value === "string" ? event.data.value : stream.text;
      const streamed = stream.text.slice(0, stream.sent);
      try {
        await slackCall((op, body) => slack.request(op, body), "chat.stopStream", {
          channel: slack.channelId,
          ts: stream.ts,
          ...(text.startsWith(streamed) && text.length > streamed.length && { markdown_text: text.slice(streamed.length) }),
        });
        if (!text.startsWith(streamed)) {
          await slackCall((op, body) => slack.request(op, body), "chat.update", { channel: slack.channelId, ts: stream.ts, text, markdown_text: text });
        }
      } catch {
        await slackCall((op, body) => slack.request(op, body), "chat.update", { channel: slack.channelId, ts: stream.ts, text }).catch(() => undefined);
      }
      // The reply is already in the thread; narration still updates eve's thread status.
      if (event.data.phase !== "reply") await next();
    },
    async "turn.settled"(event, ctx, next) {
      // A turn that ends mid-stream (cancelled or failed) closes its message instead of leaving it open.
      const state = ctx.channel.state as StreamState;
      const stream = state.bStream;
      state.bStream = null;
      if (stream?.ts) {
        await slackCall((op, body) => ctx.channel.slack.request(op, body), "chat.stopStream", { channel: ctx.channel.slack.channelId, ts: stream.ts }).catch(
          () => undefined,
        );
      }
      await next();
    },
  },
});

export default slackChannel({
  // Served at /eve/v1/slack, where Vercel Connect forwards Slack events.
  credentials: connectSlackCredentials("slack/b"),
  renderers: [nativeStreaming],
  onAppMention: (ctx, message) => accept(ctx, message, true),
  onDirectMessage: (ctx, message) => accept(ctx, message, true),
  // Replies in a thread b already serves, without a mention.
  onMessage: (ctx, message) => accept(ctx, message, false),
  // Only allowed people answer approvals and questions, under the same identity as their messages.
  onAnswers: (_ctx, submission) =>
    repliesAllowed(submission.user.id) ? { auth: slackAuth(submission.user.id) } : null,
  async onInteraction(action, ctx) {
    if (action.actionId === "sat_pair" || action.actionId === "sat_decline") {
      return pairingClick(action.actionId, action.value, action.user.id, action.messageTs, ctx.slack);
    }
    // Buttons on cards b drew with show_card reach b as a message.
    if (!repliesAllowed(action.user.id)) return;
    const value = action.value ? ` with value "${action.value}"` : "";
    await ctx.send(`[clicked the "${action.actionId}" button${value} on your card]`, { auth: slackAuth(action.user.id) });
  },
});

// The owner approves or declines a Satellite's pairing request from the card b DMs them.
async function pairingClick(
  actionId: string,
  satelliteId: string | undefined,
  userId: string,
  messageTs: string | undefined,
  slack: { channelId?: string | null; request: (op: string, body: unknown) => Promise<unknown> },
) {
  if (userId !== ownerId || !satelliteId) return;
  const { approvePairing, getSatellite, setStatus } = await import("../lib/satellites.js");
  const edit = async (text: string) => {
    if (!messageTs || !slack.channelId) return;
    await slack.request("chat.update", { channel: slack.channelId, ts: messageTs, text, blocks: "[]" }).catch(() => undefined);
  };
  const sat = await getSatellite(satelliteId);
  if (!sat || sat.status !== "pending") return edit("That pairing request already closed.");
  if (actionId === "sat_decline") {
    await setStatus(sat.id, "declined");
    return edit(`Declined Satellite *${sat.name}*.`);
  }
  await edit(`Pairing Satellite *${sat.name}*…`);
  try {
    const paired = await approvePairing(sat);
    await edit(`Paired Satellite *${sat.name}* at \`${paired.hostname}\`. It'll come online in a few seconds.`);
  } catch (error) {
    await edit(`Couldn't pair *${sat.name}*: ${String((error as Error).message).slice(0, 500)}`);
  }
}
