import { defineInstrumentation } from "eve/instrumentation";

import { prefetchFiles } from "../lib/memory/memory-repo.js";
import { saveSamples, type Sample } from "../lib/models/performance.js";
import { beginTurn, endTurn, offsetMs, recallOffsets, turnMarks, workloadOf } from "../lib/models/turn-clock.js";

const pending: Sample[] = [];

// One log line per turn, between the turn starting and its first model call: the gap b's own
// code (dispatch, memory recall, prompt assembly) adds before the model even starts. Measured
// manually at 0.5-3.7s, but until now only derivable by joining Agent Run traces with runtime
// logs. Like memory_recall, this makes it a single log query ("pre_model"). Ids only, no
// content, and a logging failure never breaks a turn. The turn start itself lives in
// lib/models/turn-clock.ts so the model resolver can measure from the same instant.

export default defineInstrumentation({
  // This provider emits no content, so there is nothing to record either way.
  tracePolicy: () => ({ emit: true, recordInputs: false, recordOutputs: false }),
  flush: () => saveSamples(pending.splice(0)),
  events: {
    "turn.started"(event) {
      try {
        beginTurn(event.sessionId, event.turnId);
        // The tree listing every turn begins by waiting on, started now rather than ~270 ms later
        // when recall asks for it (memory_recall's `listFiles` is 160-390 ms on its own). Never
        // throws, never awaited, and one per turn: lib/memory/memory-repo.ts does the bookkeeping.
        prefetchFiles(event.turnId);
      } catch {
        // Nothing to do: the turn matters more than the timing line.
      }
    },
    "model.call.started"(event) {
      try {
        const { sessionId, turnId } = event.scope;
        // Compaction runs outside a turn, so there is no turn start to measure from.
        if (!turnId) return;
        const ms = offsetMs(sessionId, turnId);
        if (ms === undefined) return;
        const recall = recallOffsets(sessionId, turnId);
        // Only the first model call of a turn logs; later steps are tool loops, not pre-model time.
        const marks = turnMarks(sessionId, turnId);
        const key = JSON.stringify([sessionId, turnId]);
        const at = Date.now();
        pending.push({ kind: "pre_model", key, label: workloadOf(sessionId, turnId), ms, at, outcome: "completed" });
        if (recall) pending.push({ kind: "recall", key, ms: recall.end - recall.at, at, outcome: "completed" });
        endTurn(sessionId, turnId);
        console.log(
          "pre_model " +
            JSON.stringify({
              ms,
              ...(recall ? { at: recall.at, end: recall.end, after: ms - recall.end } : {}),
              ...(marks ? { marks } : {}),
              session: sessionId,
              turn: turnId,
            }),
        );
      } catch {
        // Nothing to do: the turn matters more than the timing line.
      }
    },
    "turn.settled"(event) {
      try {
        endTurn(event.sessionId, event.turnId);
      } catch {
        // Nothing to do: the turn matters more than the timing line.
      }
    },
  },
});
