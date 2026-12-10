// Turn-start registry shared by the pre-model instrumentation (which logs total pre-model
// time at the first model call) and the model resolver in agent.ts (which logs where its
// own time went, measured from the same start). In-process only: a turn that rolls onto
// another instance simply has no entry here, and callers treat that as "unknown".
//
// Synchronous and never-throwing: losing a measurement is fine, breaking a turn is not.

const MAX_TRACKED_TURNS = 200;
const startedAtByTurn = new Map<string, number>();

const keyOf = (sessionId: string, turnId: string) => `${sessionId}:${turnId}`;

export function beginTurn(sessionId: string, turnId: string): void {
  try {
    // Losing a measurement is fine; an unbounded map is not. A turn that settles without a
    // model call is deleted by its caller, so this only fires if a settle/end is ever missed.
    if (startedAtByTurn.size > MAX_TRACKED_TURNS) startedAtByTurn.clear();
    startedAtByTurn.set(keyOf(sessionId, turnId), Date.now());
  } catch {
    // Nothing to do: the turn matters more than the timing.
  }
}

export function offsetMs(sessionId: string, turnId: string): number | undefined {
  try {
    const startedAt = startedAtByTurn.get(keyOf(sessionId, turnId));
    return startedAt === undefined ? undefined : Date.now() - startedAt;
  } catch {
    return undefined;
  }
}

export function endTurn(sessionId: string, turnId: string): void {
  try {
    startedAtByTurn.delete(keyOf(sessionId, turnId));
  } catch {
    // Nothing to do: the turn matters more than the timing.
  }
}
