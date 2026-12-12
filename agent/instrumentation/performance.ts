import { defineInstrumentation } from "eve/instrumentation";
import { saveSamples, type Sample } from "../lib/performance.js";

// Don't add a database round trip to each step before the first reply. Eve flushes
// before idle. A missed start still counts toward outcomes, never as zero latency.
const pending: Sample[] = [];
function record(kind: Sample["kind"], event: { idempotencyKey: string; outcome: string }, start: unknown) {
  const at = Date.now();
  const ms = typeof start === "number" && start <= at ? at - start : null;
  pending.push({ kind, key: event.idempotencyKey, outcome: event.outcome, ms, at });
  if (pending.length >= 100) return saveSamples(pending.splice(0));
}

export default defineInstrumentation({
  tracePolicy: () => ({ emit: true, recordInputs: false, recordOutputs: false }),
  events: {
    "turn.started": (event, ctx) => ctx.state.set(event.parentLineage ? null : Date.now()),
    "turn.settled"(event, ctx) {
      const start = ctx.state.get();
      if (typeof start === "number") return record("turn", event, start);
    },
    "model.call.started": (_, ctx) => ctx.state.set(Date.now()),
    "model.call.settled": (event, ctx) => record("model", event, ctx.state.get()),
    "call.requested": (event, ctx) => ctx.state.set(event.capability.kind === "tool" ? Date.now() : null),
    "call.settled"(event, ctx) {
      const start = ctx.state.get();
      if (typeof start === "number") return record("tool", event, start);
    },
  },
  flush: () => saveSamples(pending.splice(0)),
});
