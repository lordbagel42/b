import { defineInstrumentation } from "eve/instrumentation";

// One log line per turn, between the turn starting and its first model call: the gap b's own
// code (dispatch, memory recall, prompt assembly) adds before the model even starts. Measured
// manually at 0.5-3.7s, but until now only derivable by joining Agent Run traces with runtime
// logs. Like memory_recall, this makes it a single log query ("pre_model"). Ids only, no
// content, and a logging failure never breaks a turn.

const MAX_TRACKED_TURNS = 200;
const startedAtByTurn = new Map<string, number>();

const keyOf = (sessionId: string, turnId: string) => `${sessionId}:${turnId}`;

export default defineInstrumentation({
  // This provider emits no content, so there is nothing to record either way.
  tracePolicy: () => ({ emit: true, recordInputs: false, recordOutputs: false }),
  events: {
    "turn.started"(event) {
      try {
        // Losing a measurement is fine; an unbounded map is not. A turn that settles without a
        // model call is deleted below, so this only fires if a settle is ever missed.
        if (startedAtByTurn.size > MAX_TRACKED_TURNS) startedAtByTurn.clear();
        startedAtByTurn.set(keyOf(event.sessionId, event.turnId), Date.now());
      } catch {
        // Nothing to do: the turn matters more than the timing line.
      }
    },
    "model.call.started"(event) {
      try {
        const { sessionId, turnId } = event.scope;
        // Compaction runs outside a turn, so there is no turn start to measure from.
        if (!turnId) return;
        const key = keyOf(sessionId, turnId);
        const startedAt = startedAtByTurn.get(key);
        if (startedAt === undefined) return;
        // Only the first model call of a turn logs; later steps are tool loops, not pre-model time.
        startedAtByTurn.delete(key);
        console.log("pre_model " + JSON.stringify({ ms: Date.now() - startedAt, session: sessionId, turn: turnId }));
      } catch {
        // Nothing to do: the turn matters more than the timing line.
      }
    },
    "turn.settled"(event) {
      try {
        startedAtByTurn.delete(keyOf(event.sessionId, event.turnId));
      } catch {
        // Nothing to do: the turn matters more than the timing line.
      }
    },
  },
});
