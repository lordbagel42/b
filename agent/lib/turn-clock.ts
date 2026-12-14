// Turn-start registry shared by the pre-model instrumentation (which logs total pre-model
// time at the first model call, split around the memory recall window) and the model
// resolver in agent.ts (which logs where its own time went, measured from the same start).
// Each entry carries the turn start plus, when memory recall runs for the turn, its start
// and end marks. In-process only: a turn that rolls onto another instance simply has no
// entry here, and callers treat that as "unknown".
//
// Synchronous and never-throwing: losing a measurement is fine, breaking a turn is not.
//
// The Map lives on globalThis under a fixed key, NOT in a module-level variable: the eve
// bundler emits two separate tree-shaken copies of this module into different chunks (the
// instrumentation chunk keeps beginTurn, the resolver chunk keeps only offsetMs), and a
// module-level Map would then be two different Maps that never see each other's writes.
// Both bundle copies resolve the same globalThis key at module-evaluation time, so they
// share one Map in the same process. Do not "simplify" this back to a module-level Map.

const MAX_TRACKED_TURNS = 200;
// Bounded so the pre_model line stays one short line even if a turn marks a dozen things.
const MAX_MARKS_PER_TURN = 6;

type TurnClock = {
  startedAt: number;
  workload?: string;
  embedding?: { query: string; startedAt: number; promise: Promise<number[]>; phases: Record<string, number> };
  recallStart?: number;
  recallEnd?: number;
  marks?: Record<string, number>;
};

const turnClockByTurn: Map<string, TurnClock> = ((globalThis as { __b_turn_clock__?: Map<string, TurnClock> }).__b_turn_clock__ ??=
  new Map());

const keyOf = (sessionId: string, turnId: string) => `${sessionId}:${turnId}`;

export function activeClock(turn: string) {
  return turnClockByTurn.get(turn);
}

export function setWorkload(sessionId: string, turnId: string, workload: string) {
  const clock = turnClockByTurn.get(keyOf(sessionId, turnId));
  if (clock) clock.workload = workload;
}

export function workloadOf(sessionId: string, turnId: string) {
  return turnClockByTurn.get(keyOf(sessionId, turnId))?.workload;
}

export function beginTurn(sessionId: string, turnId: string): void {
  try {
    // Losing a measurement is fine; an unbounded map is not. A turn that settles without a
    // model call is deleted by its caller, so this only fires if a settle/end is ever missed.
    if (turnClockByTurn.size > MAX_TRACKED_TURNS) turnClockByTurn.clear();
    turnClockByTurn.set(keyOf(sessionId, turnId), { startedAt: Date.now() });
  } catch {
    // Nothing to do: the turn matters more than the timing.
  }
}

export function offsetMs(sessionId: string, turnId: string): number | undefined {
  try {
    const entry = turnClockByTurn.get(keyOf(sessionId, turnId));
    return entry === undefined ? undefined : Date.now() - entry.startedAt;
  } catch {
    return undefined;
  }
}

export function markRecallStart(sessionId: string, turnId: string | undefined): void {
  try {
    if (!turnId) return;
    const entry = turnClockByTurn.get(keyOf(sessionId, turnId));
    if (entry && entry.recallStart === undefined) entry.recallStart = Date.now();
  } catch {
    // Nothing to do: the turn matters more than the timing.
  }
}

export function markRecallEnd(sessionId: string, turnId: string | undefined): void {
  try {
    if (!turnId) return;
    const entry = turnClockByTurn.get(keyOf(sessionId, turnId));
    if (entry && entry.recallEnd === undefined) entry.recallEnd = Date.now();
  } catch {
    // Nothing to do: the turn matters more than the timing.
  }
}

// Names one step of the turn's own work ("soulCold", "atlas"), so the pre_model line can split
// the stretch between recall ending and the first model call instead of leaving it one gap.
// First mark wins for a name; later repeats (tool loops, retries) are noise.
export function mark(sessionId: string | undefined, turnId: string | undefined, name: string): void {
  try {
    if (!sessionId || !turnId) return;
    const entry = turnClockByTurn.get(keyOf(sessionId, turnId));
    if (!entry) return;
    const marks = (entry.marks ??= {});
    if (marks[name] !== undefined) return;
    if (Object.keys(marks).length >= MAX_MARKS_PER_TURN) return;
    marks[name] = Date.now() - entry.startedAt;
  } catch {
    // Nothing to do: the turn matters more than the timing.
  }
}

export function turnMarks(sessionId: string, turnId: string | undefined): Record<string, number> | undefined {
  try {
    if (!turnId) return undefined;
    const marks = turnClockByTurn.get(keyOf(sessionId, turnId))?.marks;
    // A copy, so a caller cannot rewrite the turn's marks by holding the returned object.
    return marks && Object.keys(marks).length ? { ...marks } : undefined;
  } catch {
    return undefined;
  }
}

export function recallOffsets(sessionId: string, turnId: string | undefined): { at: number; end: number } | undefined {
  try {
    if (!turnId) return undefined;
    const entry = turnClockByTurn.get(keyOf(sessionId, turnId));
    if (!entry || entry.recallStart === undefined) return undefined;
    return {
      at: entry.recallStart - entry.startedAt,
      end: (entry.recallEnd ?? Date.now()) - entry.startedAt,
    };
  } catch {
    return undefined;
  }
}

export function endTurn(sessionId: string, turnId: string): void {
  try {
    turnClockByTurn.delete(keyOf(sessionId, turnId));
  } catch {
    // Nothing to do: the turn matters more than the timing.
  }
}
