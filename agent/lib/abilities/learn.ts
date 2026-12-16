// Learning on its own, like Hermes' and OpenClaw's background skill review. After one of the owner's
// turns, three things can happen, none of which they wait for (the slow ones run from a queue, see
// lib/abilities/learn-queue.ts):
//
//  - The turn did something through a connection without an ability: one quick model call reads
//    exactly what ran and decides whether it's a request they'll make again. If so, the calls that did
//    it become an ability, or widen one with a parameter (on and off become one ability with a
//    {{state}} slot). Saved calls must reproduce, exactly, every call that worked before.
//  - A do_ tool answered them: their words become a phrase that runs it instantly next time.
//  - The turn before ran an ability and now they're correcting it: that phrase stops dispatching and the
//    run counts as a failure, so a second strike retires the ability.

import type { AbilityCall } from "./abilities.js";
import { DEEPSEEK_MODEL_ID } from "../models/models.js";

type Part = { type?: string; toolCallId?: string; toolName?: string; input?: unknown; output?: { type?: string; value?: unknown } };
type Message = { role: string; content: unknown };

const MODEL = DEEPSEEK_MODEL_ID;

export type Ran = { name: string; input: unknown; ok: boolean; result: string; output: unknown };

/** Every tool call in a turn's messages, in order, with its result. eve__tool calls count as the tool they ran. */
export function toolCalls(messages: readonly Message[]): Ran[] {
  const parts = messages.flatMap((m) => (Array.isArray(m.content) ? (m.content as Part[]) : []));
  const results = new Map(parts.filter((p) => p.type === "tool-result").map((p) => [p.toolCallId, p.output]));
  return parts
    .filter((p) => p.type === "tool-call")
    .map((p) => {
      const wrapped = p.toolName === "eve__tool" ? (p.input as { name?: string; input?: unknown }) : undefined;
      const output = results.get(p.toolCallId);
      const text = JSON.stringify(output?.value ?? null) ?? "";
      const ok =
        !!output &&
        !String(output.type).startsWith("error") &&
        !/"isError":true|"ok":false|"status":"(failed|approval-required|input-required|unavailable)"/.test(text);
      const name = wrapped?.name ?? p.toolName ?? "";
      // Only a do_ tool's own output is read again (its slug and args); the rest stays small.
      return {
        name,
        input: wrapped?.input ?? p.input,
        ok,
        result: text.slice(0, 1_500),
        output: name.startsWith("do_") ? output?.value : undefined,
      };
    });
}

async function servers() {
  const { mcpServers } = await import("../mcp-servers.js");
  return Object.keys(mcpServers);
}

function asCall(ran: Ran, known: string[]): AbilityCall | null {
  // b's own home_assistant tool: an action (service) is one request, saved and replayed like a connection call.
  if (ran.name === "home_assistant") {
    const input = ran.input as { action?: unknown; target?: unknown; data?: unknown } | null;
    if (input?.action !== "service" || typeof input.target !== "string") return null;
    try {
      const data = typeof input.data === "string" && input.data.trim() ? JSON.parse(input.data) : {};
      return { server: "home_assistant", tool: "service", input: { target: input.target, data } };
    } catch {
      return null;
    }
  }
  const [server, ...rest] = ran.name.split("__");
  const tool = rest.join("__");
  if (!server || !tool || !known.includes(server) || !ran.input || typeof ran.input !== "object") return null;
  return { server, tool, input: ran.input as Record<string, unknown> };
}

/** The reply b gave, if it's short enough to say again word for word. */
function shortReply(replied: string) {
  const line = replied.trim();
  return line.length <= 80 && !line.includes("\n") ? line : "";
}

/** A finished turn as the learner reads it: what they said, what b said, and every call that ran. */
export type Turn = { said: string; replied: string; ran: Ran[] };

export function turnOf(said: string, replied: string, messages: readonly Message[]): Turn {
  return { said, replied, ran: toolCalls(messages) };
}

// Tool discovery does no work on the owner's behalf. Treat everything else, even
// an unknown or failed call, as part of the request that a shortcut must cover.
function actionsOf(turn: Turn) {
  return turn.ran.map((r, i) => ({ r, i })).filter(({ r }) => r.name !== "eve__search");
}

/** Records the phrase when a do_ tool answered a self-contained command. */
export async function rememberPhrase(turn: Turn) {
  const actions = actionsOf(turn);
  const used = actions[0]?.r;
  if (actions.length !== 1 || !used?.name.startsWith("do_") || !used.ok) return null;
  const out = used.output as { slug?: unknown; args?: unknown; dryRun?: unknown };
  if (typeof out?.slug !== "string" || out.dryRun) return null;
  const { phraseOf, recordPhrase } = await import("./abilities.js");
  const phrase = phraseOf(turn.said);
  if (!phrase) return null;
  // A failed fast-path write must not prevent capture from queueing a correction.
  const saved = await recordPhrase({
    phrase,
    slug: out.slug,
    args: (out.args ?? {}) as Record<string, unknown>,
    reply: shortReply(turn.replied),
  }).catch((error) => console.error("saving an ability phrase failed", error));
  return saved ? phrase : null;
}

function schemaFor(z: typeof import("zod").z) {
  return z.object({
    save: z.boolean(),
    slug: z.string().describe("lowercase-with-dashes, such as strip-light; an existing slug to widen or replace that ability"),
    name: z.string().describe("Short name, such as Switch the strip light in raygen's room"),
    when: z.string().describe("The requests this answers, in the owner's words and likely variants"),
    calls: z.array(z.number().int()).describe("Indexes of the successful calls that did the job, in order"),
    params: z
      .array(
        z.object({
          name: z.string(),
          type: z.enum(["string", "number", "boolean"]),
          enum: z.array(z.string()),
          description: z.string(),
        }),
      )
      .describe("Values that change between uses; [] when the calls are always the same"),
    template: z
      .string()
      .describe(
        "JSON array of {server, tool, input} calls, server and tool copied exactly as listed, with {{param}} slots; must reproduce the chosen calls",
      ),
    args: z.string().describe("JSON object of this turn's param values; {} when there are no params"),
    exampleArgs: z
      .string()
      .describe("When widening: JSON array with the param values for each of the ability's existing examples, in order; [] otherwise"),
    reply: z.string().describe('A few words b says after it works, with {{param}} slots, such as "Lights {{state}}."'),
    selfContained: z.boolean().describe("Whether the owner's words would mean exactly this action whenever they say them"),
    reason: z.string(),
  });
}

const SYSTEM = `You review one finished turn of b, a personal assistant, and decide whether it should become a saved ability: fixed tool calls that b will replay, with no thinking, the next time the owner asks the same thing.

Save only when all of these hold:
- The owner asked for an action they will plausibly ask for again (switch a light, start a device, run a routine), not a one-off question, research, a lookup, or a fix.
- Every call except eve__search directly performed the requested action, with arguments that don't depend on this moment (no timestamps, one-time IDs, or free text).
- Those calls did no more than asked. If they asked for one light and a call hit every light, don't save it.

List all calls except eve__search in order. If any other call was a search or a read to find the way, leave save false.

When an existing ability does a sibling of this action (it turns the strip on, this turned it off), widen it: same slug, a param for what differs (such as state with enum ["On","Off"] filled into a tool name like intent__HassTurn{{state}}), and a template that reproduces this turn's calls and every example the ability already has. When an existing ability already does exactly this, don't save.

Leave save false when unsure; most turns shouldn't become abilities.`;

/** Reviews one finished turn and saves or widens an ability when it found a repeatable one. */
export async function learnFromTurn(turn: Turn, signal?: AbortSignal) {
  const ran = turn.ran;
  // Already an ability: the phrase is what's left to learn.
  if (ran.some((r) => r.name.startsWith("do_") || r.name === "ability") || !turn.said.trim()) return null;
  const known = await servers();
  const actions = actionsOf(turn).map(({ r, i }) => ({ i, call: asCall(r, known), r }));
  if (!actions.length || actions.some(({ r, call }) => !r.ok || !call)) return null;

  const lib = await import("./abilities.js");
  const existing = await lib.all(signal);
  const { generateText, Output } = await import("ai");
  const { z } = await import("zod");
  const { output } = await generateText({
    model: MODEL,
    abortSignal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(30_000)]),
    output: Output.object({ schema: schemaFor(z) }),
    system: SYSTEM,
    prompt: [
      `Owner said: ${turn.said.slice(0, 2_000)}`,
      `b replied: ${turn.replied.slice(0, 1_000)}`,
      "",
      "Calls b made, in order (only connection calls with ok: true can be picked):",
      ...ran.map((r, i) => {
        const call = asCall(r, known);
        return `[${i}] ${r.name} ok: ${r.ok}${call ? ` (server ${call.server}, tool ${call.tool}, input ${JSON.stringify(call.input).slice(0, 1_500)})` : " (not a connection call)"}\n  input: ${JSON.stringify(r.input).slice(0, 1_500)}\n  result: ${r.result.slice(0, 600)}`;
      }),
      "",
      "Existing abilities:",
      ...(existing.length
        ? existing.map(
            (a) =>
              `- ${a.slug}: ${a.name}. When: ${a.when}. Params: ${JSON.stringify(a.params)}. Calls: ${JSON.stringify(a.run)}. Examples: ${JSON.stringify(a.examples)}${a.retired ? ` RETIRED: ${a.retired}` : ""}`,
          )
        : ["(none)"]),
    ].join("\n"),
  });

  if (!output || !lib.SLUG.test(output.slug)) return null;
  const skip = async (why: string) => {
    await lib.decision(output.slug, "skipped", why, { calls: actions.map(({ r }) => r.name) });
    return null;
  };
  if (!output.save) return skip(output.reason);
  const before = existing.find((a) => a.slug === output.slug);
  // Never overwrite a procedure b wrote by hand.
  if (before && (!before.run.length || before.retired)) return skip("Kept an existing manual or disabled ability unchanged");
  if (output.calls.length !== actions.length || actions.some(({ i }, index) => output.calls[index] !== i))
    return skip("The shortcut did not cover every action in order");
  let run: AbilityCall[];
  let args: Record<string, unknown>;
  let earlier: Record<string, unknown>[];
  try {
    run = JSON.parse(output.template);
    args = JSON.parse(output.args);
    earlier = JSON.parse(output.exampleArgs || "[]");
  } catch {
    return null;
  }
  if (!Array.isArray(run) || !args || typeof args !== "object" || !Array.isArray(earlier)) return null;
  const example = { args, calls: actions.map((a) => a.call!) };
  // Without parameters there's nothing to template: save exactly what ran.
  if (!before && !output.params.some((p) => JSON.stringify(run).includes(`{{${p.name}}}`))) {
    run = example.calls;
    args = {};
    example.args = {};
  }
  // Earlier examples keep the calls that really ran; only their arguments are restated for new params.
  const examples = [...(before?.examples ?? []).map((e, i) => ({ ...e, args: { ...e.args, ...earlier[i] } })), example];
  // The template has to give back exactly what ran, this time and every time before.
  if (!examples.every((e) => lib.reproduces(run, e))) {
    return skip("The shortcut did not reproduce every verified call");
  }
  const params = output.params.filter((p) => JSON.stringify(run).includes(`{{${p.name}}}`));
  const grown = await lib.grow(
    {
      slug: output.slug,
      name: output.name,
      when: output.when,
      steps: run.map((call) => ({ do: `Call ${call.server}__${call.tool} with ${JSON.stringify(call.input)}` })),
      run,
      params,
      reply: output.reply,
      examples,
      requires: [...new Set(run.map((call) => call.server))],
      check: `Learned on its own from turns where these calls succeeded; latest ${new Date().toISOString()}: ${actions.map((a) => a.r.result.slice(0, 300)).join(" | ")}`,
    },
    `${before ? "Widen" : "Learn"} ability: ${output.name} (${output.reason.slice(0, 120)})`,
    true,
  );
  await lib.decision(output.slug, before ? "updated" : "learned", output.reason, { calls: actions.map(({ r }) => r.name), args });
  const phrase = output.selfContained ? lib.phraseOf(turn.said) : null;
  const mapping = phrase
    ? {
        phrase,
        slug: output.slug,
        args,
        reply: lib.fill(output.reply, args) || shortReply(turn.replied),
        updated: grown.ability.updated,
        // "turn on lights" learned with state On also answers "turn off lights" with state Off.
        siblings: lib.siblings(phrase, args, params).map((s) => ({ ...s, reply: lib.fill(output.reply, s.args) })),
      }
    : null;
  return { ...grown, mapping };
}

/**
 * The turn before ran an ability; if the owner is now saying it did the wrong thing, stop its phrase
 * and count a failure. Returns what it did, or null when it wasn't a correction.
 */
export async function reviewCorrection(previous: Turn, now: Turn, jobId: string, signal?: AbortSignal) {
  const used = previous.ran.filter((r) => r.name.startsWith("do_") && r.ok);
  const out = used.at(-1)?.output as { slug?: unknown; args?: Record<string, unknown>; revision?: string; dryRun?: unknown } | undefined;
  if (typeof out?.slug !== "string" || out.dryRun || !now.said.trim()) return null;
  const { generateText, Output } = await import("ai");
  const { z } = await import("zod");
  const { output } = await generateText({
    model: MODEL,
    abortSignal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(20_000)]),
    output: Output.object({ schema: z.object({ correction: z.boolean(), why: z.string() }) }),
    system:
      "b, a personal assistant, just ran a saved ability for its owner. Decide whether the owner's next message says that ability did the wrong thing: the wrong device, too much, the wrong setting, or something they didn't ask for. A new request, thanks, or a follow-up is not a correction.",
    prompt: [
      `Owner said: ${previous.said.slice(0, 1_000)}`,
      `b ran ability ${out.slug} with ${JSON.stringify(out.args ?? {})} and replied: ${previous.replied.slice(0, 500)}`,
      `Owner then said: ${now.said.slice(0, 1_000)}`,
    ].join("\n"),
  });
  if (!output?.correction) return null;
  const lib = await import("./abilities.js");
  const phrase = lib.phraseOf(previous.said);
  if (out.revision) {
    const { readFile } = await import("../memory/memory-repo.js");
    const file = await readFile(lib.path(out.slug));
    if (file?.sha !== out.revision) {
      await lib.decision(out.slug, "skipped", "Correction referred to a previous version", { phrase });
      return null;
    }
  }
  const result = await lib.recordRun(out.slug, false, `Owner correction: ${output.why.slice(0, 300)}`, jobId, {
    phrase,
    args: out.args ?? {},
    revision: out.revision,
  });
  return { slug: out.slug, phrase, ...result, why: output.why };
}
