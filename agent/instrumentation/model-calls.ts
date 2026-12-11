import { defineInstrumentation } from "eve/instrumentation";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

// One runtime log line per model call, so b can find its own calls with get_runtime_logs
// (query "model_call") and look up exact speed with model_timing. Spans carry the actual
// prompts and model responses too (recordInputs/recordOutputs): the owner asked for
// full-fidelity tracing (2026-12-09) — their infra, their data, nothing redacted.
export default defineInstrumentation({
  tracePolicy: () => ({ emit: true, recordInputs: true, recordOutputs: true }),
  events: {
    "model.call.started": (event, ctx) => {
      ctx.state.set({ model: event.model.modelId, startedAt: Date.now() });
    },
    "model.call.settled": (event, ctx) => {
      const started = ctx.state.get() as { model: string; startedAt: number } | undefined;
      const gateway = (event.outcome === "completed" ? event.providerMetadata?.gateway : undefined) as
        | { generationId?: string; routing?: unknown }
        | undefined;
      // AI Gateway's session-affinity routing, so a cache miss can be told apart from a replica change.
      const rawRouting = isRecord(gateway?.routing) ? gateway.routing : undefined;
      const rawAffinity = isRecord(rawRouting?.affinity) ? rawRouting.affinity : undefined;
      const affinity = rawAffinity
        ? {
            ...(typeof rawAffinity.pinned === "boolean" ? { pinned: rawAffinity.pinned } : {}),
            ...(typeof rawAffinity.pinnedProvider === "string" ? { pinnedProvider: rawAffinity.pinnedProvider } : {}),
          }
        : undefined;
      const routing = rawRouting
        ? {
            ...(typeof rawRouting.clientSessionId === "string" ? { clientSessionId: rawRouting.clientSessionId } : {}),
            ...(typeof rawRouting.clientSessionIdSource === "string"
              ? { clientSessionIdSource: rawRouting.clientSessionIdSource }
              : {}),
            ...(typeof rawRouting.finalProvider === "string" ? { finalProvider: rawRouting.finalProvider } : {}),
            ...(affinity && Object.keys(affinity).length > 0 ? { affinity } : {}),
          }
        : undefined;
      console.log(
        `model_call ${JSON.stringify({
          model: started?.model,
          outcome: event.outcome,
          generationId: gateway?.generationId,
          routing: routing && Object.keys(routing).length > 0 ? routing : undefined,
          durationMs: started ? Date.now() - started.startedAt : undefined,
          inputTokens: event.outcome === "completed" ? event.usage.inputTokens : undefined,
          outputTokens: event.outcome === "completed" ? event.usage.outputTokens : undefined,
          cachedInputTokens:
            event.outcome === "completed" ? event.usage.inputTokenDetails?.cacheReadTokens : undefined,
          finishReason: event.outcome === "completed" ? event.finishReason : undefined,
          session: event.scope.rootSessionId,
          turn: event.scope.turnId,
        })}`,
      );
    },
  },
});
