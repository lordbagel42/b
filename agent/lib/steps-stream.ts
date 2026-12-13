// The Slack calls that put a turn's steps and its reply in one message.
//
// Slack pins a stream to the mode it opened in: appendStream and stopStream both answer
// streaming_mode_mismatch when a stream started with `markdown_text` is later sent `chunks` (or the
// reverse), and no single request may carry both. So a native reply opens with a `markdown_text`
// chunk and every later call carries chunks, which is the only way the same message can also take
// `plan_update` (the collapsed "N steps" row's title) and `task_update` (the rows under it).
//
// A workspace that refuses chunks gets the same steps as a `plan` block on the finished message
// instead, and one that refuses that too just gets the reply. Nothing here throws to the caller
// except where the caller wants to know: every failure is handed back so the reply never depends on
// the step list working.
import { planChunks, planMessage, type Step, type TurnTokens } from "./steps-card.js";

/** How this session puts steps in a message: live chunks, blocks on the finished message, or not at all. */
export type StepsMode = "chunks" | "blocks" | "off";

/** A request as ctx gives it: raw Slack responses, `ok: false` on refusal. */
export type SlackRequest = (op: string, body: unknown) => Promise<unknown>;

/** One turn's steps, timing, and tokens, as agent/lib/steps-card.ts collects them. */
export interface StreamPlan {
  steps: Step[];
  timing: { ms: number; running: boolean; failed: boolean };
  tokens?: TurnTokens;
}

interface SlackResponse {
  ok?: boolean;
  error?: string;
  ts?: string;
}

/** Calls Slack and throws on refusal, since a silent failure here would quietly drop the reply. */
export async function callSlack(request: SlackRequest, op: string, body: unknown): Promise<SlackResponse> {
  const response = (await request(op, body)) as SlackResponse | null;
  if (response?.ok === false) throw new Error(`${op} failed: ${response.error ?? "unknown error"}`);
  return response ?? {};
}

const textChunk = (text: string) => ({ type: "markdown_text", text });

function startBody(args: {
  channel: string;
  threadTs: string;
  text: string;
  chunks: boolean;
  recipientUserId?: string;
  recipientTeamId?: string;
}) {
  return {
    channel: args.channel,
    thread_ts: args.threadTs,
    ...(args.recipientUserId && { recipient_user_id: args.recipientUserId }),
    ...(args.recipientTeamId && { recipient_team_id: args.recipientTeamId }),
    // `timeline` (Slack's default) renders each task_update as its own card mixed into the text;
    // `plan` gathers them under one collapsible title, which is the row people asked for. It is set
    // at open time with the mode, so a chunk stream asks for it and a markdown stream does not.
    ...(args.chunks ? { chunks: [textChunk(args.text)], task_display_mode: "plan" } : { markdown_text: args.text }),
  };
}

/**
 * Opens a thread reply's stream, chunk mode first. A refused chunk stream is retried once as plain
 * markdown, and the session remembers to put steps on the finished message instead. Throws only
 * when even the plain stream was refused, which is the caller's cue to stop streaming this session.
 */
export async function startReplyStream(args: {
  request: SlackRequest;
  channel: string;
  threadTs: string;
  text: string;
  mode: StepsMode;
  recipientUserId?: string;
  recipientTeamId?: string;
}): Promise<{ ts: string | null; chunks: boolean; mode: StepsMode }> {
  const base = {
    channel: args.channel,
    threadTs: args.threadTs,
    text: args.text,
    recipientUserId: args.recipientUserId,
    recipientTeamId: args.recipientTeamId,
  };
  if (args.mode === "chunks") {
    try {
      const started = await callSlack(args.request, "chat.startStream", startBody({ ...base, chunks: true }));
      return { ts: started.ts ?? null, chunks: true, mode: "chunks" };
    } catch (error) {
      console.warn("[steps] Slack refused a chunk stream; the step list goes on the finished message", error);
    }
  }
  const started = await callSlack(args.request, "chat.startStream", startBody({ ...base, chunks: false }));
  if (args.mode === "chunks") return { ts: started.ts ?? null, chunks: false, mode: "blocks" };
  return { ts: started.ts ?? null, chunks: false, mode: args.mode };
}

/** Appends reply text in the mode the stream opened in. */
export async function appendReplyText(args: {
  request: SlackRequest;
  channel: string;
  ts: string;
  text: string;
  chunks: boolean;
}): Promise<void> {
  await callSlack(args.request, "chat.appendStream", {
    channel: args.channel,
    ts: args.ts,
    ...(args.chunks ? { chunks: [textChunk(args.text)] } : { markdown_text: args.text }),
  });
}

/** Adds one turn's steps to an open chunk stream. False when Slack refused, so the caller can stop. */
export async function appendSteps(args: {
  request: SlackRequest;
  channel: string;
  ts: string;
  plan: StreamPlan;
}): Promise<boolean> {
  try {
    await callSlack(args.request, "chat.appendStream", {
      channel: args.channel,
      ts: args.ts,
      chunks: planChunks(args.plan.steps, args.plan.timing, args.plan.tokens),
    });
    return true;
  } catch (error) {
    console.warn("[steps] Slack wouldn't take step chunks, leaving the list to the final message", error);
    return false;
  }
}

/**
 * The last call on a live message: the rest of the reply, then the finished step list, whose
 * collapsed row carries the turn's tokens. plan_update rewrites that row and task_update settles
 * each row under it, in the same request that ends the stream.
 */
export async function stopReplyStream(args: {
  request: SlackRequest;
  channel: string;
  ts: string;
  chunks: boolean;
  tail?: string;
  plan?: StreamPlan;
}): Promise<void> {
  const body = args.chunks
    ? {
        ...(args.tail || args.plan
          ? {
              chunks: [
                ...(args.tail ? [textChunk(args.tail)] : []),
                ...(args.plan ? planChunks(args.plan.steps, args.plan.timing, args.plan.tokens) : []),
              ],
            }
          : {}),
      }
    : {
        ...(args.tail && { markdown_text: args.tail }),
        ...(args.plan && { blocks: planMessage(args.plan.steps, args.plan.timing, args.plan.tokens).blocks }),
      };
  await callSlack(args.request, "chat.stopStream", { channel: args.channel, ts: args.ts, ...body });
}

/**
 * Gives the step list to a message that was never a native stream, as blocks on its last update.
 * `markdown_text` cannot travel with `blocks` (Slack answers markdown_text_conflict), so with a plan
 * the reply becomes section blocks above it; without one the message updates exactly as before.
 */
export function finishedReplyBody(args: { text: string; plan?: StreamPlan }) {
  if (!args.plan) return { markdown_text: args.text };
  return {
    text: args.text.slice(0, 4000),
    blocks: [...planMessage(args.plan.steps, args.plan.timing, args.plan.tokens).blocks, ...sectionBlocks(args.text)],
  };
}

/** A section block holds 3,000 characters, so a long reply is split on a line boundary. */
function sectionBlocks(text: string) {
  const blocks: { type: "section"; text: { type: "mrkdwn"; text: string } }[] = [];
  let rest = text;
  while (rest.length > 0) {
    const line = rest.lastIndexOf("\n", 2900);
    const cut = rest.length <= 2900 ? rest.length : line > 0 ? line : 2900;
    blocks.push({ type: "section", text: { type: "mrkdwn", text: rest.slice(0, cut) } });
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  return blocks;
}

/**
 * Opens a thread reply on the step list alone, before any reply text exists, so the work shows while
 * it happens. Chunk mode only: this throws when Slack refuses, and the caller falls back to blocks.
 */
export async function startStepsStream(args: {
  request: SlackRequest;
  channel: string;
  threadTs: string;
  plan: StreamPlan;
  recipientUserId?: string;
  recipientTeamId?: string;
}): Promise<{ ts: string | null }> {
  const started = await callSlack(args.request, "chat.startStream", {
    channel: args.channel,
    thread_ts: args.threadTs,
    ...(args.recipientUserId && { recipient_user_id: args.recipientUserId }),
    ...(args.recipientTeamId && { recipient_team_id: args.recipientTeamId }),
    chunks: planChunks(args.plan.steps, args.plan.timing, args.plan.tokens),
    task_display_mode: "plan",
  });
  return { ts: started.ts ?? null };
}
