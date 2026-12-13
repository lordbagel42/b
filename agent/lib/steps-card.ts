// The step list for b's own turns in Slack, rendered into the reply message itself.
//
// Slack can only put steps in a message through one path: a stream started in chunks mode
// (chat.startStream with `chunks`), because appendStream and stopStream refuse a stream that began
// with `markdown_text` (error: streaming_mode_mismatch). So the reply stream in agent/channels/slack.ts
// opens with a markdown_text chunk and every append carries chunks, which lets the same message take
// `plan_update` and `task_update` chunks as calls start and settle. The collapsed "N steps" row is
// the plan block's title, and plan_update rewrites it at any point while the stream is open. Tokens
// ride that same title: eve records a model call's usage (`usage.recorded`) when the call finishes,
// so the row counts up once per call while the turn is still working, and the final chat.stopStream
// carries the turn's whole total.
//
// This file is pure: it builds chunks and blocks, agent/channels/slack.ts does the Slack calls. A
// turn whose steps can't ride the stream falls back to `blocks` on the final message, so a step
// never becomes a second message again.
import {
  calls,
  parts,
  reply,
  runs,
  turn,
  type RunObservation,
  type SessionView,
} from "eve/events";
import type { BlockKitBlock } from "eve/channels/slack";

import { clip, hideSecrets, titleFor } from "./step-labels.js";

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
  /** Why a cancelled or rejected call ended, when eve says. */
  reason?: string;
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
  // A call that was cancelled or turned down has no error, only the reason it ended.
  const reason = failedState && typeof call.reason === "string" ? flatten(call.reason) : "";
  if (reason) return clipLine(`${head(true)}: ${reason}`, 400);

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
  return typeof value === "string" ? hideSecrets(value) : value;
}

/** A clipped one-line preview of a call's input for the expanded row, with secrets removed. */
export function inputPreview(input: unknown): string | undefined {
  if (input === null || input === undefined) return undefined;
  if (typeof input === "string") {
    const text = flatten(hideSecrets(input));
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

/** One stretch of thinking: a reasoning part, finished or still streaming (`live`). */
export interface Thought {
  id: string;
  text: string;
  startedAt?: string;
  live?: boolean;
}

export function buildSteps(input: {
  calls: readonly StepCall[];
  modelId?: string;
  thoughts?: readonly Thought[];
  replyStarted?: boolean;
  settled?: boolean;
  failed?: boolean;
}): Step[] {
  const steps: Step[] = [];
  if (input.modelId) steps.push({ id: "model", title: `Model: ${input.modelId}`, status: "complete" });

  // One row per stretch of thinking, among the calls it led to.
  const thoughtSteps = (input.thoughts ?? [])
    .filter((thought) => thought.text.trim())
    .map((thought) => ({
      startedAt: thought.startedAt,
      step: {
        id: `reasoning:${thought.id}`,
        title: thought.live ? "Thinking" : "Thought",
        status: thought.live ? "in_progress" : "complete",
        details: clip(lastSentence(thought.text), 200),
      } satisfies Step,
    }));
  const callSteps = input.calls
    .filter((call) => !call.hidden && call.kind !== "control" && call.kind !== "skill")
    .map((call) => {
      const step: Step = { id: call.callId, title: titleFor(call), status: stepStatus(call.state) };
      const details = inputPreview(call.input);
      if (details) step.details = details;
      const output = resultLine(call);
      if (output) step.output = output;
      return { startedAt: call.startedAt, step };
    });

  // Rows in the order they started; one with no start time sorts last, stable among its peers.
  const rows = [...thoughtSteps, ...callSteps]
    .map((row, index) => ({ ...row, index }))
    .sort((a, b) => {
      const aAt = a.startedAt ? Date.parse(a.startedAt) : NaN;
      const bAt = b.startedAt ? Date.parse(b.startedAt) : NaN;
      const aKnown = Number.isFinite(aAt);
      const bKnown = Number.isFinite(bAt);
      if (aKnown && bKnown && aAt !== bAt) return aAt - bAt;
      if (aKnown !== bKnown) return aKnown ? -1 : 1;
      return a.index - b.index;
    })
    .map(({ step }): Step => step);

  // By the time the turn settles its calls are settled too, so a row still showing as running
  // (or left pending) is finished work, not work in flight.
  if (input.settled) {
    for (const step of rows) {
      if (step.status === "in_progress" || step.status === "pending") step.status = "complete";
    }
  }
  steps.push(...rows);

  const replyStatus: StepStatus = input.settled ? (input.failed ? "error" : "complete") : input.replyStarted ? "in_progress" : "pending";
  steps.push({ id: "reply", title: "Responding", status: replyStatus });
  return steps;
}

function richText(text: string) {
  return { type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: flatten(text) }] }] };
}

const MAX_TITLE = 150;
const MAX_ROWS = 30;
/**
 * Slack caps one task_update or plan_update chunk at 256 characters, the chunk's own keys included,
 * and answers a chunk over that by refusing the whole append. A refused append costs the live list
 * for the rest of the session (agent/lib/steps-stream.ts hands the failure back and the channel turns
 * steps off), so a row is fitted to the cap here, before Slack ever sees it.
 */
const MAX_CHUNK = 256;

/**
 * How much of a chunk a title may take. A row whose title is the whole command (the Satellite title
 * names it) would otherwise fill the chunk on its own and leave the result nothing to show, so a
 * chunk title stops here and the characters it gives up go to details and output.
 */
const MAX_CHUNK_TITLE = 96;

/** Flat text cut at the end, keeping the start: a command's first words are what name it. */
function fitHead(text: string, max: number): string {
  if (max <= 0) return "";
  const flat = flatten(text);
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1).trimEnd()}…`;
}

/** Flat text cut in the middle, keeping both ends: a result's first line and the line that ends it. */
function fitBoth(text: string, max: number): string {
  if (max <= 0) return "";
  const flat = flatten(text);
  if (flat.length <= max) return flat;
  if (max < 8) return fitHead(flat, max);
  const keep = max - 3; // the " … " between the two ends
  const head = Math.ceil(keep / 2);
  return `${flat.slice(0, head).trimEnd()} … ${flat.slice(flat.length - (keep - head)).trimStart()}`;
}

/** A token count short enough for the collapsed row: 812, 12.3k, 140k. */
function compact(count: number): string {
  const value = Math.max(0, Math.round(Number.isFinite(count) ? count : 0));
  if (value < 1000) return String(value);
  const thousands = value / 1000;
  return `${value < 100_000 ? thousands.toFixed(1).replace(/\.0$/, "") : Math.round(thousands)}k`;
}

/** Tokens for one turn: what the model calls spent, and how fast they came out. */
export interface TurnTokens {
  readonly input: number;
  readonly output: number;
  /** Output tokens per second of generation time, when eve reported both. */
  readonly perSecond?: number;
}

/** eve's per-run usage and timing, structurally, so a test can hand in plain objects. */
export interface TokenRun {
  usage?: { inputTokens?: number; outputTokens?: number };
  startedAt?: string;
  endedAt?: string;
}

/**
 * Sums a turn's model runs. `input` and `output` are eve's Usage.inputTokens and Usage.outputTokens,
 * which leave cache reads and writes in their own fields. `perSecond` is the turn's output tokens
 * over the time its runs actually spent generating, so it is a generation rate, not a wall rate.
 */
export function turnTokens(modelRuns: readonly TokenRun[]): TurnTokens | undefined {
  let input = 0;
  let output = 0;
  let generatingMs = 0;
  let seen = false;
  for (const run of modelRuns) {
    if (!run.usage) continue;
    seen = true;
    input += run.usage.inputTokens ?? 0;
    output += run.usage.outputTokens ?? 0;
    const start = run.startedAt ? Date.parse(run.startedAt) : NaN;
    const end = run.endedAt ? Date.parse(run.endedAt) : NaN;
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) generatingMs += end - start;
  }
  if (!seen) return undefined;
  return {
    input,
    output,
    ...(output > 0 && generatingMs > 0 && { perSecond: Math.round((output / generatingMs) * 1000) }),
  };
}

/**
 * The token part of the collapsed row, or undefined when eve reported no usage. Mid-turn the counts
 * are the calls that have finished so far, so they say so; the final line does not.
 */
export function tokenText(tokens: TurnTokens | undefined, options: { live?: boolean } = {}): string | undefined {
  if (!tokens) return undefined;
  const parts = [`${compact(tokens.input)} in`, `${compact(tokens.output)} out${options.live ? " so far" : ""}`];
  if (tokens.perSecond !== undefined) parts.push(`${compact(tokens.perSecond)} tok/s`);
  return parts.join(" / ");
}

/** The collapsed row's text: what the plan block is titled, and what plan_update rewrites. */
export function planTitle(
  steps: readonly Step[],
  timing: { ms: number; running: boolean; failed: boolean },
  tokens?: TurnTokens,
): string {
  const took = durationText(timing.ms);
  const count = `${steps.length} ${steps.length === 1 ? "step" : "steps"}`;
  const head = timing.running
    ? `${count} · working · ${took}`
    : timing.failed
      ? `${count} · failed after ${took}`
      : `${count} · done in ${took}`;
  const spent = tokenText(tokens, { live: timing.running });
  return clip(spent ? `${head} · ${spent}` : head, MAX_TITLE);
}

/** A row below the collapsed row: a step, in the shape task_update chunks and task_card blocks share. */
export type StepChunk =
  | { type: "plan_update"; title: string }
  | { type: "task_update"; id: string; title: string; status: "in_progress" | "complete" | "error"; details?: string; output?: string };

/**
 * A row's status in a list that is no longer live. Slack sets any task still pending or in_progress to
 * `error` when a stream stops, and one `error` row reddens the whole plan (the warning triangle on a
 * message that posted fine), so a stopped stream settles every row that is not a real failure. While
 * the list is live the rows stay as they are, because that is the work actually in flight.
 */
function shownStatus(status: StepStatus, running: boolean): StepStatus {
  return !running && status !== "error" ? "complete" : status;
}

/**
 * One row as Slack takes it in a chunk: fitted to MAX_CHUNK, title first because it names the step,
 * then details, then output, which keeps both ends so the last line of a long result survives. The
 * chunk's own keys and id are measured too, and the character or two that JSON escaping adds are
 * given back from the output last, so what leaves here always fits.
 */
function rowChunk(step: Step, status: StepStatus): StepChunk {
  const shown = status === "pending" ? "in_progress" : status;
  const build = (title: string, details: string, output: string): StepChunk => ({
    type: "task_update",
    id: step.id,
    title,
    status: shown,
    ...(details && { details }),
    ...(output && { output }),
  });
  // The room is what the chunk's own keys and id leave: measured with the fields this row will
  // actually carry, so a row with no result isn't charged for an output key it never sends.
  const scaffolding = JSON.stringify({
    type: "task_update",
    id: step.id,
    title: "",
    status: shown,
    ...(step.details && { details: "" }),
    ...(step.output && { output: "" }),
  }).length;
  const room = Math.max(0, MAX_CHUNK - scaffolding);
  const title = fitHead(step.title, Math.min(MAX_CHUNK_TITLE, room));
  const left = room - title.length;
  const details = step.details ? fitHead(step.details, step.output ? Math.ceil(left / 2) : left) : "";
  let fit = { title, details, output: step.output ? fitBoth(step.output, left - details.length) : "" };
  let chunk = build(fit.title, fit.details, fit.output);
  while (JSON.stringify(chunk).length > MAX_CHUNK && (fit.title || fit.details || fit.output)) {
    if (fit.output) fit = { ...fit, output: fitBoth(fit.output, fit.output.length - 1) };
    else if (fit.details) fit = { ...fit, details: fitHead(fit.details, fit.details.length - 1) };
    else fit = { ...fit, title: fitHead(fit.title, fit.title.length - 1) };
    chunk = build(fit.title, fit.details, fit.output);
  }
  return chunk;
}

/** The live form of the step list: the plan title first, then one task_update per row, which Slack
 * matches to its existing row by id. Chunk rows carry plain strings where blocks carry rich text,
 * and a chunk has no `pending` status, so a queued step shows as in progress.
 */
export function planChunks(
  steps: readonly Step[],
  timing: { ms: number; running: boolean; failed: boolean },
  tokens?: TurnTokens,
): StepChunk[] {
  const chunks: StepChunk[] = [{ type: "plan_update", title: planTitle(steps, timing, tokens) }];
  for (const step of steps.slice(-MAX_ROWS)) {
    chunks.push(rowChunk(step, shownStatus(step.status, timing.running)));
  }
  return chunks;
}

/** True when a turn did anything worth a step list: a plain model-plus-reply turn shows nothing. */
export function hasStepRows(steps: readonly Step[]): boolean {
  return steps.some((step) => step.id !== "model" && step.id !== "reply");
}

export function planMessage(
  steps: readonly Step[],
  timing: { ms: number; running: boolean; failed: boolean },
  tokens?: TurnTokens,
): { text: string; blocks: BlockKitBlock[] } {
  const title = planTitle(steps, timing, tokens);
  const shown = steps.slice(-MAX_ROWS);
  const tasks: Record<string, unknown>[] = shown.map((step) => {
    const task: Record<string, unknown> = {
      type: "task_card",
      task_id: step.id,
      title: flatten(step.title),
      status: shownStatus(step.status, timing.running),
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

/**
 * A turn's model runs, or none when the projection can't be read. A usage read is never allowed to
 * take the row with it: a failed one leaves the steps visible and just drops the numbers.
 */
export function turnRuns(view: SessionView, turnId: string): readonly RunObservation[] {
  try {
    return runs(view, { turnId });
  } catch (error) {
    console.warn("[steps] couldn't read this turn's model runs; leaving its numbers off the row", error);
    return [];
  }
}

/** Reasoning still streaming: the session view only holds a part once it completes, so the channel keeps it. */
export interface Thinking {
  partId: string;
  text: string;
}

/** The steps for one turn, read off the session view: its calls, latest model, and reasoning. */
export function collectSteps(view: SessionView, turnId: string, thinking?: Thinking): Step[] {
  const turnObs = turn(view, turnId);
  const thoughts: Thought[] = parts(view, { turnId, kind: "reasoning" }).flatMap((part) =>
    typeof part.value === "string" ? [{ id: part.partId, text: part.value, startedAt: part.startedAt }] : [],
  );
  if (thinking && !thoughts.some((thought) => thought.id === thinking.partId)) {
    thoughts.push({ id: thinking.partId, text: thinking.text, live: true });
  }
  return buildSteps({
    calls: calls(view, { turnId }),
    modelId: turnRuns(view, turnId).at(-1)?.modelId,
    thoughts,
    replyStarted: reply(view, turnId).length > 0,
    settled: turnObs?.status === "settled",
    failed: turnObs?.outcome === "failed",
  });
}

/** A turn's steps, timing and tokens in one go: what the reply stream and its final blocks need. */
export function turnPlan(
  view: SessionView,
  turnId: string,
  options: { final?: boolean; thinking?: Thinking } = {},
): { steps: Step[]; timing: { ms: number; running: boolean; failed: boolean }; tokens?: TurnTokens } | undefined {
  const steps = collectSteps(view, turnId, options.thinking);
  if (!hasStepRows(steps)) return undefined;
  const turnObs = turn(view, turnId);
  const startedAt = turnObs?.startedAt ? Date.parse(turnObs.startedAt) : NaN;
  const endedAt = turnObs?.endedAt ? Date.parse(turnObs.endedAt) : NaN;
  const end = Number.isFinite(endedAt) ? endedAt : Date.now();
  const ms = Number.isFinite(startedAt) ? Math.max(0, end - startedAt) : 0;
  return {
    steps,
    // The reply streams its last text before the turn settles, and the message stops being live
    // there, so a final render always reads as done: it is the line people keep.
    timing: {
      ms,
      running: options.final ? false : turnObs?.status !== "settled",
      failed: turnObs?.outcome === "failed",
    },
    // Mid-turn this is every call that has finished so far, which is exactly what the live row
    // should show; at the end it is the turn's total, the same numbers the finished row has today.
    tokens: turnTokens(turnRuns(view, turnId)),
  };
}

export function stepsEnabled(): boolean {
  const setting = process.env.B_STEPS_CARD?.trim().toLowerCase();
  return setting !== "0" && setting !== "off";
}
