import { textCompaction, type CompactionStrategy } from "eve/experimental/compaction";

import { DEEPSEEK_MODEL_ID } from "./models.js";

// Every chat is one session per person (a Slack DM routes by channel, WhatsApp by address) and a
// worker is one long turn, so nothing ever ends the context; only compaction shrinks it. With
// `compaction.threshold` a fraction of a 1M-token window, every model call carried up to ~500K
// tokens. This compacts on the measured size of the next request (eve's `ctx.tokens`: the provider's
// count for the last call plus what joined since) against an absolute budget instead.
//
// B_CONTEXT_BUDGET_TOKENS overrides the default below; "0" or "off" hands back to eve's own
// fraction-of-window compaction. eve keeps the last 10 messages word for word and summarizes the
// rest, and the session, its address, approvals, and reply threads stay exactly as they were.
export const DEFAULT_CONTEXT_BUDGET_TOKENS = 128_000;

export function contextBudgetFromEnv(raw = process.env.B_CONTEXT_BUDGET_TOKENS): number | null {
  if (raw === undefined || raw.trim() === "") return DEFAULT_CONTEXT_BUDGET_TOKENS;
  if (/^(0|off|false)$/i.test(raw.trim())) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 20_000 ? Math.floor(n) : DEFAULT_CONTEXT_BUDGET_TOKENS;
}

// The summary is written by DeepSeek V4.1 Flash, which the Token Pass covers, instead of whatever
// model the turn is on (ultrafast would bill Fireworks for it). B_COMPACTION_MODEL sets it
// (default DEFAULT_COMPACTION_MODEL); "off" or "" omits the option, so eve picks the turn's model.
export const DEFAULT_COMPACTION_MODEL = DEEPSEEK_MODEL_ID;

export function compactionModelFromEnv(raw = process.env.B_COMPACTION_MODEL): string | undefined {
  if (raw === undefined) return DEFAULT_COMPACTION_MODEL;
  const model = raw.trim();
  return model === "" || /^off$/i.test(model) ? undefined : model;
}

// eve's text compaction compacts at `threshold × window` down to `min(threshold, 0.5) × window`, so
// an absolute threshold below half the window would compact back to just under itself and run again
// on the next turn. Presenting the budget as 90% of a window makes it summarize to ~55% of the
// budget, leaving room for several turns before the next summary.
const THRESHOLD = 0.9;

const model = compactionModelFromEnv();
const compact = textCompaction({ threshold: THRESHOLD, ...(model !== undefined ? { model } : {}) });

export const contextBudget: CompactionStrategy = async (ctx, below) => {
  const budget = contextBudgetFromEnv();
  const window = ctx.model.contextWindowTokens;
  // Off, or a fixed prompt so large the budget would summarize every turn: eve's default applies.
  if (budget === null || ctx.fixedTokens > budget * 0.4 || (window !== undefined && budget >= window * THRESHOLD)) return below();
  if (!ctx.requested && !ctx.overflow && ctx.tokens <= budget) return undefined;
  const scaled = new Proxy(ctx, {
    get: (target, key) =>
      key === "model" ? { ...target.model, contextWindowTokens: Math.floor(budget / THRESHOLD) } : Reflect.get(target, key),
  });
  let kept;
  try {
    kept = await compact(scaled);
  } catch (error) {
    // Never fail a turn over the budget: eve's own compaction still guards the real window.
    console.log(
      `context_compact_failed ${JSON.stringify({ session: ctx.session.id, error: String((error as Error)?.message ?? error).slice(0, 300) })}`,
    );
    return below();
  }
  console.log(
    "context_compact " +
      JSON.stringify({
        session: ctx.session.id,
        tokens: ctx.tokens,
        fixed: Math.round(ctx.fixedTokens),
        budget,
        compacted: kept !== undefined,
        requested: ctx.requested,
        overflow: ctx.overflow,
      }),
  );
  return kept;
};
