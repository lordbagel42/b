import { defineAgent } from "eve";
import { defineDynamic } from "eve/models";

import { fireworksCacheProviderOptions } from "./lib/fireworks-cache.js";

// DeepSeek V4.1 Flash reads images too and reasons far less than GLM-5.3-Flash, so replies come back faster.
// It is no longer the default: on 2026-12-10 the owner made ultrafast (Fireworks, below) the default for
// every conversation, and a session only drops back to this model when the `ultrafast` tool says so.
const model = "deepseek/deepseek-v4.1-flash";

// The default model. Fireworks Nexus "auto", set up in the AI Gateway as a private model
// behind the virtual model "fireworks", which falls back to DeepSeek V4.1 Flash. Not in the catalog,
// so eve needs its window; every model Nexus routes to has at least 1M tokens.
const fireworks = { model: "vmc/fireworks", modelContextWindowTokens: 1_000_000 };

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
export default defineAgent({
  compaction,
  model: defineDynamic(async (ctx) => {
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
    const switched = toolCalls(messages).filter((call) => call.toolName === "ultrafast").at(-1);
    // Ultrafast is the default: a conversation runs on Fireworks Nexus unless the most recent
    // `ultrafast` call explicitly turned it off (`on: false`). No call at all also means on. The owner
    // made it the default on 2026-12-10; any session can still switch away from it, and back.
    const ultrafast = (switched?.input as { on?: boolean } | undefined)?.on !== false;
    const providerOptions = ultrafast ? fireworksCacheProviderOptions(ctx.session) : undefined;
    return {
      ...(ultrafast ? fireworks : { model }),
      ...(providerOptions ? { modelOptions: { providerOptions } } : {}),
      reasoning: needsThought ? "provider-default" : "none",
    };
  }),
});
