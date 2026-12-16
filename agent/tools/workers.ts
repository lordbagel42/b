import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import workersChannel from "../channels/workers.js";
import type { Auth } from "../lib/workers/workers.js";

const workers = defineTool({
  description: `Hand work to background workers: copies of you, with all your tools, memory, Satellites, and accounts, that each work in their own durable session for as long as the job takes, minutes or hours, and survive restarts. Starting one returns at once, so you stay free to talk and coordinate. When a worker finishes, its report arrives in this conversation as a new message; workers you start together report together, in one message once they've all finished (or after 20 minutes).

Use workers for anything that takes more than a minute or two, or that should run alongside other work: research, building or fixing code, jobs that span several tools, watching something. Start several for independent pieces. A worker can't see this conversation, so give it the whole job: the goal, what you already know, where to look, what done means, and what to bring back.

Actions:
- start: title (a few words) and task (the full brief). Returns the worker's id.
- message: id and text. Steers a working worker (it reads the message mid-work) or gives a finished one a follow-up job, with everything it already knows.
- list: this conversation's workers and what they're doing; all: true for every conversation's.
- read: id. The brief, recent steps and latest reply. To continue from another device, list all first, then use the same id.
- follow: id. Move future reports to this conversation when the owner asks. Calls and MCP use the owner's Slack DM. The original activity card stays put.
- cancel: id. Stops it; you won't get a report.`,
  inputSchema: z.object({
    action: z.enum(["start", "message", "list", "read", "follow", "cancel"]),
    title: z.string().max(80).optional().describe("start: a few words naming the job."),
    task: z.string().optional().describe("start: the full brief."),
    id: z.string().optional().describe("message, read, cancel: the worker's id, like w-3k9x2p."),
    text: z.string().optional().describe("message: guidance or a follow-up job."),
    all: z.boolean().optional().describe("list: every conversation's workers, not just this one's."),
  }),
  // Workers start sessions on a channel, which a delegated session can't do.
  availableInSubagents: false,
  label: {
    start: ({ action, title, id }) =>
      action === "start" ? `Starting a worker: ${title ?? ""}` : action === "list" ? "Checking workers" : `Worker ${id ?? ""}: ${action}`,
  },
  async execute(input, ctx) {
    const lib = await import("../lib/workers/workers.js");
    const caller = ctx.session.auth.current;
    if (!caller) return { error: "No caller." };

    if (input.action === "list") {
      const list = await lib.listWorkers(input.all ? null : ctx.session.id, 20);
      return list.map((w) => ({
        id: w.id,
        title: w.title,
        status: w.status,
        updated: w.updatedAt.toISOString(),
        latest: w.reply ? w.reply.slice(0, 300) : null,
      }));
    }

    if (input.action === "start") {
      if (!input.title?.trim() || !input.task?.trim()) return { error: "start needs a title and a task." };
      // A worker acts as the owner, marked as a worker so approvals are refused rather than left
      // where nobody sees them. A report's turn isn't the owner, so its workers inherit the
      // reporting worker's auth.
      let workerAuth: Auth;
      if (caller.attributes.via === "worker-report") {
        const parent = await lib.getWorker(String(caller.attributes.worker_id));
        if (!parent) return { error: "Can't find the worker this report came from." };
        workerAuth = parent.workerAuth;
      } else {
        workerAuth = { ...caller, attributes: { ...caller.attributes, via: "worker" } };
      }
      // From the call, so a retried call reuses its worker instead of starting a second one.
      const { createHash } = await import("node:crypto");
      const id = `w-${createHash("sha256").update(`${ctx.session.id}:${ctx.callId}`).digest("hex").slice(0, 8)}`;
      workerAuth = { ...workerAuth, attributes: { ...workerAuth.attributes, worker_id: id } };
      const { slackCardTarget } = await import("../lib/slack/slack-bot.js");
      // One card per Slack turn: every job started from the same message shares a group, so two
      // jobs are one message with two rows instead of two half screens on a phone.
      // A card nobody can post is worth saying out loud: the job still starts, but Slack shows
      // nothing about it, which looks exactly like a job that never ran.
      let card = await slackCardTarget(ctx.channel?.metadata).catch((error) => {
        console.error("worker card target failed", input.title?.trim(), error);
        return null;
      });
      if (card) {
        const { preferences, decision } = await import("../lib/routines/notifications.js");
        const policy = await preferences()
          .then((rules) => rules.find((r) => r.source === "worker"))
          .catch(() => null);
        if (!policy || !decision(policy.mode, false).deliver) card = null;
      }
      await lib.createWorker({
        id,
        title: input.title.trim(),
        task: input.task,
        originSession: ctx.session.id,
        originAuth: caller,
        workerAuth,
        cardThread: card?.thread ?? null,
        cardGroup: card?.group ?? null,
      });
      const delivery = await ctx.to(workersChannel, { id }).send(input.task, {
        auth: workerAuth,
        title: input.title.trim(),
        idempotencyKey: `${ctx.session.id}:${ctx.callId}:start`,
      });
      await lib.setSession(id, delivery.sessionId);
      return { id, started: true };
    }

    const worker = input.id ? await lib.getWorker(input.id) : null;
    if (!worker) return { error: `No worker ${input.id ?? ""}.` };

    if (input.action === "read") {
      const { stepsFor } = await import("../lib/workers/worker-card.js");
      return {
        id: worker.id,
        title: worker.title,
        status: worker.status,
        task: worker.task,
        latest: worker.reply,
        // Plain JSON: a Date in a tool result fails the harness's serialization check, so the whole
        // call fails instead of returning what it read (2026-12-13).
        recent: (await stepsFor(worker)).map((s) => ({
          label: s.label,
          result: s.result,
          at: s.at instanceof Date ? s.at.toISOString() : String(s.at),
          thinking: s.thinking ?? null,
        })),
      };
    }
    if (input.action === "follow") {
      if (caller.attributes.via === "worker-report") return { error: "Only the owner can move reports." };
      return (await lib.followWorker(worker.id, ctx.session.id, caller))
        ? { id: worker.id, following: true }
        : { error: "This job is no longer active." };
    }

    // Always as the worker's own auth, so a message never changes who the worker acts as.
    const auth = worker.workerAuth;
    if (input.action === "cancel") {
      if (worker.status === "cancelled") return { id: worker.id, cancelled: true };
      const token = await lib.beginCommand(worker.id, true);
      if (!token) return { error: `${worker.id} isn't active or another command is in progress.` };
      let applied = false;
      try {
        const delivery = await ctx.to(workersChannel, { id: worker.id, cancel: true }).send("cancel", { auth });
        const result = await delivery.result({ signal: ctx.abortSignal });
        applied = result.outcome === "applied";
        if (!applied) return { error: `Cancel for ${worker.id} was ${result.outcome}.` };
        return { id: worker.id, cancelled: true };
      } catch (error) {
        return { error: `Couldn't confirm cancellation of ${worker.id}: ${error instanceof Error ? error.message : String(error)}` };
      } finally {
        await lib.endCommand(worker.id, token, applied);
        if (worker.cardThread) await (await import("../lib/workers/worker-card.js")).refreshCard(worker.id);
      }
    }

    if (!input.text?.trim()) return { error: "message needs text." };
    if (worker.status === "cancelled") return { error: `${worker.id} was cancelled; start a new worker.` };
    const token = await lib.beginCommand(worker.id, false);
    if (!token) return { error: `${worker.id} was cancelled or another command is in progress.` };
    try {
      const delivery = await ctx.to(workersChannel, { id: worker.id }).send(`Message from b: ${input.text}`, {
        auth,
        idempotencyKey: `${ctx.session.id}:${ctx.callId}:message`,
      });
      // A worker idle past the session timeout comes back as a new session at the same address.
      if (delivery.sessionId !== worker.sessionId) await lib.setSession(worker.id, delivery.sessionId);
      return { id: worker.id, sent: true };
    } finally {
      await lib.endCommand(worker.id, token, false);
    }
  },
});

// The owner's own conversations, their calls and coding agent, and worker reports can start and
// steer workers. Workers can't start more, and neither can event-inbox turns, whose contents may be forged.
const ALLOWED_VIA = new Set([undefined, "voice", "mcp", "worker-report"]);

export default defineDynamic((ctx) => {
  const attributes = ctx.session.auth.current?.attributes;
  return attributes?.role === "owner" && ALLOWED_VIA.has(attributes.via as string | undefined) ? workers : null;
});
