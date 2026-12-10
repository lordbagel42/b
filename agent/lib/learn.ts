// Learning abilities on its own, like Hermes' and OpenClaw's background skill review: after a turn
// where b worked something out over several tool calls and an MCP call did the job, one quick model
// call reads exactly what ran and decides whether it's a request the owner will make again. If so,
// the calls that did the job become an ability, and next time a do_ tool replays them in one step.
//
// It runs after the reply has gone out, and only for turns that qualify, so it costs a conversation
// nothing. It saves the arguments that actually worked, never a reconstruction of them.

import type { AbilityCall } from "./abilities.js";

type Part = { type?: string; toolCallId?: string; toolName?: string; input?: unknown; output?: { type?: string; value?: unknown } };
type Message = { role: string; content: unknown };

const SERVERS = ["atom", "executor", "github", "observe", "vercel"];
const MODEL = "deepseek/deepseek-v4.1-flash";
// Fewer calls than this, and b didn't have to work it out.
const MIN_TOOL_CALLS = 3;

export type Ran = { name: string; input: unknown; ok: boolean; result: string };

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
      return { name: wrapped?.name ?? p.toolName ?? "", input: wrapped?.input ?? p.input, ok, result: text.slice(0, 1_500) };
    });
}

function asCall(ran: Ran): AbilityCall | null {
  const [server, ...rest] = ran.name.split("__");
  const tool = rest.join("__");
  if (!server || !tool || !SERVERS.includes(server) || !ran.input || typeof ran.input !== "object") return null;
  return { server, tool, input: ran.input as Record<string, unknown> };
}

/** Reviews one finished turn and saves an ability when it found a repeatable one. */
export async function learnFromTurn(turn: { said: string; replied: string; messages: readonly Message[] }, signal?: AbortSignal) {
  const ran = toolCalls(turn.messages);
  // Already fast: the turn used an ability.
  if (ran.length < MIN_TOOL_CALLS || ran.some((r) => r.name.startsWith("do_") || r.name === "ability")) return null;
  const actions = ran.map((r, i) => ({ i, call: asCall(r), r })).filter((a) => a.call && a.r.ok);
  if (!actions.length || !turn.said.trim()) return null;

  const { all, grow, SLUG } = await import("./abilities.js");
  const existing = await all(signal);
  const { generateText, Output } = await import("ai");
  const { z } = await import("zod");
  const { output } = await generateText({
    model: MODEL,
    abortSignal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(20_000)]),
    output: Output.object({
      schema: z.object({
        save: z.boolean(),
        slug: z.string().describe("lowercase-with-dashes, such as strip-light-on"),
        name: z.string().describe("Short name, such as Turn on the strip light in raygen's room"),
        when: z.string().describe("The requests this answers, in the owner's words and likely variants"),
        calls: z.array(z.number().int()).describe("Indexes of the successful calls that did the job, in order"),
        reason: z.string(),
      }),
    }),
    system: `You review one finished turn of b, a personal assistant, and decide whether it should become a saved ability: a fixed sequence of tool calls that b will replay, with no thinking, the next time the owner asks the same thing.

Save only when all of these hold:
- The owner asked for an action they will plausibly ask for again in the same form (turn a light on or off, start a device, run a routine), not a one-off question, research, or a fix.
- Some of the successful calls below did exactly what was asked, with fixed arguments that don't depend on this moment (no timestamps, one-time IDs, or text that changes each time).
- Those calls did no more than asked. If the owner asked for one light and the call hit every light, don't save it.
- No existing ability already does it with the same calls.

Pick only the calls that perform the action, not lookups, searches, or reads that found the way. Leave save false when unsure; most turns shouldn't become abilities. Use an existing slug to replace an ability that's wrong.`,
    prompt: [
      `Owner said: ${turn.said.slice(0, 2_000)}`,
      `b replied: ${turn.replied.slice(0, 1_000)}`,
      "",
      "Calls b made, in order (only connection calls with ok: true can be picked):",
      ...ran.map((r, i) => `[${i}] ${r.name} ok: ${r.ok}${asCall(r) ? "" : " (not a connection call)"}\n  input: ${JSON.stringify(r.input).slice(0, 1_500)}\n  result: ${r.result.slice(0, 600)}`),
      "",
      "Existing abilities:",
      ...(existing.length ? existing.map((a) => `- ${a.slug}: ${a.name}. When: ${a.when}. Calls: ${JSON.stringify(a.run)}`) : ["(none)"]),
    ].join("\n"),
  });

  if (!output?.save || !SLUG.test(output.slug)) return null;
  // Never overwrite a procedure b wrote by hand.
  if (existing.some((a) => a.slug === output.slug && !a.run.length)) return null;
  const picked = output.calls.map((i) => actions.find((a) => a.i === i)).filter((a) => a !== undefined);
  if (!picked.length || picked.length !== output.calls.length) return null;
  const run = picked.map((a) => a.call!);
  return grow(
    {
      slug: output.slug,
      name: output.name,
      when: output.when,
      steps: run.map((call) => ({ do: `Call ${call.server}__${call.tool} with ${JSON.stringify(call.input)}` })),
      run,
      requires: [...new Set(run.map((call) => call.server))],
      check: `Learned on its own from a turn where these calls succeeded (${new Date().toISOString()}): ${picked.map((a) => a.r.result.slice(0, 300)).join(" | ")}`,
    },
    `Learn ability: ${output.name} (${output.reason.slice(0, 120)})`,
  );
}
