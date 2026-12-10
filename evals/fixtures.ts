import { calls } from "eve/events";
import type { ToolStub } from "eve/evals";

// Executor answers like this when a call worked; stubbing it keeps evals from touching his house.
export const houseStubs = [
  {
    id: "executor-call",
    tool: "executor__call",
    outcome: { response: { status: "completed", execution: { ok: true, value: { success: true }, toolCalls: [] }, unavailableApps: [] } },
  },
] satisfies readonly ToolStub[];

// Tools that mean b went looking for what it should already have had.
export const LOOKUPS = ["memory__search_notes", "memory__search_conversations", "memory__read", "eve__search", "executor__search", "atlas"];

export function toolNames(view: Parameters<typeof calls>[0]) {
  return calls(view).map((call) => call.name);
}
