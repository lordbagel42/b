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
      const { thoughtLive } = await import("../lib/satellite-live.js");
      const reasoning = event.content.flatMap((part) => (part.type === "reasoning" ? [part.text] : [])).join(" ");
      // Narration written next to a tool call says what the helper is doing too. A call without tool
      // calls is the helper's final reply, which reaches b and the thread anyway.
      const acts = event.content.some((part) => part.type === "tool-call");
      const said = acts ? event.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(" ") : "";
      const text = said.trim() || reasoning.trim();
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
      const output = event.output as { exitCode?: unknown; stdout?: unknown; stderr?: unknown } | string | undefined;
      const exitCode = typeof output === "object" && typeof output?.exitCode === "number" ? output.exitCode : null;
      const failed = event.outcome !== "completed" || (exitCode !== null && exitCode !== 0);
      await toolSettledLive(event.scope.sessionId, event.idempotencyKey, failed, summary(output, exitCode, event.error), exitCode);
    },
  },
});

async function link(event: InstrumentationEvent<"session.started" | "turn.started">) {
  const lineage = event.parentLineage;
  if (lineage?.subagentName !== "satellite") return;
  const { linkSession } = await import("../lib/satellite-live.js");
  await linkSession(lineage.callId, event.sessionId);
}

// eve's own label, as b's sandbox calls show it: "Run nmap -p- 192.168.0.16", "Read /etc/hosts".
function describe(event: InstrumentationEvent<"call.requested">) {
  const label = event.capability.label;
  if (label) return label.replace(/\s+/g, " ");
  const command = (event.input as { command?: unknown } | undefined)?.command;
  return typeof command === "string" ? `Run ${command.replace(/\s+/g, " ")}` : event.toolName.replace(/_/g, " ");
}

// The tail of a command's output: its last three non-empty lines, joined on one line and clipped
// to 300 characters. The exit code rides along separately (toolSettledLive's fifth argument) and
// the card renders it, so it is not repeated here.
function summary(output: unknown, exitCode: number | null, error: unknown) {
  const tail = (text: unknown): string | null => {
    if (typeof text !== "string") return null;
    const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
    if (lines.length === 0) return null;
    const joined = lines.slice(-3).join(" · ");
    if (joined.length <= 300) return joined;
    const suffix = "… (clipped)";
    return `${joined.slice(0, 300 - suffix.length).trimEnd()}${suffix}`;
  };
  if (error) {
    const message = (error as { message?: unknown }).message ?? String(error);
    if (typeof message !== "string") return tail(String(error));
    const flat = message.trim().replace(/\s+/g, " ");
    if (flat.length <= 300) return flat || null;
    const suffix = "… (clipped)";
    return `${flat.slice(0, 300 - suffix.length).trimEnd()}${suffix}`;
  }
  if (typeof output === "string") return tail(output);
  const { stdout, stderr } = (output ?? {}) as { stdout?: unknown; stderr?: unknown };
  return exitCode ? (tail(stderr) ?? tail(stdout)) : (tail(stdout) ?? tail(stderr));
}
