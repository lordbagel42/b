import { defineAgent } from "eve";
import { defineDynamic } from "eve/models";

import { fireworksCacheProviderOptions } from "./lib/fireworks-cache.js";
import { createUltrafastFallbackModel } from "./lib/model-fallback.js";
import { clearDemotion, demoteSession, getDemotionExpiry, rootSessionId, selectUltrafast, ultrafastSwitch } from "./lib/model-selection.js";
import { isOwner } from "./lib/owner.js";

// DeepSeek V4.1 Flash reads images too and reasons far less than GLM-5.3-Flash, so replies come back faster.
// It is the non-ultrafast model: what background workers always run, what an explicit
// `ultrafast` opt-out selects, and what the ultrafast watchdog falls back to.
const model = "deepseek/deepseek-v4.1-flash";

// Ultrafast is Fireworks Nexus "auto", set up in the AI Gateway as a private model behind
// the virtual model "fireworks", which falls back to DeepSeek V4.1 Flash. Not in the catalog,
// so eve needs its window; every model Nexus routes to has at least 1M tokens.
const fireworksContextWindowTokens = 1_000_000;

// A chat is one long-lived session per person, so it grows until something stops it. eve's default
// compaction threshold is 0.9 of the context window, which on a 1M-token model means ~900K before
// the first summary — in practice, never. At 0.5 the session summarizes once it passes ~500K,
// which keeps prefill short and prompt-cache effective while still leaving more context than any
// single conversation needs. The durable record lives in memory notes, not in the raw turns: the
// dream re-reads the transcripts and keeps the notes current, so compacting away the oldest turns
// no longer loses anything that mattered.
const compaction = { threshold: 0.5 };

// Even its default effort spends a few hundred reasoning tokens on a one-line chat reply, so b
// answers without reasoning until the turn shows it needs some: b called `think`, or the turn
// has grown into multi-step tool work. Background workers always reason: nobody waits on them.
//
// Model choice, per step (see selectUltrafast in lib/model-selection.ts for the full order):
// - Background workers (the early return below) always use DeepSeek (`model`) exactly as before.
// - Otherwise ultrafast (Fireworks Nexus, behind the TTFT watchdog in lib/model-fallback.ts) is
//   the default — but only for the owner. Guests stay on DeepSeek: ultrafast bills his Fireworks
//   account (the same reason the `ultrafast` tool is owner-only), and nobody asked to start that
//   bill for other Slack users or WhatsApp/iMessage contacts. If he wants it for everyone, that
//   is one line to change: pass `owner: true` unconditionally to selectUltrafast below.
// - The most recent `ultrafast` tool call in the conversation overrides the default:
//   { on: false } keeps this conversation on DeepSeek for the rest of it, and a later
//   { on: true } switches back to ultrafast. An `ultrafast(on: true)` in the same turn clears
//   any fallback demotion immediately; one from an earlier turn does not (it would otherwise
//   re-clear the demotion on every later step, since the last switch stays on:true forever).
// - After the watchdog has actually fallen back to DeepSeek in this conversation, the next
//   steps/turns start directly on DeepSeek for 5 minutes instead of paying the watchdog
//   budget again, then ultrafast is tried again. That demotion applies to the owner too.
//   It is best-effort in-process state (see lib/model-selection.ts): serverless instances
//   are not shared, so it may not stick across instances.
export default defineAgent({
  compaction,
  model: defineDynamic(async (ctx) => {
    // A command he's said before, word for word, runs its ability with no model call (lib/dispatch.ts).
    const { dispatchModel } = await import("./lib/dispatch.js");
    const dispatched = await dispatchModel(ctx);
    if (dispatched) return dispatched;
    if (ctx.session.auth.current?.attributes.via === "worker") return { model, reasoning: "provider-default" };
    const messages = await ctx.messages();
    const toolCalls = (from: typeof messages) =>
      from.flatMap((message) =>
        message.role === "assistant" && Array.isArray(message.content)
          ? message.content.filter((part) => part.type === "tool-call")
          : [],
      );
    const turn = toolCalls(messages.slice(messages.map((message) => message.role).lastIndexOf("user") + 1));
    const needsThought = turn.some((call) => call.toolName === "think") || turn.length >= 3;
    const { lastUltrafastOn, clearsDemotion } = ultrafastSwitch(messages);
    const rootId = rootSessionId(ctx.session);
    if (clearsDemotion) clearDemotion(rootId);
    const ultrafast = selectUltrafast({
      owner: isOwner(ctx.session.auth.current),
      lastUltrafastOn,
      demotedUntil: getDemotionExpiry(rootId),
    });
    const reasoning = needsThought ? "provider-default" : "none";
    if (!ultrafast) return { model, reasoning };
    const providerOptions = fireworksCacheProviderOptions(ctx.session);
    const wrapped = createUltrafastFallbackModel({
      onFallback: ({ reason, stage, primary, fallback, budgetMs, elapsedMs }) => {
        demoteSession(rootId);
        console.log(
          `model_fallback ${JSON.stringify({ reason, stage, primary, fallback, session: rootId, budgetMs, elapsedMs })}`,
        );
      },
    });
    return {
      model: wrapped,
      modelContextWindowTokens: fireworksContextWindowTokens,
      ...(providerOptions ? { modelOptions: { providerOptions } } : {}),
      reasoning,
    };
  }),
});
