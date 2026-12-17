import { defineInstrumentation } from "eve/instrumentation";
import { saveSamples, type Sample } from "../lib/models/performance.js";

// Don't add a database round trip to each step before the first reply. Eve flushes
// before idle. A missed start still counts toward outcomes, never as zero latency.
const pending: Sample[] = [];
function record(
  kind: Sample["kind"],
  event: { idempotencyKey: string; outcome: string },
  start: unknown,
  scope?: { sessionId: string; turnId?: string | null },
  label?: string,
) {
  const at = Date.now();
  const ms = typeof start === "number" && start <= at ? at - start : null;
  const turnKey = scope?.turnId ? JSON.stringify([scope.sessionId, scope.turnId]) : undefined;
  pending.push({ kind, key: event.idempotencyKey, outcome: event.outcome, ms, at, turnKey, label });
  if (pending.length >= 100) return saveSamples(pending.splice(0));
}

export default defineInstrumentation({
  tracePolicy: () => ({ emit: true, recordInputs: false, recordOutputs: false }),
  events: {
    "turn.started": (event, ctx) => ctx.state.set(event.parentLineage ? null : Date.now()),
    "turn.settled"(event, ctx) {
      const start = ctx.state.get();
      if (typeof start === "number") return record("turn", event, start, event);
    },
    "model.call.started": (_, ctx) => ctx.state.set(Date.now()),
    "model.call.settled": (event, ctx) => record("model", event, ctx.state.get(), event.scope),
    "call.requested": (event, ctx) => ctx.state.set(event.capability.kind === "tool" ? { at: Date.now(), name: event.toolName } : null),
    "call.settled"(event, ctx) {
      const start = ctx.state.get() as { at: number; name: string } | null;
      if (start?.at !== undefined) return record("tool", event, start.at, event.scope, start.name);
    },
  },
  flush: () => saveSamples(pending.splice(0)),
});
