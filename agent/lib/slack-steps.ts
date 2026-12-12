// The live step list b streams into a Slack thread while a turn runs: one row per tool call, moving
// from in_progress to complete or error with the call's short argument summary, one row per stretch
// of thinking, and the reply text itself, all posted through Slack's streaming API
// (chat.startStream / chat.appendStream / chat.stopStream) as chunk objects, the way Slack's own AI
// assistant does it. Slack only streams a thread reply, so a top-level DM reply keeps the older
// post-then-edit path and carries no steps.
//
// Nothing here talks to Slack: the caller passes an `api` function (channels/slack.ts hands it
// eve's raw request escape hatch), so every shape below can be tested without a workspace.
import { hasRealContent } from "./reply-text.js";

export type StepStatus = "pending" | "in_progress" | "complete" | "error";

/** One chunk of a streaming message. Mirrors @slack/types' AnyChunk; kept local because that is a
 * transitive dependency and pnpm does not hoist it into the app's own imports. */
export type Chunk =
  | { type: "markdown_text"; text: string }
  | { type: "task_update"; id: string; title: string; status: StepStatus; details?: string; output?: string };

/** The call a row stands for, as eve describes it: a tool, an agent, a skill or a control. */
export type Capability = { kind: "tool" | "agent" | "skill" | "control"; name: string; label?: string; hidden?: true };

/** One row of the message's step list. */
export type Step = { id: string; title: string; status: StepStatus; details?: string; output?: string };

/** Everything one turn's stream keeps between events. Plain data: eve saves channel state as JSON
 * and rebuilds it at every workflow step, so a class instance would not survive. */
export type Flow = {
  /** The thread the stream replies in, or "" for a DM, where Slack can't stream. */
  threadTs: string;
  /** Whether Slack's streaming API carries this message, or it grows by chat.update instead. */
  native: boolean;
  /** The streamed message, once Slack made one. */
  ts: string | null;
  /** When the current message's stream opened, so it rotates before Slack's ~10 minute expiry. */
  openedAt: number;
  /** Finished text parts in order, and the one still streaming. */
  parts: string[];
  current: string;
  /** The part streaming now, so a later part doesn't continue its text. */
  partId: string;
  /** The thinking part streaming now, kept apart from partId so thinking that arrives mid-answer
   * never makes the answer's own deltas look like somebody else's. */
  thinkingPart: string;
  /** A thinking part's text so far. */
  thinking: string;
  /** How much of body() Slack already has. */
  sent: number;
  steps: Step[];
  /** Calls hidden once a message held its 50 tasks. */
  folded: number;
  /** Chunks Slack hasn't taken yet. */
  pending: Chunk[];
  lastPumpAt: number;
  /** The next message opens with the step list again, after a rotation or a pause. */
  reseed: boolean;
  done: boolean;
  /** Slack refused a call: nothing more streams this turn, and eve posts the reply itself. */
  broken: boolean;
};

/** eve's raw Slack request: resolves to the API's own JSON, never throws on `ok: false`. */
export type Api = (op: string, body: Record<string, unknown>) => Promise<{ ok?: boolean; ts?: string; error?: string; needed?: string; provided?: string }>;

/** Where the stream posts, and the account it posts as. */
export type Target = {
  channel: string;
  api: Api;
  /** Slack requires both when a stream starts outside a DM. */
  recipientUserId?: string;
  recipientTeamId?: string;
};

/** Slack takes 50 tasks in one message, and 12k characters of markdown. */
export const MAX_STEPS = 48;
export const MAX_BODY = 9_000;
export const MAX_REPLY = 11_000;
/** One append a second is what chat.update allows, and plenty for a reader to follow. */
const FLUSH_MS = 1_000;
/** A step changing state is worth showing sooner than that. */
const URGENT_MS = 250;
/** A native stream expires around ten minutes; the SDK that ships with Slack rotates near five. */
const ROTATE_MS = 4 * 60_000;

export function newFlow(input: { threadTs: string; native: boolean }): Flow {
  return {
    threadTs: input.threadTs,
    native: input.native,
    ts: null,
    openedAt: 0,
    parts: [],
    current: "",
    partId: "",
    thinkingPart: "",
    thinking: "",
    sent: 0,
    steps: [],
    folded: 0,
    pending: [],
    lastPumpAt: 0,
    reseed: false,
    done: false,
    broken: false,
  };
}

/** The message's markdown so far: every finished part, then the one streaming. */
export function body(flow: Flow): string {
  return [...flow.parts, flow.current]
    .map((text) => text.trim())
    .filter((text) => text !== "")
    .join("\n\n");
}

/** Whether text is enough to open a message with: Slack builds the push notification from the first
 * thing it sees, so a message opens on a full sentence rather than half a word. */
export function readyToStream(text: string): boolean {
  return hasRealContent(text) && (text.length >= 200 || /[.!?…:]\s|[.!?…:]$|\n/.test(text));
}

export function say(flow: Flow, delta: string): void {
  if (flow.done || flow.broken) return;
  flow.current += delta;
}

/** A new text part starts: whatever the last one said stays in the message. */
export function startPart(flow: Flow, partId: string): void {
  if (flow.current.trim() !== "") flow.parts.push(flow.current);
  flow.current = "";
  flow.partId = partId;
}

/**
 * A stretch of thinking: one row that says so, its details the latest line of it, and the whole of
 * it once it ends.
 */
export function thinkingStep(flow: Flow, partId: string, text: string, done = false): void {
  const id = `t:${partId}`;
  const details = done ? clip(firstLine(text), 160) : tail(text, 160);
  const step: Step = { id, title: done ? "Thought" : "Thinking", status: done ? "complete" : "in_progress", ...(details ? { details } : {}) };
  if (flow.steps.some((known) => known.id === id)) patchStep(flow, id, step);
  else noteStep(flow, step);
}

function firstLine(text: string): string {
  return text.split("\n").find((line) => line.trim() !== "") ?? "";
}

/** The end of the text, which is what a reader following along is looking at. */
function tail(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `…${flat.slice(flat.length - max + 1)}`;
}

/** How much of a thinking part stays in the flow: a row shows its last line, and eve saves channel
 * state as JSON at every workflow step, so an hour of reasoning must not pile up in it. */
const THINKING_KEEP = 1_200;

/**
 * A delta of thinking, and its row. Kept apart from the answer's own part, so reasoning that
 * arrives in the middle of a reply never makes the reply's later deltas look like a new part's (they
 * carry no kind of their own, and would otherwise be dropped).
 */
export function think(flow: Flow, partId: string, delta: string): void {
  if (flow.done || flow.broken) return;
  if (flow.thinkingPart !== partId) {
    flow.thinkingPart = partId;
    flow.thinking = "";
  }
  flow.thinking = (flow.thinking + delta).slice(-THINKING_KEEP);
  thinkingStep(flow, partId, flow.thinking);
}

/** The part finished: its whole value replaces the deltas it streamed with. */
export function finishPart(flow: Flow, value: string): void {
  if (hasRealContent(value)) flow.parts.push(value);
  flow.current = "";
  flow.partId = "";
}

export function stepChunk(step: Step): Chunk {
  return {
    type: "task_update",
    id: step.id,
    title: step.title,
    status: step.status,
    ...(step.details ? { details: step.details } : {}),
    ...(step.output ? { output: step.output } : {}),
  };
}

/** Adds a step, or updates the one with that id. */
export function noteStep(flow: Flow, step: Step): void {
  if (flow.done || flow.broken) return;
  if (flow.steps.some((known) => known.id === step.id)) {
    patchStep(flow, step.id, step);
    return;
  }
  if (flow.steps.length >= MAX_STEPS) {
    flow.folded += 1;
    flow.pending.push({ type: "task_update", id: "folded", title: `${flow.folded} more steps`, status: "in_progress" });
    return;
  }
  flow.steps.push({ ...step });
  flow.pending.push(stepChunk(step));
}

/** Moves one step along. Nothing happens for a call that never got a row. */
export function patchStep(flow: Flow, id: string, patch: Partial<Omit<Step, "id">>): boolean {
  const step = flow.steps.find((known) => known.id === id);
  if (!step) return false;
  Object.assign(step, patch);
  if (!flow.done && !flow.broken) flow.pending.push(stepChunk(step));
  return true;
}

/** A turn that ends with calls still running says so, instead of leaving rows spinning forever. */
export function closeSteps(flow: Flow): void {
  for (const step of flow.steps) {
    if (step.status !== "in_progress" && step.status !== "pending") continue;
    step.status = "error";
    if (!step.output) step.output = "didn't finish";
    flow.pending.push(stepChunk(step));
  }
  if (flow.folded > 0) flow.pending.push({ type: "task_update", id: "folded", title: `${flow.folded} more steps`, status: "error" });
}

/** The reply text reads better than a stream that stops mid-sentence. */
function chunksFor(flow: Flow, unsent: string, seed: boolean): Chunk[] {
  const chunks: Chunk[] = [
    ...(seed ? flow.steps.map(stepChunk) : []),
    ...flow.pending,
    // The text goes last, so the answer always sits under the steps it came from.
    ...(unsent ? [{ type: "markdown_text" as const, text: unsent }] : []),
  ];
  // A row sent twice (a seeded step that moved on before the next message opened) keeps its last
  // state, and its first place in the list.
  const seen = new Map<string, number>();
  return chunks.reduce<Chunk[]>((out, chunk) => {
    if (chunk.type !== "task_update") return [...out, chunk];
    const at = seen.get(chunk.id);
    if (at === undefined) {
      seen.set(chunk.id, out.length);
      return [...out, chunk];
    }
    out[at] = chunk;
    return out;
  }, []);
}

/** Sends one streaming call, and records what Slack now has. Returns whether it landed. */
async function send(flow: Flow, target: Target, op: "chat.startStream" | "chat.appendStream" | "chat.stopStream", now: number, unsent = ""): Promise<boolean> {
  const chunks = chunksFor(flow, unsent, op === "chat.startStream" && flow.reseed);
  try {
    const response = await target.api(op, {
      channel: target.channel,
      ...(op === "chat.startStream" && {
        ...(flow.threadTs ? { thread_ts: flow.threadTs } : {}),
        ...(target.recipientUserId ? { recipient_user_id: target.recipientUserId } : {}),
        ...(target.recipientTeamId ? { recipient_team_id: target.recipientTeamId } : {}),
        // Individual tasks with their own text, which is what a live list of calls wants.
        task_display_mode: "timeline",
      }),
      ...(op !== "chat.startStream" && flow.ts ? { ts: flow.ts } : {}),
      ...(chunks.length > 0 && { chunks }),
    });
    if (response.ok === false) {
      // A missing scope names itself here, so the log says which one to add instead of "invalid_arguments".
      const needs = response.needed ? ` (needs ${response.needed}, has ${response.provided ?? "unknown"})` : "";
      throw new Error(`${op} failed: ${response.error ?? "unknown error"}${needs}`);
    }
    if (op === "chat.startStream") {
      if (!response.ts) throw new Error("chat.startStream returned no ts");
      flow.ts = response.ts;
      flow.openedAt = now;
      flow.reseed = false;
    }
    flow.sent = body(flow).length;
    flow.pending = [];
    flow.lastPumpAt = now;
    return true;
  } catch (error) {
    // This workspace can't stream steps (no assistant features, a rate limit, an expired stream).
    // The turn goes on and eve posts the reply itself, so nothing is lost but the live view.
    flow.broken = true;
    flow.pending = [];
    console.warn(`[slack-steps] ${op} failed; the reply will post without steps`, error);
    return false;
  }
}

/** Posts whatever Slack hasn't seen yet, at most once a second, opening the message when the first
 * step or first full sentence arrives. */
export async function pump(flow: Flow, target: Target, opts: { force?: boolean; now?: number } = {}): Promise<void> {
  if (flow.done || flow.broken || !target.channel) return;
  const now = opts.now ?? Date.now();
  if (!flow.native) return pumpPlain(flow, target, now);
  // Slack expires a stream around ten minutes and takes 12k of markdown, so a long turn switches to
  // a new message, with the step list carried over.
  if (flow.ts && (now - flow.openedAt >= ROTATE_MS || body(flow).length > MAX_BODY)) {
    await send(flow, target, "chat.stopStream", now, body(flow).slice(flow.sent));
    if (!flow.broken) {
      flow.ts = null;
      flow.sent = body(flow).length;
      flow.pending = [];
      flow.reseed = true;
    }
    return;
  }
  const unsent = body(flow).slice(flow.sent);
  if (!flow.ts && flow.pending.length === 0 && !readyToStream(unsent)) return;
  if (flow.ts && flow.pending.length === 0 && unsent === "") return;
  const urgent = flow.pending.some((chunk) => chunk.type === "task_update");
  if (!opts.force && flow.lastPumpAt > 0 && now - flow.lastPumpAt < (urgent ? URGENT_MS : FLUSH_MS)) return;
  await send(flow, target, flow.ts ? "chat.appendStream" : "chat.startStream", now, unsent);
}

/** A DM's reply grows by edit: Slack only streams into a thread. Returns whether a message is up. */
async function pumpPlain(flow: Flow, target: Target, now: number): Promise<void> {
  const text = body(flow);
  if (!flow.ts) {
    if (!readyToStream(text)) return;
    try {
      const response = await target.api("chat.postMessage", { channel: target.channel, markdown_text: text, unfurl_links: false });
      if (response.ok === false || !response.ts) throw new Error(`chat.postMessage failed: ${response.error ?? "no ts"}`);
      flow.ts = response.ts;
      flow.openedAt = now;
      flow.sent = text.length;
      flow.lastPumpAt = now;
    } catch (error) {
      flow.broken = true;
      console.warn("[slack-steps] chat.postMessage failed; the reply will post whole", error);
    }
    return;
  }
  if (text.length === flow.sent || (flow.lastPumpAt > 0 && now - flow.lastPumpAt < FLUSH_MS)) return;
  try {
    await target.api("chat.update", { channel: target.channel, ts: flow.ts, markdown_text: text });
    flow.sent = text.length;
    flow.lastPumpAt = now;
  } catch {
    // Nothing to do: the next tick tries again, and the reply still lands whole at the end.
  }
}

/** Closes the message mid-turn (a pause for an approval, or a rotation) and reopens a fresh one with
 * the step list when work resumes. */
export async function pause(flow: Flow, target: Target, now = Date.now()): Promise<void> {
  if (!flow.ts || flow.done || flow.broken) return;
  await send(flow, target, "chat.stopStream", now, body(flow).slice(flow.sent));
  if (flow.broken) return;
  flow.ts = null;
  flow.sent = body(flow).length;
  flow.pending = [];
  flow.reseed = true;
}

/**
 * Ends the turn's stream with everything it has. Returns whether the reply is in Slack: false means
 * nothing went up and the caller must let eve post it, and true means don't.
 */
export async function finish(flow: Flow, target: Target, now = Date.now()): Promise<boolean> {
  if (flow.done) return false;
  flow.done = true;
  if (!target.channel) return false;
  const text = body(flow);
  if (flow.broken) {
    // The stream broke, but a message may already be up: put the whole answer in it, rather than let
    // eve post the same reply again underneath. markdown_text never travels with text: Slack refuses
    // the pair (markdown_text_conflict).
    if (!flow.ts) return false;
    const patched = await target
      .api("chat.update", { channel: target.channel, ts: flow.ts, markdown_text: text })
      .catch(() => ({ ok: false }));
    return patched.ok !== false;
  }
  // A reply longer than one stream holds goes up whole through eve, as a snippet if it must.
  if (text.length > MAX_REPLY) return false;
  if (!flow.native) {
    if (!flow.ts) return false;
    try {
      const response = await target.api("chat.update", { channel: target.channel, ts: flow.ts, markdown_text: text });
      if (response.ok === false) throw new Error(response.error ?? "unknown error");
      return true;
    } catch {
      await target.api("chat.delete", { channel: target.channel, ts: flow.ts }).catch(() => undefined);
      return false;
    }
  }
  const unsent = body(flow).slice(flow.sent);
  if (!flow.ts && flow.pending.length === 0 && !readyToStream(text)) return false;
  if (!flow.ts) {
    await send(flow, target, "chat.startStream", now, unsent);
    if (!flow.ts) return false;
    return (await send(flow, target, "chat.stopStream", now)) || !flow.broken;
  }
  const stopped = await send(flow, target, "chat.stopStream", now, unsent);
  // A message that is up stays b's reply even if closing it failed: eve posting it again would show
  // the same answer twice.
  return stopped || flow.ts !== null;
}

export function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

/** Keys that hold a secret, never a value worth showing in a thread. */
const SECRET_KEY = /(token|secret|password|passwd|passcode|api[_-]?key|private[_-]?key|credential|authorization|cookie|bearer|otp|one[_-]?time|pin)\b/i;
/** A value that looks like a key even under an innocent name. */
const SECRET_VALUE = /\b(xox[abposr]-|sk-[A-Za-z0-9]{16}|gh[pousr]_[A-Za-z0-9]{16}|eyJ[A-Za-z0-9_-]{20})/;
/** The argument worth naming first, when a call has several. */
const KEY_ARGUMENT = ["query", "q", "url", "command", "path", "task", "prompt", "name", "text", "message", "id"];

/**
 * The short argument summary a step shows under its title: the tool's name and its key argument,
 * with secrets blanked out and long values clipped. Never the whole input: a tool's arguments can
 * hold a file, a page of prose, a credential.
 */
export function describeArgs(name: string, input: unknown, max = 140): string {
  if (input === undefined || input === null || input === "") return name;
  if (typeof input !== "object") return clip(`${name}(${valueText(input)})`, max);
  const entries = Array.isArray(input) ? input.map((item, index) => [String(index), item] as const) : Object.entries(input as Record<string, unknown>);
  if (entries.length === 0) return name;
  const ranked = [...entries].sort(([a], [b]) => rank(a) - rank(b));
  const shown = ranked.slice(0, 2).map(([key, value]) => `${key}: ${SECRET_KEY.test(key) ? "[redacted]" : valueText(value)}`);
  return clip(`${name}(${shown.join(", ")})`, max);
}

function rank(key: string): number {
  const at = KEY_ARGUMENT.indexOf(key);
  return at === -1 ? KEY_ARGUMENT.length : at;
}

function valueText(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value === "string") {
    if (SECRET_VALUE.test(value)) return "[redacted]";
    return JSON.stringify(clip(value, 60));
  }
  if (Array.isArray(value)) return `[${value.length} items]`;
  return "{…}";
}

/** A tool error, short enough for a row. */
export function errorText(error: { message?: string } | undefined): string {
  if (!error?.message) return "failed";
  return clip(error.message, 160);
}
