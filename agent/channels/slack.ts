import { activeTurn, turns, type SessionView } from "eve/events";
import { connectSlackCredentials } from "@vercel/connect/eve";
import {
  defineSlackRenderer,
  slackChannel,
  type SlackChannelState,
  type SlackInboundMessageContext,
  type SlackMessage,
} from "eve/channels/slack";
import { SessionNotActiveError } from "eve/sessions";
import { finishReply, markReply, type ReplyClock } from "../lib/performance";

import { ownerSlackId as ownerId, repliesAllowed, slackAuth } from "../lib/owner";
import { handleBugReaction } from "../lib/bug-reaction";
import { nameSatelliteField } from "../lib/approval-card";
import { botUserIdFor, followsThread } from "../lib/bot-thread";
import { NOTHING_OPEN } from "../lib/call-ends";
import { db } from "../lib/db";
import { CONTEXT_LINES, decideReply, replyGateEnabled, type ThreadLine } from "../lib/reply-gate";
import { hasRealContent } from "../lib/reply-text";
import { refreshSteps, type StepsState } from "../lib/steps-card";
import { unreadTurns } from "../lib/slack-outbound";
import { threadRootText } from "../lib/thread-root";
import { wakeWorkers } from "../lib/worker-delivery";

// Sent when someone outside the allowlist pings b: no session, no model tokens.
const GATED_REPLY = "hey! b only replies to the owner these days. nothing personal, they're just expensive to poke :wave:";

const RESET = /^\s*\/?reset\s*$/i;
// Owner-only bail-out: "leave", "leave thread", "leave this thread", "stop listening", with or
// without a leading slash and trailing punctuation. Whole-message only.
const LEAVE = /^\s*\/?(?:leave(?:\s+(?:this|the)\s+thread)?|stop listening(?:\s+to\s+this\s+thread)?)\s*[.!?]?\s*$/i;

// Sender name and pronouns, cached per user for 6 hours. Failures fall back to the bare ID.
const profileCache = new Map<string, { tag: string; name: string; fetchedAt: number }>();
const PROFILE_TTL_MS = 6 * 60 * 60 * 1000;

async function senderTag(ctx: SlackInboundMessageContext, userId: string): Promise<string> {
  return (await profile(ctx, userId)).tag;
}

async function profile(ctx: SlackInboundMessageContext, userId: string): Promise<{ tag: string; name: string }> {
  const role = userId === ownerId ? "owner" : "guest";
  const cached = profileCache.get(userId);
  if (cached && Date.now() - cached.fetchedAt < PROFILE_TTL_MS) return cached;
  try {
    const data = (await ctx.slack.request("users.info", { user: userId })) as {
      ok?: boolean;
      user?: { name?: string; profile?: { display_name?: string; real_name?: string; pronouns?: string } };
    };
    const profile = data.user?.profile ?? {};
    const name = profile.display_name || profile.real_name || data.user?.name || userId;
    const tag = `[sender: ${userId} · ${name} · ${role}${profile.pronouns ? ` · pronouns: ${profile.pronouns}` : ""}]`;
    const entry = { tag, name, fetchedAt: Date.now() };
    profileCache.set(userId, entry);
    return entry;
  } catch {
    return { tag: `[sender: ${userId} · ${role}]`, name: userId };
  }
}

// A reply in a thread whose root b posted itself (send_message, a routine, a report). No session
// serves that thread yet, so without this only a mention would reach b. It resolves b's id itself
// (lib/bot-thread.ts: the env var when set, otherwise a cached auth.test) instead of trusting
// B_SLACK_BOT_USER_ID, which may be unset or wrong; a thread b replied into counts too.
async function followedThread(ctx: SlackInboundMessageContext, message: SlackMessage) {
  const request = (op: string, body: unknown) => ctx.slack.request(op, body);
  return followsThread(request, message);
}

// Reply gate (lib/reply-gate.ts, behind B_REPLY_GATE). Skipped messages never reach the session, so
// they wait here, per thread and per instance, and ride along as context on the next turn b takes.
const skippedByThread = new Map<string, { since: string; lines: string[] }>();
// Ending an eve session doesn't remove b's posts from Slack. Keep the owner's decision across
// instances, and invalidate any context still held on an instance that missed the command.
const threadControls = () =>
  db(
    "slack-thread-controls",
    `create table if not exists b_slack_thread_control (
  thread text primary key, since numeric not null, muted boolean not null
)`,
  );
let botUserId: string | undefined;

async function threadLines(ctx: SlackInboundMessageContext, message: SlackMessage): Promise<ThreadLine[]> {
  botUserId ??= await botUserIdFor((op, body) => ctx.slack.request(op, body));
  const data = (await ctx.slack
    // replies pages oldest-first, so bound the window to the last 30 minutes to land on recent ones.
    .request("conversations.replies", {
      channel: message.channelId,
      ts: message.threadTs,
      oldest: String(Number(message.ts) - 1_800),
      latest: message.ts,
      inclusive: false,
      limit: 200,
    })
    .catch(() => ({}))) as { messages?: { user?: string; bot_id?: string; text?: string }[] };
  const recent = (data.messages ?? []).filter((m) => m.text).slice(-CONTEXT_LINES);
  const lines: ThreadLine[] = [];
  for (const m of recent) {
    const who =
      botUserId !== undefined && m.user === botUserId
        ? "b"
        : m.bot_id || !m.user
          ? "a bot"
          : `${(await profile(ctx, m.user)).name}${m.user === ownerId ? " (b's owner)" : ""}`;
    lines.push({ who, text: withB(m.text ?? "") });
  }
  return lines;
}

const withB = (text: string) => (botUserId ? text.replaceAll(`<@${botUserId}>`, "@b") : text);

async function gate(ctx: SlackInboundMessageContext, message: SlackMessage, userId: string, key: string, since: string) {
  const { name } = await profile(ctx, userId);
  const sender = `${name}${userId === ownerId ? " (b's owner)" : ""}`;
  const decision = await decideReply({ sender, text: withB(message.text), context: await threadLines(ctx, message) });
  console.log(`[reply-gate] ${decision.action} ${key} ${message.ts}: ${decision.reason}`);
  if (decision.action === "skip") {
    const held = skippedByThread.get(key);
    const lines = held?.since === since ? held.lines : [];
    lines.push(`[not addressed to you, you stayed quiet] ${sender}: ${message.text}`);
    skippedByThread.set(key, { since, lines: lines.slice(-20) });
    return false;
  }
  return true;
}

/** Sender tag plus, in a thread, the text this message is a reply to, so its subject travels with it. */
async function guidanceFor(ctx: SlackInboundMessageContext, message: SlackMessage, userId: string): Promise<string> {
  const tag = await senderTag(ctx, userId);
  const root = await threadRootText({
    channelId: message.channelId,
    ts: message.ts,
    threadTs: message.threadTs,
    request: (op, body) => ctx.slack.request(op, body),
  });
  if (!root) return tag;
  const subject = withB(root);
  return `${tag}\n[this message is a reply in a thread whose root is: "${subject}". Answer this message on its own terms: a bare order like "ship it" means that thread's subject, not the last order said in another thread.]`;
}

// One policy for mentions, DMs, and replies in threads b already serves: commands first, then the
// reply gate, then a turn as the sender with their name and role attached.
export async function accept(ctx: SlackInboundMessageContext, message: SlackMessage, kind: "mention" | "dm" | "reply") {
  const userId = message.author?.userId;
  if (!userId || message.author?.isBot) return null;
  const mentioned = !ctx.edit && (kind === "mention" || ctx.isBotMentioned());
  const addressed = kind !== "reply" || mentioned;
  if (!addressed && !(await ctx.isSubscribed()) && !(await followedThread(ctx, message))) return null;
  if (!repliesAllowed(userId)) {
    if (addressed && !ctx.edit) await ctx.thread.post(GATED_REPLY);
    return null;
  }
  const key = `${message.channelId}:${message.threadTs || message.ts}`;
  const control =
    message.threadTs && message.threadTs !== message.ts
      ? (
          await (
            await threadControls()
          ).query<{ since: string; muted: boolean }>("select since, muted from b_slack_thread_control where thread = $1", [key])
        ).rows[0]
      : undefined;
  if (control?.muted && (!mentioned || Number(message.ts) <= Number(control.since))) return null;

  const leave = LEAVE.test(message.text);
  if (!ctx.edit && userId === ownerId && (leave || RESET.test(message.text))) {
    await (
      await threadControls()
    ).query(
      `insert into b_slack_thread_control (thread, since, muted) values ($1, $2, $3)
       on conflict (thread) do update set since = excluded.since, muted = excluded.muted
       where b_slack_thread_control.since < excluded.since`,
      [key, message.ts, leave],
    );
    skippedByThread.delete(key);
    try {
      const delivery = await ctx.end({ reason: leave ? "owner left the thread" : "owner reset" });
      await delivery.result();
    } catch (error) {
      if (!(error instanceof SessionNotActiveError)) throw error;
    }
    await ctx.thread.post(
      leave
        ? "left. i'll stay quiet in this thread until you @ me again."
        : "ok, the next message starts a fresh session. saved memories and Slack history are still there.",
    );
    return null;
  }
  if (control?.muted) {
    await (
      await threadControls()
    ).query("update b_slack_thread_control set muted = false where thread = $1 and since = $2", [key, control.since]);
  }
  const since = control?.since ?? "";
  if (!addressed && !ctx.edit && replyGateEnabled() && !(await gate(ctx, message, userId, key, since))) return null;
  const held = skippedByThread.get(key);
  if (!ctx.edit) skippedByThread.delete(key);
  const unread = await unreadTurns(message.channelId, message.threadTs);
  const context = !ctx.edit && held?.since === since ? held.lines : [];
  if (unread) context.push(unread.notice);
  return {
    auth: slackAuth(userId),
    guidance: await guidanceFor(ctx, message, userId),
    ...(context.length > 0 && { context }),
    ...(unread?.history.length ? { history: unread.history } : {}),
  };
}

// Replies stream into Slack. In a thread that uses Slack's native streaming API
// (chat.startStream / appendStream / stopStream). Slack only streams in threads, so a top-level DM
// reply posts its first sentence and grows by chat.update. Either way a message opens only once the
// text has a full sentence, because Slack builds the push notification from the first text it
// sees. Text that never reaches that point, and narration eve shows in the thread status, fall
// through to eve's default rendering.
type Stream = { partId: string; text: string; ts: string | null; sent: number; lastAt: number; native: boolean };
type StreamState = SlackChannelState & {
  replyClock?: ReplyClock;
  bStream?: Stream | null;
  bStreamOff?: boolean;
  replyThreadTs?: string | null;
  statusShownAt?: number;
  threadStatus?: { atMs: number; text: string } | null;
  steps?: StepsState | null;
};

const APPEND_INTERVAL_MS = 1000;

function readyToStream(text: string) {
  return hasRealContent(text) && (text.length >= 200 || /[.!?…:]\s|\n/.test(text));
}

async function slackCall(request: (op: string, body: unknown) => Promise<unknown>, op: string, body: unknown) {
  const response = (await request(op, body)) as { ok?: boolean; error?: string };
  if (response.ok === false) throw new Error(`${op} failed: ${response.error ?? "unknown error"}`);
  return response as { ok: true; ts?: string };
}

// The steps card (lib/steps-card.ts) is a separate message from the reply: one plan block posted
// into the thread and updated in place, never Slack's streaming chunks. Its handlers below only
// refresh that card and swallow failures, so the reply stream above renders exactly as before
// whatever Slack does with the card. slackCall does the checking, since ctx slack.request hands
// back raw responses for the caller to check.
function supportedSlackOps(slack: {
  channelId?: string | null;
  threadTs?: string | null;
  request: (op: string, body: unknown) => Promise<unknown>;
}) {
  return {
    channelId: slack.channelId ?? null,
    threadTs: slack.threadTs ?? null,
    request: (op: string, body: unknown) => slackCall(slack.request, op, body),
  };
}

type StepsRenderContext = {
  channel: {
    slack: { channelId?: string | null; threadTs?: string | null; request: (op: string, body: unknown) => Promise<unknown> };
    state: StreamState;
  };
  view: SessionView;
};

// Call events name no turn in their data (only a callId, and an outcome once settled), so the turn
// comes from the envelope scope eve stamps on every fact, then the active turn, then the newest
// turn in the view, so a fact with an empty scope still lands on the turn it belongs to. Turn
// events carry turnId in their data, which wins when present.
function eventTurnId(event: { data?: unknown; scope?: { turnId?: unknown } }, view: SessionView): string | undefined {
  const turnId = (event.data as { turnId?: unknown } | undefined)?.turnId;
  if (typeof turnId === "string" && turnId) return turnId;
  if (typeof event.scope?.turnId === "string" && event.scope.turnId) return event.scope.turnId;
  return activeTurn(view)?.turnId ?? turns(view).at(-1)?.turnId;
}

async function refreshStepsCard(ctx: StepsRenderContext, turnId: string | undefined, force?: boolean) {
  if (!turnId) return;
  try {
    await refreshSteps({ slack: supportedSlackOps(ctx.channel.slack), state: ctx.channel.state, view: ctx.view, turnId, force });
  } catch (error) {
    console.warn("[steps] couldn't refresh the step list", error);
  }
}

export const nativeStreaming = defineSlackRenderer({
  // Satellite helpers post their own live log (lib/satellite-live.ts), so a card of only helpers
  // would just repeat their names.
  taskCard(card, next) {
    const tasks = card.calls.filter((call) => call.taskId !== undefined);
    return tasks.length > 0 && tasks.every((call) => call.name === "on_satellite") ? null : next(card);
  },
  // eve prints a call's raw input on an approval card and renders an empty string as a literal "". A
  // satellite field the model left empty means b itself, so name it (lib/approval-card.ts).
  interactionCard(card, next) {
    const parts = next(card);
    return { ...parts, controls: { ...parts.controls, blocks: nameSatelliteField(parts.controls.blocks) } };
  },
  // In a channel thread Slack shows every thread status write as another line, so identical
  // "Thinking..." writes stack. turn.started shows it moments later, so skip the one on receipt.
  received() {},
  events: {
    // eve re-sends the status at every model call to keep it from expiring, and it forces the re-send
    // whenever its in-memory "turn just started" mark is gone, which happens because each workflow step
    // rebuilds the channel state. threadStatus may not be saved yet either, since eve writes the status
    // in the background. So record the turn's start in state ourselves and refresh at most every 90s.
    async "turn.started"(event, ctx, next) {
      (ctx.channel.state as StreamState).statusShownAt = Date.now();
      (ctx.channel.state as StreamState).replyClock = { started: Date.now() };
      await next();
    },
    async "turn.paused"(event, ctx, next) {
      // eve hides the status while paused; let the next model call bring it back.
      (ctx.channel.state as StreamState).statusShownAt = 0;
      await next();
    },
    async "model.started"(event, ctx, next) {
      const state = ctx.channel.state as StreamState;
      const shownAt = Math.max(state.threadStatus?.atMs ?? 0, state.statusShownAt ?? 0);
      if (Date.now() - shownAt < 90_000) return;
      await next();
    },
    // The steps card follows the calls: refresh it as each one starts and settles, then let eve's
    // own rendering run. refreshStepsCard never throws, so a card failure cannot touch the reply.
    async "call.started"(event, ctx, next) {
      await refreshStepsCard(ctx, eventTurnId(event, ctx.view));
      await next();
    },
    async "call.settled"(event, ctx, next) {
      await refreshStepsCard(ctx, eventTurnId(event, ctx.view));
      await next();
    },
    async "content.delta"(event, ctx, next) {
      const { slack, state: raw } = ctx.channel;
      const state = raw as StreamState;
      const { partId, kind, delta } = event.data;
      // DMs are one conversation (see patches/eve.patch): replies go top-level unless the message
      // came in a thread, which eve tracks as replyThreadTs.
      const threadTs = slack.threadTs || state.replyThreadTs || "";
      let stream = state.bStream?.partId === partId ? state.bStream : null;
      if (kind === "text") stream = { partId, text: "", ts: null, sent: 0, lastAt: 0, native: threadTs !== "" };
      if (!stream) return next();
      stream.text += delta;
      if (!state.bStreamOff && slack.channelId) {
        const call = (op: string, body: unknown) => slackCall((o, b) => slack.request(o, b), op, body);
        const sendStarted = Date.now();
        try {
          if (!stream.ts && readyToStream(stream.text)) {
            const started = stream.native
              ? await call("chat.startStream", {
                  channel: slack.channelId,
                  thread_ts: threadTs,
                  ...(state.triggeringUserId && { recipient_user_id: state.triggeringUserId }),
                  ...(state.teamId && { recipient_team_id: state.teamId }),
                  markdown_text: stream.text,
                })
              : await call("chat.postMessage", { channel: slack.channelId, markdown_text: stream.text, unfurl_links: false });
            stream.ts = started.ts ?? null;
            markReply(state.replyClock, sendStarted, !!stream.ts);
            stream.sent = stream.text.length;
            stream.lastAt = Date.now();
          } else if (stream.ts && Date.now() - stream.lastAt >= APPEND_INTERVAL_MS && stream.text.length > stream.sent) {
            await (stream.native
              ? call("chat.appendStream", { channel: slack.channelId, ts: stream.ts, markdown_text: stream.text.slice(stream.sent) })
              : call("chat.update", { channel: slack.channelId, ts: stream.ts, markdown_text: stream.text }));
            stream.sent = stream.text.length;
            stream.lastAt = Date.now();
          }
        } catch {
          // This workspace or conversation can't stream; replies post whole for the rest of the session.
          if (!stream.ts) {
            markReply(state.replyClock, sendStarted, false);
            state.bStreamOff = true;
          }
        }
      }
      state.bStream = stream;
      await next();
    },
    async "content.completed"(event, ctx, next) {
      // A thinking-only turn makes no calls, so reasoning completing is its cue for a card.
      if (event.data.kind === "reasoning") await refreshStepsCard(ctx, eventTurnId(event, ctx.view));
      const state = ctx.channel.state as StreamState;
      const stream = state.bStream;
      // A completed part with nothing to read in it ("...", "…") never reaches Slack: a message
      // already opened for it is deleted, and eve's own posting is skipped by not calling next().
      const completedText = typeof event.data.value === "string" ? event.data.value : (stream?.text ?? "");
      if (event.data.kind === "text" && !hasRealContent(completedText)) {
        if (stream?.ts) {
          await ctx.channel.slack.request("chat.delete", { channel: ctx.channel.slack.channelId, ts: stream.ts }).catch(() => undefined);
        }
        state.bStream = null;
        console.warn(`[slack] dropping completed text part ${event.data.partId} with no real content: ${JSON.stringify(completedText)}`);
        return;
      }
      // A wake-up that had nothing to do answers "nothing open"; nobody should see it.
      if (event.data.kind === "text" && typeof event.data.value === "string" && NOTHING_OPEN.test(event.data.value) && !stream?.ts) {
        state.bStream = null;
        return;
      }
      if (event.data.kind !== "text" || !stream || stream.partId !== event.data.partId || !stream.ts) {
        if (event.data.kind === "text") state.bStream = null;
        if (event.data.kind !== "text" || event.data.phase !== "reply") return next();
        const sendStarted = Date.now();
        try {
          await next();
          markReply(state.replyClock, sendStarted, true);
        } catch (error) {
          markReply(state.replyClock, sendStarted, false);
          throw error;
        }
        return;
      }
      state.bStream = null;
      const { slack } = ctx.channel;
      const text = typeof event.data.value === "string" ? event.data.value : stream.text;
      const streamed = stream.text.slice(0, stream.sent);
      if (!stream.native) {
        try {
          await slackCall((op, body) => slack.request(op, body), "chat.update", {
            channel: slack.channelId,
            ts: stream.ts,
            markdown_text: text,
          });
        } catch {
          // Too long for one message: drop the partial and let eve post it (as a snippet if needed).
          await slack.request("chat.delete", { channel: slack.channelId, ts: stream.ts }).catch(() => undefined);
          return next();
        }
        if (event.data.phase !== "reply") await next();
        return;
      }
      try {
        await slackCall((op, body) => slack.request(op, body), "chat.stopStream", {
          channel: slack.channelId,
          ts: stream.ts,
          ...(text.startsWith(streamed) && text.length > streamed.length && { markdown_text: text.slice(streamed.length) }),
        });
        if (!text.startsWith(streamed)) {
          await slackCall((op, body) => slack.request(op, body), "chat.update", {
            channel: slack.channelId,
            ts: stream.ts,
            text,
            markdown_text: text,
          });
        }
      } catch {
        await slackCall((op, body) => slack.request(op, body), "chat.update", { channel: slack.channelId, ts: stream.ts, text }).catch(
          () => undefined,
        );
      }
      // The reply is already in the thread; narration still updates eve's thread status.
      if (event.data.phase !== "reply") await next();
    },
    async "turn.settled"(event, ctx, next) {
      // A turn that ends mid-stream (cancelled or failed) closes its message instead of leaving it open.
      const state = ctx.channel.state as StreamState;
      await finishReply(state.replyClock, ctx.session.id, event.data.turnId);
      delete state.replyClock;
      const stream = state.bStream;
      state.bStream = null;
      if (stream?.ts && stream.native) {
        await slackCall((op, body) => ctx.channel.slack.request(op, body), "chat.stopStream", {
          channel: ctx.channel.slack.channelId,
          ts: stream.ts,
        }).catch(() => undefined);
      }
      await refreshStepsCard(ctx, eventTurnId(event, ctx.view), true);
      await next();
    },
  },
});

export default slackChannel({
  // Served at /eve/v1/slack, where Vercel Connect forwards Slack events.
  credentials: connectSlackCredentials("slack/b"),
  renderers: [nativeStreaming],
  onAppMention: (ctx, message) => accept(ctx, message, "mention"),
  onDirectMessage: (ctx, message) => accept(ctx, message, "dm"),
  // Replies in a thread b already serves, without a mention.
  onMessage: (ctx, message) => accept(ctx, message, "reply"),
  // Only allowed people answer approvals and questions, under the same identity as their messages.
  onAnswers: (_ctx, submission) => (repliesAllowed(submission.user.id) ? { auth: slackAuth(submission.user.id) } : null),
  // Raw Events API callbacks no message hook handles. The owner's :bug: reaction on any message
  // files it through report_issue's path (lib/bug-reaction.ts). eve has already verified the Slack
  // signature and answered Slack by the time this runs, so a slow report never triggers a retry.
  async onEvent(ctx, event) {
    await handleBugReaction({ event, slack: ctx.slack });
  },
  async onView(event, ctx) {
    if (event.type !== "submit" || event.callbackId !== "b_worker_input" || !ownerId || event.user.id !== ownerId) return;
    const { cardWorker, queueInput } = await import("../lib/worker-card.js");
    const worker = await cardWorker(event.privateMetadata ?? "");
    const text = event.values.instruction?.trim();
    if (!worker || !["working", "waiting"].includes(worker.status))
      return { action: "errors", errors: { guidance: "That run ended. Open the current job to follow up." } };
    if (!text) return { action: "errors", errors: { guidance: "Enter a message for the worker." } };
    await queueInput(worker, event.viewId, text);
    ctx.waitUntil(wakeWorkers());
  },
  async onInteraction(action, ctx) {
    if (action.actionId.startsWith("routine_")) {
      const { routineClick } = await import("../lib/routine-card.js");
      const message = routineClick(action);
      if (message && ctx.slack.channelId?.startsWith("D")) await ctx.send(message, { auth: slackAuth(action.user.id) });
      return;
    }
    if (action.actionId === "sat_refresh") {
      const { handleSatelliteRefresh } = await import("../lib/satellite-live.js");
      return handleSatelliteRefresh(action, ctx.slack);
    }
    if (["ability_inspect", "ability_stop", "ability_disable", "ability_undo"].includes(action.actionId)) {
      const { handleAbilityInteraction } = await import("../lib/ability-card.js");
      return handleAbilityInteraction(action, ctx.slack);
    }
    if (action.actionId.startsWith("b_worker_")) {
      if (!ownerId || action.user.id !== ownerId || !action.value || !action.triggerId) return;
      const cards = await import("../lib/worker-card.js");
      const worker = await cards.cardWorker(action.value);
      if (!worker || worker.cardTs !== action.messageTs || worker.cardThread?.split(":")[1] !== ctx.slack.channelId) return;
      if (action.actionId === "b_worker_stop") {
        await cards.queueInput(worker, action.triggerId, null);
        await wakeWorkers();
        return;
      }
      const view =
        action.actionId === "b_worker_input"
          ? cards.inputView(action.value)
          : {
              type: "modal",
              title: { type: "plain_text", text: "Job progress" },
              blocks: cards.renderWorker(worker, await cards.stepsFor(worker), true).blocks,
            };
      await ctx.slack.request("views.open", { trigger_id: action.triggerId, view });
      return;
    }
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
