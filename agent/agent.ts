import { defineAgent } from "eve";
import { defineDynamic, type DynamicModelContext } from "eve/models";
import { isScheduleAuth } from "eve/schedules";

import { warmSoul } from "./instructions/soul.js";
import { warmBge } from "./lib/memory/bge.js";
import { contextBudget } from "./lib/models/context-budget.js";
import { fireworksCacheProviderOptions } from "./lib/models/fireworks-cache.js";
import { ultrafastModel } from "./lib/models/model-fallback.js";
import { selectTimer } from "./lib/models/model-select-log.js";
import { decideUltrafast, rootSessionId } from "./lib/models/model-selection.js";
import { DEEPSEEK_MODEL_ID, FIREWORKS_CONTEXT_WINDOW_TOKENS } from "./lib/models/models.js";
import { isOwner } from "./lib/owner.js";
import { isThanks } from "./lib/memory/recall.js";
import { turnText } from "./lib/said.js";

// eve's own compaction, which is the fallback when the budget in lib/models/context-budget.ts is off. That
// budget compacts at an absolute measured size (B_CONTEXT_BUDGET_TOKENS, default 128K) before any
// model call, workers' mid-turn calls included.
//
// A chat is one long-lived session per person, so it grows until something stops it. eve's default
// threshold is 0.9 of the context window, which on a 1M-token model means ~900K before the first
// summary: in practice, never. At 0.5 the session summarizes once it passes ~500K, which keeps
// prefill short and prompt-cache effective while still leaving more context than any single
// conversation needs. The durable record lives in memory notes, not in the raw turns: the dream
// re-reads the transcripts and keeps the notes current, so compacting away the oldest turns loses
// nothing that mattered.
const compaction = { threshold: 0.5 };

// Starts two things a chat turn needs later, so they load while the turn is set up. Neither is awaited.
function warm(ctx: DynamicModelContext, firstStep: boolean) {
  // SOUL.md is one GitHub read behind a 5-minute cache, and the instruction that uses it is built
  // later in the turn. Left until then, a cold read lands in the gap before the first model call
  // (a trace shows a 187 ms read at +1.9 s, after recall was done). A warm turn returns the cached
  // text and makes no request at all.
  void warmSoul().catch(() => undefined);
  // Starting the local BGE worker now lets it load before recall needs it. Once per turn, not on
  // every tool step.
  const caller = ctx.session.auth.current;
  if (!firstStep || !ctx.turn || !caller || !isOwner(caller)) return;
  if (["worker-report", "events", "routine"].includes(String(caller.attributes.via))) return;
  const said = turnText(ctx.turn.input);
  if (said && !isThanks(said)) warmBge();
}

export default defineAgent({
  // The board inspector (channels/inspect.ts) reads its page script from @vercel/board's own files
  // at run time, so the package has to ship whole instead of being bundled.
  build: { externalDependencies: ["@vercel/board"] },
  compaction,
  experimental: {
    compaction: contextBudget,
    // Run data is kept, not deleted when a run ends. Left unset, eve derives retention from the
    // session's resolved trace policy and requests deletion (`experimental_retention: 0`) whenever
    // the policy excludes either content direction. agent/instrumentation/otel.ts allows both, so
    // the derived value would be the World's default anyway; pinning it means a later policy change,
    // or an eve upgrade that changes the derivation, cannot quietly start deleting transcripts.
    workflow: { retention: "default" },
  },
  // Runs before every model call. lib/models/model-selection.ts has the rules for which model a step gets.
  model: defineDynamic(async (ctx) => {
    const timer = selectTimer(ctx);
    // A command they've said before, word for word, runs its ability with no model call (lib/abilities/dispatch.ts).
    const { dispatchModel } = await import("./lib/abilities/dispatch.js");
    timer.mark("import");
    const dispatched = await dispatchModel(ctx);
    timer.mark("dispatch");
    if (dispatched) {
      timer.log("dispatch");
      // Dynamic models outside Gateway's catalog must declare their window, even mockModel.
      return { model: dispatched, modelContextWindowTokens: 1_000_000 };
    }
    // Background workers always run DeepSeek and always reason: nobody waits on them.
    if (ctx.session.auth.current?.attributes.via === "worker") {
      timer.log("deepseek");
      return { model: DEEPSEEK_MODEL_ID, reasoning: "provider-default" };
    }
    // The turn clock ends at the first model call, so `at` is set only on a turn's first step.
    warm(ctx, timer.at !== undefined);
    const messages = await ctx.messages();
    const rootId = rootSessionId(ctx.session);
    const { decision, offUntil, needsThought } = decideUltrafast(rootId, messages);
    const reasoning = needsThought ? "provider-default" : "none";
    timer.mark("messages");
    if (!decision.ultrafast) {
      timer.log("deepseek", decision.reason === "off-until" ? offUntil : undefined);
      return { model: DEEPSEEK_MODEL_ID, reasoning };
    }
    const providerOptions = fireworksCacheProviderOptions(ctx.session);
    const model = ultrafastModel({
      rootId,
      sessionId: timer.sessionId,
      turnId: timer.turnId,
      scheduled: isScheduleAuth(ctx.session.auth.current),
    });
    timer.mark("wrap");
    timer.log("fireworks");
    return {
      model,
      modelContextWindowTokens: FIREWORKS_CONTEXT_WINDOW_TOKENS,
      ...(providerOptions ? { modelOptions: { providerOptions } } : {}),
      reasoning,
    };
  }),
});
