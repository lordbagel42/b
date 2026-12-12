import { connectSlackCredentials } from "@vercel/connect/eve";
import {
  defineSlackRenderer,
  slackChannel,
  type SlackChannelState,
  type SlackInboundMessageContext,
  type SlackMessage,
} from "eve/channels/slack";
import { SessionNotActiveError } from "eve/sessions";
import { callLabel, showsActivity } from "eve/events";

import { ownerSlackId as ownerId, repliesAllowed, slackAuth } from "../lib/owner";
import { handleBugReaction } from "../lib/bug-reaction";
import { nameSatelliteField } from "../lib/approval-card";
import { botUserIdFor, followsThread } from "../lib/bot-thread";
import { NOTHING_OPEN } from "../lib/call-ends";
import { db } from "../lib/db";
import { CONTEXT_LINES, decideReply, replyGateEnabled, type ThreadLine } from "../lib/reply-gate";
import { hasRealContent } from "../lib/reply-text";
import { unreadTurns } from "../lib/slack-outbound";
import { threadRootText } from "../lib/thread-root";
import {
  clip,
  closeSteps,
  describeArgs,
  errorText,
  finish,
  finishPart,
  newFlow,
  noteStep,
  patchStep,
  pause,
  pump,
  say,
  startPart,
  think,
  thinkingStep,
  type Capability,
  type Flow,
  type Step,
  type Target,
} from "../lib/slack-steps";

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
const threadControls = () => db("slack-thread-controls", `create table if not exists b_slack_thread_control (
  thread text primary key, since numeric not null, muted boolean not null
)`);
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
  const control = message.threadTs && message.threadTs !== message.ts
    ? (await (await threadControls()).query<{ since: string; muted: boolean }>(
        "select since, muted from b_slack_thread_control where thread = $1", [key],
      )).rows[0]
    : undefined;
  if (control?.muted && (!mentioned || Number(message.ts) <= Number(control.since))) return null;

  const leave = LEAVE.test(message.text);
  if (!ctx.edit && userId === ownerId && (leave || RESET.test(message.text))) {
    await (await threadControls()).query(
      `insert into b_slack_thread_control (thread, since, muted) values ($1, $2, $3)
       on conflict (thread) do update set since = excluded.since, muted = excluded.muted
       where b_slack_thread_control.since < excluded.since`, [key, message.ts, leave],
    );
    skippedByThread.delete(key);
    try {
      const delivery = await ctx.end({ reason: leave ? "owner left the thread" : "owner reset" });
      await delivery.result();
    } catch (error) {
      if (!(error instanceof SessionNotActiveError)) throw error;
    }
    await ctx.thread.post(leave
      ? "left. i'll stay quiet in this thread until you @ me again."
      : "ok, the next message starts a fresh session. saved memories and Slack history are still there.");
    return null;
  }
  if (control?.muted) {
    await (await threadControls()).query("update b_slack_thread_control set muted = false where thread = $1 and since = $2", [key, control.since]);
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

// A turn shows up in Slack as one message that grows while the turn runs: a row per tool call moving
// from in progress to complete or failed, a row per stretch of thinking, and the reply text itself,
// all through Slack's streaming API (chat.startStream / appendStream / stopStream) with chunk
// objects, the way Slack's own AI assistant does it. lib/slack-steps.ts holds the shapes and the
// throttling; this file feeds it the events and hands it eve's raw request.
//
// Slack only streams into a thread. A top-level reply, which is where b answers in a DM, keeps the
// older post-then-edit path instead, and carries no steps. Either way a message opens only once it
// has a step or a full sentence, because Slack builds the push notification from the first thing it
// sees. Text that never gets that far falls through to eve's own posting.
type TurnState = SlackChannelState & {
  bFlow?: Flow | null;
  /** Slack refused a streaming call: the rest of the session posts replies whole. */
  bFlowOff?: boolean;
  replyThreadTs?: string | null;
  statusShownAt?: number;
  threadStatus?: { atMs: number; text: string } | null;
};

type StepCtx = {
  channel: {
    slack: {
      channelId?: string | null;
      threadTs?: string | null;
      request: (op: string, body: unknown) => Promise<unknown>;
    };
    state: SlackChannelState;
  };
};

/** Where the turn's message posts, and as whom. */
function targetFor(ctx: StepCtx): Target {
  const state = ctx.channel.state as TurnState;
  return {
    channel: ctx.channel.slack.channelId ?? "",
    api: (op, body) =>
      ctx.channel.slack.request(op, body) as Promise<{ ok?: boolean; ts?: string; error?: string; needed?: string; provided?: string }>,
    recipientUserId: state.triggeringUserId ?? undefined,
    recipientTeamId: state.teamId ?? undefined,
  };
}

/** The turn's message, made on the first event that has something to show. */
function flowFor(ctx: StepCtx): Flow | null {
  const state = ctx.channel.state as TurnState;
  if (state.bFlow) return state.bFlow;
  if (state.bFlowOff || !ctx.channel.slack.channelId) return null;
  // DMs are one conversation (see patches/eve.patch): replies go top-level unless the message came
  // in a thread, which eve tracks as replyThreadTs.
  const threadTs = ctx.channel.slack.threadTs || state.replyThreadTs || "";
  const flow = newFlow({ threadTs, native: threadTs !== "" });
  state.bFlow = flow;
  return flow;
}

async function show(ctx: StepCtx, flow: Flow): Promise<void> {
  const state = ctx.channel.state as TurnState;
  state.bFlow = flow;
  await pump(flow, targetFor(ctx));
  // A turn that never got a message open is a workspace that won't stream at all, so the rest of the
  // session posts replies whole instead of paying for a failure every turn.
  if (flow.broken && flow.ts === null) state.bFlowOff = true;
}

/** A row's worth of call: eve's own label for it, and its arguments cut down and made secret-free. */
function callRow(callId: string, capability: Capability, input: unknown): Step {
  return {
    id: callId,
    title: callLabel({ capability }),
    status: "in_progress",
    details: describeArgs(capability.name, input),
  };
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
      (ctx.channel.state as TurnState).statusShownAt = Date.now();
      await next();
    },
    async "turn.paused"(event, ctx, next) {
      // eve hides the status while paused; let the next model call bring it back. The message closes
      // too: a pause can outlast a stream, and the next stretch of work opens a fresh one.
      const state = ctx.channel.state as TurnState;
      state.statusShownAt = 0;
      if (state.bFlow) {
        const flow = state.bFlow;
        await pause(flow, targetFor(ctx));
        if (flow.broken && flow.ts === null) state.bFlowOff = true;
      }
      await next();
    },
    async "model.started"(event, ctx, next) {
      const state = ctx.channel.state as TurnState;
      const shownAt = Math.max(state.threadStatus?.atMs ?? 0, state.statusShownAt ?? 0);
      if (Date.now() - shownAt < 90_000) return;
      await next();
    },
    // Every call that shows activity gets a row the moment the model asks for it: the tool's name,
    // and its key argument with anything secret left out (lib/slack-steps.ts).
    async "call.requested"(event, ctx, next) {
      const flow = flowFor(ctx);
      if (flow) {
        const { callId, owner, capability, input, inputError } = event.data;
        // A call inside a call (a workflow program, a task's own helper) is not its own row; eve's
        // default renderer leaves those out too.
        if (!(owner && "callId" in owner) && showsActivity(capability)) {
          noteStep(flow, {
            ...callRow(callId, capability, input),
            ...(inputError && { status: "error" as const, output: errorText(inputError) }),
          });
          await show(ctx, flow);
        }
      }
      await next();
    },
    // A tool that reports progress says so on its own row, instead of leaving it spinning.
    async "call.progress"(event, ctx, next) {
      const flow = (ctx.channel.state as TurnState).bFlow;
      if (flow && event.data.label && patchStep(flow, event.data.callId, { details: clip(event.data.label, 120) })) {
        await show(ctx, flow);
      }
      await next();
    },
    // A failed or cancelled call says why on its row: a step that failed silently is worse than none.
    async "call.settled"(event, ctx, next) {
      const flow = (ctx.channel.state as TurnState).bFlow;
      if (flow) {
        const { callId, outcome, error, label, reason } = event.data;
        const done = outcome === "completed";
        const why = done ? undefined : errorText(error) ?? reason;
        const moved = patchStep(flow, callId, {
          status: done ? "complete" : "error",
          ...(label && { title: label }),
          ...(why && { output: why }),
        });
        if (moved) await show(ctx, flow);
      }
      await next();
    },
    async "content.delta"(event, ctx, next) {
      const flow = flowFor(ctx);
      if (!flow) return next();
      const { partId, kind, delta } = event.data;
      if (kind === "reasoning") {
        think(flow, partId, delta);
      } else if (kind === "text") {
        if (flow.partId !== partId) startPart(flow, partId);
        say(flow, delta);
      } else if (kind !== undefined || flow.partId !== partId) {
        // A result, a file, or a part this message isn't showing: eve renders it its own way.
        return next();
      } else {
        say(flow, delta);
      }
      await show(ctx, flow);
      await next();
    },
    async "content.completed"(event, ctx, next) {
      const state = ctx.channel.state as TurnState;
      const flow = state.bFlow;
      const { partId, kind, phase } = event.data;
      const text = typeof event.data.value === "string" ? event.data.value : "";
      if (flow && kind === "reasoning") {
        thinkingStep(flow, partId, text, true);
        await show(ctx, flow);
        return next();
      }
      // A part with nothing to read in it ("...", "…") is not the reply, and doesn't close a message
      // that already holds steps: it just isn't shown.
      if (kind === "text" && !hasRealContent(text)) {
        if (flow) {
          flow.partId = "";
          flow.current = "";
        }
        console.warn(`[slack] dropping completed text part ${partId} with no real content: ${JSON.stringify(text)}`);
        return;
      }
      // A wake-up that had nothing to do answers "nothing open"; nobody should see it.
      if (kind === "text" && NOTHING_OPEN.test(text) && !flow?.ts) {
        state.bFlow = null;
        return;
      }
      if (kind !== "text" || !flow) return next();
      finishPart(flow, text);
      // Narration stays in the message and eve still updates the thread status under it.
      if (phase !== "reply") {
        await show(ctx, flow);
        return next();
      }
      state.bFlow = null;
      if (await finish(flow, targetFor(ctx))) return;
      // Too long for one stream, or nothing opened: eve posts the reply itself.
      if (flow.broken && flow.ts === null) state.bFlowOff = true;
      return next();
    },
    async "turn.settled"(event, ctx, next) {
      // A turn that ends mid-flight (cancelled or failed) closes its message and says which calls
      // never finished, instead of leaving rows spinning forever.
      const state = ctx.channel.state as TurnState;
      const flow = state.bFlow;
      state.bFlow = null;
      if (flow && !flow.done) {
        closeSteps(flow);
        await finish(flow, targetFor(ctx));
        if (flow.broken && flow.ts === null) state.bFlowOff = true;
      }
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
  onAnswers: (_ctx, submission) =>
    repliesAllowed(submission.user.id) ? { auth: slackAuth(submission.user.id) } : null,
  // Raw Events API callbacks no message hook handles. The owner's :bug: reaction on any message
  // files it through report_issue's path (lib/bug-reaction.ts). eve has already verified the Slack
  // signature and answered Slack by the time this runs, so a slow report never triggers a retry.
  async onEvent(ctx, event) {
    await handleBugReaction({ event, slack: ctx.slack });
  },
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
