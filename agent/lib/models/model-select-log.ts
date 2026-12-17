// Where the model resolver's time goes on a cold instance, logged once per turn as model_select
// (ids and numbers only, no content), and the workload label the pre_model line reports.
import type { DynamicModelContext } from "eve/models";
import { isScheduleAuth } from "eve/schedules";

import { offsetMs, setWorkload } from "./turn-clock.js";

// The resolver runs on every step, but the line is for the turn's first one, the pre-model
// step, so the turns already logged are remembered. Bounded like turn-clock.ts: past the cap
// the set is cleared wholesale rather than pruned.
const MAX_LOGGED_TURNS = 200;
const loggedTurns = new Set<string>();

const PHASES = ["import", "dispatch", "messages", "wrap"] as const;

// Callers the pre_model line reports by name. Any other caller is "other".
const WORKLOADS = ["slack", "whatsapp", "imessage", "sms", "voice", "worker", "worker-report", "routine", "events", "mcp"];

function workload(ctx: DynamicModelContext): string {
  const caller = ctx.session.auth.current;
  if (isScheduleAuth(caller)) return `schedule:${ctx.session.schedule?.definition ?? "unknown"}`;
  const source = String(caller?.attributes.via ?? caller?.authenticator);
  return WORKLOADS.includes(source) ? source : "other";
}

// Call first in the resolver: `ms` in the line counts from here. `at` is the turn's own clock
// when the resolver started, undefined when this instance did not see the turn start.
export function selectTimer(ctx: DynamicModelContext) {
  const t0 = Date.now();
  // One cumulative timestamp per phase. Marking a phase also moves every later one, so a phase
  // this step never reached logs as 0.
  const marks = PHASES.map(() => t0);
  const sessionId = ctx.session.id;
  const turnId = ctx.turn?.id ?? undefined;
  const at = sessionId && turnId ? offsetMs(sessionId, turnId) : undefined;
  if (sessionId && turnId && at !== undefined) setWorkload(sessionId, turnId, workload(ctx));
  return {
    at,
    sessionId,
    turnId,
    mark(phase: (typeof PHASES)[number]) {
      marks.fill(Date.now(), PHASES.indexOf(phase));
    },
    // `offUntil` is passed only when the global off-until gate chose the model.
    log(model: "dispatch" | "deepseek" | "fireworks", offUntil?: number) {
      const key = `${sessionId}:${turnId}`;
      if (loggedTurns.has(key)) return;
      if (loggedTurns.size > MAX_LOGGED_TURNS) loggedTurns.clear();
      loggedTurns.add(key);
      try {
        console.log(
          "model_select " +
            JSON.stringify({
              ...(at !== undefined ? { at } : {}),
              ms: Date.now() - t0,
              import: marks[0] - t0,
              dispatch: marks[1] - marks[0],
              messages: marks[2] - marks[1],
              wrap: marks[3] - marks[2],
              model,
              ...(offUntil !== undefined ? { ultrafast: "off-until", offUntil } : {}),
              session: sessionId,
              turn: turnId,
            }),
        );
      } catch {
        // The turn matters more than the timing line.
      }
    },
  };
}
