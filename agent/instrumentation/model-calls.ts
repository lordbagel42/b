import { defineInstrumentation } from "eve/instrumentation";

// One runtime log line per model call, so b can find its own calls with get_runtime_logs
// (query "model_call") and look up exact speed with model_timing. Spans carry the actual
// prompts and model responses too (recordInputs/recordOutputs): the owner asked for
// full-fidelity tracing (2026-12-09) — his infra, his data, nothing redacted.
export default defineInstrumentation({
  tracePolicy: () => ({ emit: true, recordInputs: true, recordOutputs: true }),
  events: {
    "model.call.started": (event, ctx) => {
      ctx.state.set({ model: event.model.modelId, startedAt: Date.now() });
    },
    "model.call.settled": (event, ctx) => {
      const started = ctx.state.get() as { model: string; startedAt: number } | undefined;
      const gateway = (event.outcome === "completed" ? event.providerMetadata?.gateway : undefined) as
        | { generationId?: string }
        | undefined;
      console.log(
        `model_call ${JSON.stringify({
          model: started?.model,
          outcome: event.outcome,
          generationId: gateway?.generationId,
          durationMs: started ? Date.now() - started.startedAt : undefined,
          inputTokens: event.outcome === "completed" ? event.usage.inputTokens : undefined,
          outputTokens: event.outcome === "completed" ? event.usage.outputTokens : undefined,
          finishReason: event.outcome === "completed" ? event.finishReason : undefined,
          session: event.scope.rootSessionId,
          turn: event.scope.turnId,
        })}`,
      );
    },
  },
});
