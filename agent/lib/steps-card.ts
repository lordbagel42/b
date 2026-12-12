// The steps card for b's own turns in Slack: a separate message holding one plan block, posted
// with chat.postMessage and kept live with chat.update, the same primitive the Satellite live log
// uses (lib/satellite-live.ts). Slack's native streaming chunks are deliberately not used here:
// eve's compiled adapter says they need the app's assistant feature and the assistant:write scope,
// which this app may not have, and a chunk failure must never put the reply itself at risk. The
// reply keeps its own streaming path in agent/channels/slack.ts, untouched by this file.
import {
  calls,
  parts,
  reply,
  runs,
  turn,
  type SessionView,
} from "eve/events";
import type { BlockKitBlock } from "eve/channels/slack";

import { clip, titleFor } from "./step-labels.js";

export type StepStatus = "pending" | "in_progress" | "complete" | "error";

export interface Step {
  id: string;
  title: string;
  status: StepStatus;
  details?: string;
  output?: string;
}

/** Structurally compatible with eve's CallObservation, so collectSteps can pass calls straight in. */
export interface StepCall {
  callId: string;
  name: string;
  kind: string;
  label?: string;
  hidden?: true;
  state: string;
  startedAt?: string;
  endedAt?: string;
  input?: unknown;
  output?: unknown;
  error?: { message?: string };
}

const flatten = (text: string) => text.trim().replace(/\s+/g, " ");

/** Clip to `max` characters, saying the cut out loud. Used for result lines, where that matters. */
function clipLine(text: string, max: number): string {
  const flat = flatten(text);
  if (flat.length <= max) return flat;
  const suffix = "… (clipped)";
  return `${flat.slice(0, Math.max(0, max - suffix.length)).trimEnd()}${suffix}`;
}

/** Seconds under a minute ("12s"), then minutes and seconds ("1m 30s"), never below zero. */
function durationText(ms: number): string {
  const total = Math.max(0, Math.round((Number.isFinite(ms) ? ms : 0) / 1000));
  return total < 60 ? `${total}s` : `${Math.floor(total / 60)}m ${total % 60}s`;
}

function durationBetween(startedAt: string | undefined, endedAt: string | undefined): string | undefined {
  if (!startedAt || !endedAt) return undefined;
  const start = Date.parse(startedAt);
  const end = Date.parse(endedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return undefined;
  return durationText(end - start);
}

const ERROR_STATES = new Set(["failed", "rejected", "cancelled"]);

export function resultLine(call: StepCall): string | undefined {
  const duration = durationBetween(call.startedAt, call.endedAt);
  const failedState = ERROR_STATES.has(call.state);
  const head = (failed: boolean) => (duration ? `${failed ? "Failed" : "Done"} in ${duration}` : failed ? "Failed" : "Done");

  if (call.error) {
    const message = typeof call.error.message === "string" ? flatten(call.error.message) : "";
    return clipLine(message ? `${head(true)}: ${message}` : head(true), 400);
  }

  const output = call.output;

  if (typeof output === "string") {
    const text = flatten(output);
    if (!text) return duration ? head(failedState) : failedState ? "Failed" : undefined;
    return clipLine(`${head(failedState)}: ${text}`, 400);
  }

  if (output && typeof output === "object" && !Array.isArray(output)) {
    const record = output as Record<string, unknown>;
    if ("exitCode" in record || "stdout" in record || "stderr" in record) {
      const exitCode =
        typeof record.exitCode === "number" && Number.isFinite(record.exitCode) ? record.exitCode : undefined;
      const failed = exitCode !== undefined ? exitCode !== 0 : failedState;
      const lastLine = (value: unknown) =>
        typeof value === "string" ? value.split("\n").map((line) => line.trim()).filter(Boolean).at(-1) : undefined;
      const text = failed ? (lastLine(record.stderr) ?? lastLine(record.stdout)) : (lastLine(record.stdout) ?? lastLine(record.stderr));
      const parts = [head(failed)];
      if (exitCode !== undefined) parts.push(`exit ${exitCode}`);
      if (text) parts.push(text);
      if (parts.length === 1 && !duration && !failedState) return undefined;
      return clipLine(parts.join(" · "), 400);
    }
  }

  if (output !== undefined && output !== null) {
    let text: string | undefined;
    try {
      const json = JSON.stringify(output);
      text = json ? flatten(json) : undefined;
    } catch {
      text = undefined;
    }
    if (text) return clipLine(`${head(failedState)}: ${text}`, 400);
  }

  return duration ? head(failedState) : failedState ? "Failed" : undefined;
}

const SECRET_KEY = /token|secret|password|passwd|api[_-]?key|authorization|cookie|credential|private[_-]?key/i;

function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => redact(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, SECRET_KEY.test(key) ? "…" : redact(item)]),
    );
  }
  return value;
}

/** A clipped one-line preview of a call's input for the expanded row, with secrets removed. */
export function inputPreview(input: unknown): string | undefined {
  if (input === null || input === undefined) return undefined;
  if (typeof input === "string") {
    const text = flatten(input);
    return text ? clip(text, 200) : undefined;
  }
  if (typeof input === "object" && Object.keys(input).length === 0) return undefined;
  let text: string | undefined;
  try {
    text = JSON.stringify(redact(input));
  } catch {
    return undefined;
  }
  if (!text || text === "{}" || text === "[]") return undefined;
  return clip(text, 200);
}

/** The last sentence of a piece of reasoning: what b was about to do with it. */
function lastSentence(text: string): string {
  const flat = flatten(text);
  return flat.split(/(?<=[.!?])\s+/).filter(Boolean).at(-1) ?? flat;
}

function stepStatus(state: string): StepStatus {
  if (state === "completed") return "complete";
  if (ERROR_STATES.has(state)) return "error";
  return "in_progress";
}

export function buildSteps(input: {
  calls: readonly StepCall[];
  modelId?: string;
  reasoning?: string;
  replyStarted?: boolean;
  settled?: boolean;
  failed?: boolean;
}): Step[] {
  const steps: Step[] = [];
  if (input.modelId) steps.push({ id: "model", title: `Model: ${input.modelId}`, status: "complete" });
  if (typeof input.reasoning === "string" && input.reasoning.trim()) {
    steps.push({ id: "reasoning", title: "Reasoning", status: "complete", details: clip(lastSentence(input.reasoning), 200) });
  }

  // Calls in the order they started; a call with no start time sorts last, stable among its peers.
  const ordered = input.calls
    .map((call, index) => ({ call, index }))
    .filter(({ call }) => !call.hidden && call.kind !== "control" && call.kind !== "skill")
    .sort((a, b) => {
      const aAt = a.call.startedAt ? Date.parse(a.call.startedAt) : NaN;
      const bAt = b.call.startedAt ? Date.parse(b.call.startedAt) : NaN;
      const aKnown = Number.isFinite(aAt);
      const bKnown = Number.isFinite(bAt);
      if (aKnown && bKnown && aAt !== bAt) return aAt - bAt;
      if (aKnown !== bKnown) return aKnown ? -1 : 1;
      return a.index - b.index;
    });

  const callSteps = ordered.map(({ call }): Step => {
    const step: Step = { id: call.callId, title: titleFor(call), status: stepStatus(call.state) };
    const details = inputPreview(call.input);
    if (details) step.details = details;
    const output = resultLine(call);
    if (output) step.output = output;
    return step;
  });

  // By the time the turn settles its calls are settled too, so a row still showing as running
  // (or left pending) is finished work, not work in flight.
  if (input.settled) {
    for (const step of callSteps) {
      if (step.status === "in_progress" || step.status === "pending") step.status = "complete";
    }
  }
  steps.push(...callSteps);

  const replyStatus: StepStatus = input.settled ? (input.failed ? "error" : "complete") : input.replyStarted ? "in_progress" : "pending";
  steps.push({ id: "reply", title: "Responding", status: replyStatus });
  return steps;
}

function richText(text: string) {
  return { type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: flatten(text) }] }] };
}

export function planMessage(
  steps: readonly Step[],
  timing: { ms: number; running: boolean; failed: boolean },
): { text: string; blocks: BlockKitBlock[] } {
  const took = durationText(timing.ms);
  const rawTitle = timing.running
    ? `${steps.length} steps · working · ${took}`
    : timing.failed
      ? `${steps.length} steps · failed after ${took}`
      : `${steps.length} steps · done in ${took}`;
  const title = clip(rawTitle, 150);

  const shown = steps.slice(-30);
  const tasks: Record<string, unknown>[] = shown.map((step) => {
    const task: Record<string, unknown> = {
      type: "task_card",
      task_id: step.id,
      title: flatten(step.title),
      status: step.status,
    };
    if (step.details) task.details = richText(step.details);
    if (step.output) task.output = richText(step.output);
    return task;
  });
  // The summary row sits on top of the 30 shown, as the Satellite live log does, so the count
  // in its title is the steps dropped above the ones on screen.
  const hidden = steps.length - shown.length;
  if (hidden > 0) tasks.unshift({ type: "task_card", task_id: "earlier", title: `${hidden} earlier steps`, status: "complete" });

  return { text: title, blocks: [{ type: "plan", title, tasks }] };
}

/** The steps for one turn, read off the session view: its calls, latest model, and reasoning. */
export function collectSteps(view: SessionView, turnId: string): Step[] {
  const turnObs = turn(view, turnId);
  const reasoning = parts(view, { turnId, kind: "reasoning" })
    .flatMap((part) => (typeof part.value === "string" ? [part.value] : []))
    .join(" ");
  return buildSteps({
    calls: calls(view, { turnId }),
    modelId: runs(view, { turnId }).at(-1)?.modelId,
    reasoning: reasoning.trim() ? reasoning : undefined,
    replyStarted: reply(view, turnId).length > 0,
    settled: turnObs?.status === "settled",
    failed: turnObs?.outcome === "failed",
  });
}

/**
 * The card's place in channel state. `turnId` rides along because channel state is per session
 * while the card is per turn: without it the next turn would edit the last turn's message
 * instead of posting its own.
 */
export interface StepsState {
  ts: string | null;
  lastAt: number;
  off?: boolean;
  posted?: boolean;
  turnId?: string;
}

export function stepsEnabled(): boolean {
  const setting = process.env.B_STEPS_CARD?.trim().toLowerCase();
  return setting !== "0" && setting !== "off";
}

async function checkedRequest(
  slack: { request: (op: string, body: unknown) => Promise<unknown> },
  op: string,
  body: unknown,
): Promise<{ ok?: boolean; error?: string; ts?: string }> {
  const res = (await slack.request(op, body)) as { ok?: boolean; error?: string; ts?: string } | null;
  if (res?.ok === false) throw new Error(`${op} failed: ${res.error ?? "unknown error"}`);
  return res ?? {};
}

/**
 * Posts the turn's steps card, or updates it in place once posted. Throttled to one update per
 * 1.2s unless forced, and quiet by design: a Slack failure here logs and, on the first post,
 * turns the card off for the session so it stops trying. It never throws into the reply path.
 */
export async function refreshSteps(args: {
  slack: { channelId?: string | null; threadTs?: string | null; request: (op: string, body: unknown) => Promise<unknown> };
  state: { steps?: StepsState | null; replyThreadTs?: string | null };
  view: SessionView;
  turnId: string;
  force?: boolean;
}): Promise<void> {
  const { slack, state, view, turnId, force } = args;
  if (!stepsEnabled() || state.steps?.off) return;

  let current = state.steps ?? null;
  if (current?.turnId && current.turnId !== turnId) current = { ts: null, lastAt: 0, turnId };
  if (!force && Date.now() - (current?.lastAt ?? 0) < 1200) return;

  try {
    const steps = collectSteps(view, turnId);
    // A plain chat reply (a model row and the reply row, nothing else) gets no card.
    if (!current?.ts && !steps.some((step) => step.id !== "model" && step.id !== "reply")) return;

    const turnObs = turn(view, turnId);
    const startedAt = turnObs?.startedAt ? Date.parse(turnObs.startedAt) : NaN;
    const endedAt = turnObs?.endedAt ? Date.parse(turnObs.endedAt) : NaN;
    const ms = Number.isFinite(startedAt) ? Math.max(0, (Number.isFinite(endedAt) ? endedAt : Date.now()) - startedAt) : 0;
    const plan = planMessage(steps, {
      ms,
      running: turnObs?.status !== "settled",
      failed: turnObs?.outcome === "failed",
    });

    const threadTs = slack.threadTs || state.replyThreadTs || "";
    const existingTs = current?.ts ?? null;
    let ts = existingTs;
    if (existingTs) {
      await checkedRequest(slack, "chat.update", { channel: slack.channelId, ts: existingTs, text: plan.text, blocks: plan.blocks });
    } else {
      const posted = await checkedRequest(slack, "chat.postMessage", {
        channel: slack.channelId,
        text: plan.text,
        blocks: plan.blocks,
        ...(threadTs && { thread_ts: threadTs }),
        unfurl_links: false,
        unfurl_media: false,
      });
      ts = typeof posted.ts === "string" ? posted.ts : null;
      if (!ts) throw new Error("chat.postMessage failed: no ts returned");
    }
    state.steps = { ts, lastAt: Date.now(), posted: true, turnId };

    if (!existingTs && ts) {
      // The step list is a message b's account posts outside the reply stream, so it is recorded
      // like any other: later updates only edit it, and the record keeps the line it opened with.
      try {
        const { rememberPost } = await import("./slack-outbound.js");
        await rememberPost({
          threadId: `slack:${slack.channelId}:${threadTs}`,
          ts,
          text: `${plan.text} (b's step list for this turn; it updates as b works)`,
          source: "b's step list",
        });
      } catch (error) {
        console.warn("[steps] couldn't record the step list post", error);
      }
    }
  } catch (error) {
    console.warn("[steps] couldn't update the step list", error);
    if (!current?.ts) {
      state.steps = { ts: null, lastAt: 0, off: true, turnId };
    } else {
      state.steps = { ...current, lastAt: Date.now(), posted: current.posted ?? true, turnId };
    }
  }
}
