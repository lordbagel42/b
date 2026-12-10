import { defineInstrumentation } from "eve/instrumentation";

import { logMessage } from "../lib/messages.js";

// Feeds the mission log's conversation view: every message a person sends b, and every line b says
// back. Done here rather than in each channel adapter because instrumentation already sees all of
// them, and because a log must never be able to break a message on its way through.

/** Pulls readable text out of an adapter's message payload without assuming its shape. */
function textOf(value: unknown, depth = 0): string {
  if (depth > 4 || value == null) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((v) => textOf(v, depth + 1)).filter(Boolean).join(" ");
  if (typeof value !== "object") return "";
  const o = value as Record<string, unknown>;
  // Adapters put the words in different places; these cover the ones b actually uses.
  for (const key of ["text", "markdown", "body", "content", "message", "value"]) {
    if (key in o) {
      const found = textOf(o[key], depth + 1);
      if (found.trim()) return found;
    }
  }
  return "";
}

/** The parts of a model reply that a person would actually read. */
function said(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part) =>
      part && typeof part === "object" && (part as any).type === "text" ? [String((part as any).text ?? "")] : [],
    )
    .join(" ")
    .trim();
}

export default defineInstrumentation({
  // Instrumentation has to be attached to see events at all.
  tracePolicy: () => ({ emit: true, recordInputs: true, recordOutputs: true }),
  events: {
    // A person said something to b, on any channel.
    async "delivery.consumed"(event) {
      // Helper sessions talk to b, not to its owner, and their chatter belongs in Slack, not here.
      if (event.sessionId !== event.rootSessionId) return;
      const delivery = (event.delivery ?? {}) as { channelName?: string; channelKind?: string };
      const channel = String(delivery.channelName ?? delivery.channelKind ?? "message");
      const text = textOf(event.input?.message).trim();
      if (!text) return;
      await logMessage({ dir: "in", channel, text });
    },

    // b said something back.
    async "model.call.settled"(event) {
      if (event.scope.sessionId !== event.scope.rootSessionId) return;
      if (event.outcome !== "completed") return;
      const text = said((event as any).content);
      if (!text) return;
      await logMessage({ dir: "out", channel: "reply", text });
    },
  },
});
