// Instant commands: when the owner says, word for word, a command an ability already answered, b
// runs that ability without asking a model what to do. The turn still goes through eve as usual
// (history, transcripts, the voice channel speaking the reply), but its "model" is a script: first
// it calls do_<slug> with the saved arguments, then it says the saved reply. A failure hands the
// turn back to the real model, which sees the error and recovers.
//
// Only exact phrases dispatch. "Turn on the lights" and "turn off the lights" sit next to each other
// in any embedding, so fuzzy matching would sooner or later flip the wrong switch.

import type { DynamicModelContext } from "eve/models";

import { isOwner } from "./owner.js";

type Part = { type?: string; toolCallId?: string; toolName?: string; output?: { type?: string; value?: unknown } };
type Message = { role: string; content: unknown };

export async function dispatchModel(ctx: DynamicModelContext) {
  const caller = ctx.session.auth.current;
  if (!ctx.turn || !caller || !isOwner(caller)) return null;
  const { via, directCommand } = caller.attributes;
  // Owner credentials alone also cover webhooks, workers and unaddressed Slack replies.
  const direct = caller.authenticator === "slack" && (!via || via === "voice") && directCommand === "yes";
  if (via !== "eval" && via !== "routine" && !direct) return null;
  const input = ctx.turn.input;
  // The phone already answered this exact utterance. Keep the exchange in Eve's
  // history without generating a second answer or running a tool.
  const { phoneReply, phoneInput, device } = caller.attributes;
  if (via === "voice" && device === "phone" && typeof phoneReply === "string" && typeof phoneInput === "string") {
    const { turnText } = await import("./said.js");
    if (turnText(input) === phoneInput) {
      const { mockModel } = await import("eve/evals");
      return mockModel({ modelId: "phone-chat", provider: "b", respond: () => phoneReply });
    }
  }
  const hit = await ctx
    .memo(["dispatch", ctx.turn.id], async () => {
      const { turnText } = await import("./said.js");
      const { findPhrase, phraseOf, decision } = await import("./abilities.js");
      const text = turnText(input);
      // A routine that replays an ability (schedules/routines.ts). Only a routine's own auth can ask.
      if (caller.attributes.via === "routine") {
        const { ROUTINE_ABILITY_LINE } = await import("./routines.js");
        const line = text?.match(ROUTINE_ABILITY_LINE);
        return line ? { phrase: "", slug: line[1]!, args: JSON.parse(line[2]!) as Record<string, unknown>, reply: "" } : null;
      }
      // phraseOf strips punctuation and non-Latin letters, which could erase a quote or negation.
      if (!text || /^[>"“‘']|[`\n]|[^\p{ASCII}\p{P}]/u.test(text)) return null;
      const phrase = phraseOf(text);
      const mapping = phrase ? await findPhrase(phrase) : null;
      if (mapping && caller.attributes.via !== "eval") {
        await decision(mapping.slug, "dispatch", "Exact shortcut match; bypassed the model", { phrase, args: mapping.args });
      }
      return mapping;
    })
    .catch((error) => (console.error("phrase lookup failed", error), null));
  if (!hit) return null;

  const messages = (await ctx.messages()) as Message[];
  const turn = messages.slice(messages.map((m) => m.role).lastIndexOf("user") + 1);
  const parts = turn.flatMap((m) => (Array.isArray(m.content) ? (m.content as Part[]) : []));
  const calls = parts.filter((p) => p.type === "tool-call");
  const tool = `do_${hit.slug}`.slice(0, 64);
  const { mockModel } = await import("eve/evals");
  if (!calls.length) {
    return mockModel({ modelId: "dispatch", provider: "b", respond: () => ({ toolCalls: [{ name: tool, input: hit.args }] }) });
  }
  const result = parts.find((p) => p.type === "tool-result" && p.toolCallId === calls[0]!.toolCallId);
  const output = result?.output?.type === "json" ? (result.output.value as { ok?: unknown; reply?: unknown }) : undefined;
  if (calls.length === 1 && calls[0]!.toolName === tool && output?.ok === true) {
    const reply = (typeof output.reply === "string" && output.reply) || hit.reply || "Done.";
    return mockModel({ modelId: "dispatch", provider: "b", respond: () => reply });
  }
  // It failed, or the model took over already: the real model handles the rest.
  return null;
}
