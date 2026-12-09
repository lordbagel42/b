import { defineInstrumentation, type InstrumentationEvent } from "eve/instrumentation";

// Feeds each Satellite helper's live log in Slack (see lib/satellite-live.ts) from the helper's own
// session: its reasoning and narration after each model call, and each tool call as it starts and
// ends. Only delegated sessions can be helpers, so b's own session skips the lookup.
export default defineInstrumentation({
  tracePolicy: () => ({ emit: true, recordInputs: true, recordOutputs: true }),
  events: {
    "session.started": (event) => link(event),
    "turn.started": (event) => link(event),
    "model.call.settled": async (event) => {
      if (event.scope.sessionId === event.scope.rootSessionId) return;
      if (event.outcome !== "completed" || !event.content) return;
      const { thoughtLive, thoughtTail, clip } = await import("../lib/satellite-live.js");
      const acts = event.content.some((part) => part.type === "tool-call");
      const reasoning = event.content.flatMap((part) => (part.type === "reasoning" ? [part.text] : [])).join(" ");
      // A call without tool calls is the helper's final reply, which reaches b and the thread anyway.
      const said = acts ? event.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(" ") : "";
      const text = [reasoning.trim() && thoughtTail(reasoning), said.trim() && clip(said, 300)].filter(Boolean).join(" — ");
      if (text) await thoughtLive(event.scope.sessionId, event.idempotencyKey, text);
    },
    "call.requested": async (event) => {
      if (event.scope.sessionId === event.scope.rootSessionId) return;
      if (event.capability.hidden || event.capability.kind === "control") return;
      const { toolStartedLive } = await import("../lib/satellite-live.js");
      // A call's requested and settled events share this key.
      await toolStartedLive(event.scope.sessionId, event.idempotencyKey, describe(event));
    },
    "call.settled": async (event) => {
      if (event.scope.sessionId === event.scope.rootSessionId) return;
      const { toolSettledLive } = await import("../lib/satellite-live.js");
      const output = event.output as { exitCode?: unknown } | undefined;
      const failed = event.outcome !== "completed" || (typeof output?.exitCode === "number" && output.exitCode !== 0);
      await toolSettledLive(event.scope.sessionId, event.idempotencyKey, failed);
    },
  },
});

async function link(event: InstrumentationEvent<"session.started" | "turn.started">) {
  const lineage = event.parentLineage;
  if (lineage?.subagentName !== "satellite") return;
  const { linkSession } = await import("../lib/satellite-live.js");
  await linkSession(lineage.callId, event.sessionId);
}

// A shell command shows as itself; other tools show their label, such as "Read /etc/hosts".
function describe(event: InstrumentationEvent<"call.requested">) {
  const command = (event.input as { command?: unknown } | undefined)?.command;
  if (typeof command !== "string") return event.capability.label ?? event.toolName.replace(/_/g, " ");
  const flat = command.trim().replace(/\s+/g, " ").replace(/`/g, "'");
  return `\`${flat.length > 160 ? `${flat.slice(0, 159)}…` : flat}\``;
}
