import { defineAgent } from "eve";
import { defineDynamic } from "eve/models";
import { isScheduleAuth } from "eve/schedules";

import { warmSoul } from "./instructions/soul.js";
import { memoryMode, warmBge } from "./lib/bge.js";
import { contextBudget } from "./lib/context-budget.js";
import { fireworksCacheProviderOptions } from "./lib/fireworks-cache.js";
import { createUltrafastFallbackModel } from "./lib/model-fallback.js";
import {
  clearDemotion,
  demoteSession,
  getDemotionExpiry,
  noteTtftTrip,
  rememberedUltrafastOn,
  rememberUltrafastSwitch,
  rootSessionId,
  selectModel,
  ultrafastOffUntilFromEnv,
  ultrafastSwitch,
} from "./lib/model-selection.js";
import { isOwner } from "./lib/owner.js";
import { isThanks, prestartQueryEmbedding } from "./lib/recall.js";
import { turnText } from "./lib/said.js";
import { offsetMs, setWorkload } from "./lib/turn-clock.js";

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
//
// At 0.5 every model call still carried up to ~500K tokens, and a long chat turn makes several, so
// sessions ran ~1M prompt tokens per turn into eve's usage limit. lib/context-budget.ts now compacts
// at an absolute measured size (B_CONTEXT_BUDGET_TOKENS, default 128K) before any model call,
// workers' mid-turn calls included; this threshold remains the fallback when the budget is off.
const compaction = { threshold: 0.5 };

// Turns whose model_select timing line has already been logged, so the resolver (which runs
// on every step) logs once per turn, on the first step — the pre-model step. Bounded like
// turn-clock: past 200 entries the set is cleared wholesale rather than pruned.
const MAX_LOGGED_MODEL_SELECT_TURNS = 200;
const modelSelectLoggedTurns = new Set<string>();

// Even its default effort spends a few hundred reasoning tokens on a one-line chat reply, so b
// answers without reasoning until the turn shows it needs some: b called `think`, or the turn
// has grown into multi-step tool work. Background workers always reason: nobody waits on them.
//
// Model choice, per step (see selectModel in lib/model-selection.ts for the full order):
// - Background workers (the early return below) always use DeepSeek (`model`) exactly as before.
// - A global kill switch, `B_ULTRAFAST_OFF_UNTIL` (ISO 8601 or epoch ms), keeps every other
//   conversation on DeepSeek until that instant, then expires by itself with no deploy.
// - Otherwise ultrafast (Fireworks Nexus, behind the TTFT watchdog in lib/model-fallback.ts) is
//   the default for every conversation.
// - The most recent `ultrafast` tool call in the conversation overrides the default:
//   { on: false } keeps this conversation on DeepSeek for the rest of it, and a later
//   { on: true } switches back to ultrafast. An `ultrafast(on: true)` in the same turn clears
//   any fallback demotion immediately; one from an earlier turn does not (it would otherwise
//   re-clear the demotion on every later step, since the last switch stays on:true forever).
// - After the watchdog has actually fallen back to DeepSeek in this conversation, the next
//   steps/turns start directly on DeepSeek for 5 minutes instead of paying the watchdog
//   budget again, then ultrafast is tried again — but only for an `error` fallback (the
//   primary is broken) or a SECOND `ttft` trip inside that window (sustained
//   degradation). A single ttft trip (a one-off cold-prefill stall) does not demote:
//   Fireworks is usually healthy again seconds later. That demotion is best-effort
//   in-process state (see lib/model-selection.ts): serverless instances are not shared,
//   so it may not stick across instances.
// Run data is kept, not deleted when a run ends. Without this, eve derives retention from the
// session's resolved trace policy and requests deletion (`experimental_retention: 0`) whenever the
// policy excludes either content direction. agent/instrumentation/otel.ts now allows both, so the
// derived value would already be the World's default; pinning it here means a later policy change,
// or an eve upgrade that changes the derivation, cannot quietly start deleting transcripts.
export default defineAgent({
  // The board inspector (channels/inspect.ts) reads its page script from @vercel/board's own files
  // at run time, so the package has to ship whole instead of being bundled.
  build: { externalDependencies: ["@vercel/board"] },
  compaction,
  experimental: { compaction: contextBudget, workflow: { retention: "default" } },
  model: defineDynamic(async (ctx) => {
    // Timing only: where this resolver's time goes on a cold instance, logged once per turn as
    // model_select (ids and numbers only, no content). Every timing/logging statement is wrapped
    // so it can never throw or change what is returned, and the selection logic below is
    // untouched and unreordered. Marks are cumulative timestamps; a phase this step never
    // reached keeps the previous mark, so it logs as 0.
    const t0 = Date.now();
    const marks = { import: t0, dispatch: t0, messages: t0, wrap: t0 };
    let sessionId: string | undefined;
    let turnId: string | undefined;
    let at: number | undefined;
    const mark = (phase: keyof typeof marks) => {
      try {
        const now = Date.now();
        if (phase === "import") {
          marks.import = now;
          marks.dispatch = now;
          marks.messages = now;
          marks.wrap = now;
        } else if (phase === "dispatch") {
          marks.dispatch = now;
          marks.messages = now;
          marks.wrap = now;
        } else if (phase === "messages") {
          marks.messages = now;
          marks.wrap = now;
        } else {
          marks.wrap = now;
        }
      } catch {
        // The turn matters more than the timing line.
      }
    };
    try {
      sessionId = ctx.session?.id;
      turnId = ctx.turn?.id ?? undefined;
      at = sessionId && turnId ? offsetMs(sessionId, turnId) : undefined;
      if (sessionId && turnId && at !== undefined) {
        const caller = ctx.session.auth.current;
        const source = String(caller?.attributes.via ?? caller?.authenticator);
        const workload = isScheduleAuth(caller)
          ? `schedule:${ctx.session.schedule?.definition ?? "unknown"}`
          : ["slack", "whatsapp", "imessage", "sms", "voice", "worker", "worker-report", "routine", "events", "mcp"].includes(source)
            ? source
            : "other";
        setWorkload(sessionId, turnId, workload);
      }
    } catch {
      // The turn matters more than the timing line.
    }
    const logSelect = (selected: string, offUntilGate?: { ultrafast: "off-until"; offUntil: number }) => {
      try {
        const key = `${sessionId}:${turnId}`;
        if (modelSelectLoggedTurns.has(key)) return;
        if (modelSelectLoggedTurns.size > MAX_LOGGED_MODEL_SELECT_TURNS) modelSelectLoggedTurns.clear();
        modelSelectLoggedTurns.add(key);
        console.log(
          "model_select " +
            JSON.stringify({
              ...(at !== undefined ? { at } : {}),
              ms: Date.now() - t0,
              import: marks.import - t0,
              dispatch: marks.dispatch - marks.import,
              messages: marks.messages - marks.dispatch,
              wrap: marks.wrap - marks.messages,
              model: selected,
              ...(offUntilGate ? { ultrafast: offUntilGate.ultrafast, offUntil: offUntilGate.offUntil } : {}),
              session: sessionId,
              turn: turnId,
            }),
        );
      } catch {
        // The turn matters more than the timing line.
      }
    };
    // A command they've said before, word for word, runs its ability with no model call (lib/dispatch.ts).
    const { dispatchModel } = await import("./lib/dispatch.js");
    mark("import");
    const dispatched = await dispatchModel(ctx);
    mark("dispatch");
    if (dispatched) {
      logSelect("dispatch");
      // Dynamic models outside Gateway's catalog must declare their window, even mockModel.
      return { model: dispatched, modelContextWindowTokens: 1_000_000 };
    }
    if (ctx.session.auth.current?.attributes.via === "worker") {
      logSelect("deepseek");
      return { model, reasoning: "provider-default" };
    }
    // SOUL.md is one GitHub read behind a 5-minute cache, and the instruction that uses it is built
    // later in the turn. Kicking a cold read here, a few ms in, lets it overlap recall instead of
    // landing in the gap before the first model call (a trace shows a 187 ms read at +1.9 s, after
    // recall was done). A warm turn returns the cached text and makes no request at all.
    void warmSoul().catch(() => undefined);
    // The turn clock ends at the first model call. Don't re-embed on every tool step.
    const caller = ctx.session.auth.current;
    if (
      at !== undefined &&
      ctx.turn &&
      caller &&
      isOwner(caller) &&
      !["worker-report", "events", "routine"].includes(String(caller.attributes.via))
    ) {
      const said = turnText(ctx.turn.input);
      if (said && !isThanks(said)) {
        const mode = memoryMode(String(caller.attributes.via ?? caller.authenticator));
        warmBge(mode);
        prestartQueryEmbedding(`${ctx.session.id}:${ctx.turn.id}`, said, caller.authenticator === "slack" && !caller.attributes.via);
      }
    }
    const messages = await ctx.messages();
    const toolCalls = (from: typeof messages) =>
      from.flatMap((message) =>
        message.role === "assistant" && Array.isArray(message.content) ? message.content.filter((part) => part.type === "tool-call") : [],
      );
    const turn = toolCalls(messages.slice(messages.map((message) => message.role).lastIndexOf("user") + 1));
    const needsThought = turn.some((call) => call.toolName === "think") || turn.length >= 3;
    const { lastUltrafastOn: historyUltrafastOn, clearsDemotion } = ultrafastSwitch(messages);
    const rootId = rootSessionId(ctx.session);
    if (historyUltrafastOn !== undefined) rememberUltrafastSwitch(rootId, historyUltrafastOn);
    const lastUltrafastOn = historyUltrafastOn ?? rememberedUltrafastOn(rootId);
    if (clearsDemotion) clearDemotion(rootId);
    const offUntil = ultrafastOffUntilFromEnv();
    const decision = selectModel({
      lastUltrafastOn,
      demotedUntil: getDemotionExpiry(rootId),
      offUntil,
    });
    const reasoning = needsThought ? "provider-default" : "none";
    mark("messages");
    if (!decision.ultrafast) {
      logSelect("deepseek", decision.reason === "off-until" && offUntil !== undefined ? { ultrafast: "off-until", offUntil } : undefined);
      return { model, reasoning };
    }
    const providerOptions = fireworksCacheProviderOptions(ctx.session);
    const wrapped = createUltrafastFallbackModel({
      ttftBudgetMs: isScheduleAuth(ctx.session.auth.current) ? null : undefined,
      onFallback: ({ reason, stage, primary, fallback, budgetMs, elapsedMs }) => {
        // Demote on an `error` fallback immediately, and on a `ttft` fallback only
        // when it is the second trip inside the demotion window (noteTtftTrip); a
        // lone ttft stall leaves the session on ultrafast. The clock is Date.now()
        // (epoch ms, the same source demoteSession/getDemotionExpiry use in
        // model-selection.ts) — offsetMs above is a turn-relative offset for the
        // timing line, not an epoch, so it cannot stamp a demotion expiry. One
        // `now` for both calls keeps the pin's expiry identical either way.
        const now = Date.now();
        if (reason === "error" || noteTtftTrip(rootId, now)) demoteSession(rootId, now);
        console.log(`model_fallback ${JSON.stringify({ reason, stage, primary, fallback, session: rootId, budgetMs, elapsedMs })}`);
      },
      // Time to first token per streamed call, for the latency dashboards in Axiom.
      onFirstOutput: ({ model, ms, fellBack }) =>
        console.log(`model_ttft ${JSON.stringify({ model, ms, fellBack, session: sessionId, turn: turnId })}`),
    });
    mark("wrap");
    logSelect("fireworks");
    return {
      model: wrapped,
      modelContextWindowTokens: fireworksContextWindowTokens,
      ...(providerOptions ? { modelOptions: { providerOptions } } : {}),
      reasoning,
    };
  }),
});
