import { defineInstrumentation, type InstrumentationEvent } from "eve/instrumentation";

// Record tool events only. The helper's model content never enters the activity log.
export default defineInstrumentation({
  tracePolicy: () => ({ emit: true, recordInputs: true, recordOutputs: true }),
  events: {
    "session.started": (event) => link(event),
    "turn.started": (event) => link(event),
    "call.requested": async (event) => {
      if (event.scope.sessionId === event.scope.rootSessionId) return;
      if (event.capability.hidden || event.capability.kind === "control") return;
      const { toolStartedLive } = await import("../lib/satellites/satellite-live.js");
      // A call's requested and settled events share this key.
      await toolStartedLive(event.scope.sessionId, event.idempotencyKey, event.toolName, event.input);
    },
    "call.settled": async (event) => {
      if (event.scope.sessionId === event.scope.rootSessionId) return;
      const { toolSettledLive } = await import("../lib/satellites/satellite-live.js");
      await toolSettledLive(event.scope.sessionId, event.idempotencyKey, event.outcome, event.output, event.error);
    },
  },
});

async function link(event: InstrumentationEvent<"session.started" | "turn.started">) {
  const lineage = event.parentLineage;
  if (lineage?.subagentName !== "satellite") return;
  const { linkSession } = await import("../lib/satellites/satellite-live.js");
  await linkSession(lineage.callId, event.sessionId);
}
