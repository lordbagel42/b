// Instant commands: when the owner says, word for word, a command an ability already answered, b
// runs that ability without asking a model what to do. The turn still goes through eve as usual
// (history, transcripts, the voice channel speaking the reply), but its "model" is a script: first
// it calls do_<slug> with the saved arguments, then it says the saved reply. A failure hands the
// turn back to the real model, which sees the error and recovers.
//
// Only exact phrases dispatch. "Turn on the lights" and "turn off the lights" sit next to each other
// in any embedding, so fuzzy matching would sooner or later flip the wrong switch.

import type { DynamicModelContext } from "eve/models";

import { isOwner } from "../owner.js";
import { turnText } from "../said.js";

type Part = { type?: string; toolCallId?: string; toolName?: string; output?: { type?: string; value?: unknown } };
type Message = { role: string; content: unknown };
type Caller = { authenticator: string; principalId: string; attributes: Record<string, unknown> };

// Owner credentials alone also cover webhooks, workers and unaddressed Slack replies.
function direct(caller: Caller) {
  if (!isOwner(caller)) return false;
  const { via, directCommand } = caller.attributes;
  const addressed = caller.authenticator === "slack" && (!via || via === "voice") && directCommand === "yes";
  return via === "eval" || via === "routine" || addressed;
}

// phraseOf strips punctuation and non-Latin letters, which could erase a quote or negation.
const UNSAFE = /^[>"“‘']|[`\n]|[^\p{ASCII}\p{P}]/u;

/**
 * Whether instant dispatch can fire for this turn: the caller is one dispatch answers (the owner's
 * direct Slack or voice command, an eval, a routine) and the turn's one text (said.ts turnText, or
 * messageText in a memory hook) is one a saved phrase or a routine's replay line can match. The
 * phrase still has to be found. Recall skips a known phrase only when this is true (lib/memory/recall.ts):
 * on every other turn the model answers, and needs its notes.
 */
export function willDispatch(caller: Caller | null | undefined, text: string | null): boolean {
  if (!caller || !text || !direct(caller)) return false;
  // A routine that replays an ability carries its own line, not a phrase (schedules/routines.ts).
  return caller.attributes.via === "routine" || !UNSAFE.test(text);
}

/**
 * willDispatch before the turn has a caller, for recall started ahead (lib/memory/recall-ahead.ts): the
 * channels mark only the owner's voice calls and Slack DMs as direct commands. `text` is said.ts
 * commandText of the words the channel received.
 */
export function mayDispatch(app: string, privately: boolean, text: string | null): boolean {
  return (app === "voice" || (app === "slack" && privately)) && !!text && !UNSAFE.test(text);
}

export async function dispatchModel(ctx: DynamicModelContext) {
  const caller = ctx.session.auth.current;
  if (!ctx.turn || !caller || !direct(caller)) return null;
  const text = turnText(ctx.turn.input);
  // The phone already answered this exact utterance. Keep the exchange in Eve's
  // history without generating a second answer or running a tool.
  const { via, phoneReply, phoneInput, device } = caller.attributes;
  if (via === "voice" && device === "phone" && typeof phoneReply === "string" && typeof phoneInput === "string") {
    if (text === phoneInput) {
      const { mockModel } = await import("eve/evals");
      return mockModel({ modelId: "phone-chat", provider: "b", respond: () => phoneReply });
    }
  }
  if (!text || !willDispatch(caller, text)) return null;
  const hit = await ctx
    .memo(["dispatch", ctx.turn.id], async () => {
      const { findPhrase, phraseOf, decision } = await import("./abilities.js");
      // A routine that replays an ability (schedules/routines.ts). Only a routine's own auth can ask.
      if (caller.attributes.via === "routine") {
        const { ROUTINE_ABILITY_LINE } = await import("../routines/routines.js");
        const line = text.match(ROUTINE_ABILITY_LINE);
        return line ? { phrase: "", slug: line[1]!, args: JSON.parse(line[2]!) as Record<string, unknown>, reply: "" } : null;
      }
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
