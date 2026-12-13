// Routines: things the owner asked b to do on a schedule (agent/schedules/routines.ts). Each fire is
// a turn on the routines channel (agent/channels/routine-runs.ts), which posts the reply where the
// routine was made. This file keeps the record: what each routine is and how its runs went.
import { db as open } from "./db.js";

export type Destination = { app: "slack" | "whatsapp" | "imessage" | "sms"; threadId: string } | null;

export type RoutinePayload = {
  when: string;
  task: string;
  ability: string;
  args: Record<string, unknown>;
  quiet: boolean;
  destination: Destination;
};

/** The line an ability routine's turn carries; lib/dispatch.ts replays it with no model call. */
export const ROUTINE_ABILITY = "[replay ability]";
export const ROUTINE_ABILITY_LINE = /^\[replay ability\] ([a-z0-9][a-z0-9-]{0,62}) (\{.*\})$/m;

// After this many failed runs in a row a routine pauses itself and says so.
export const FAILURES_TO_PAUSE = 3;

const tables = () =>
  open(
    "routines",
    `create table if not exists b_routine (display text primary key, payload jsonb not null, updated_at timestamptz not null default now());
     create table if not exists b_routine_run (execution_id text primary key, routine text not null, display text not null,
       started_at timestamptz not null default now(), finished_at timestamptz, ok boolean, note text);
     create index if not exists b_routine_run_routine on b_routine_run (routine, started_at desc);
     create table if not exists b_routine_pause (routine text primary key, execution_id text not null, paused_at timestamptz not null, pending_error text);
     alter table b_routine_pause add column if not exists reason text;
     alter table b_routine_run add column if not exists execution text, add column if not exists delivery text,
       add column if not exists delivery_error text, add column if not exists destination jsonb;
     create table if not exists b_routine_action (request_id text primary key, requested_at timestamptz not null default now());`,
  );

/** New rows use Eve's unique name. Older installations keyed this column by display label. */
export async function remember(display: string, payload: RoutinePayload) {
  await (
    await tables()
  ).query(`insert into b_routine (display, payload) values ($1, $2) on conflict (display) do update set payload = $2, updated_at = now()`, [
    display,
    JSON.stringify(payload),
  ]);
}

/** Records a fire once; a provider retry of the same occurrence is ignored. */
export async function started(executionId: string, routine: string, display: string, destination: Destination) {
  const r = await (
    await tables()
  ).query(`insert into b_routine_run (execution_id, routine, display, destination) values ($1, $2, $3, $4) on conflict do nothing`, [
    executionId,
    routine,
    display,
    JSON.stringify(destination),
  ]);
  return (r.rowCount ?? 0) > 0;
}

export type Delivery = "sent" | "suppressed" | "failed" | "retrying" | "unknown";

export async function finished(
  executionId: string,
  completed: boolean,
  delivery: "sent" | "suppressed" | "failed",
  error?: string,
  deliveryError?: string,
) {
  // Keep the aggregate flag for the circuit breaker and old readers.
  const outcome = completed ? "completed" : "failed";
  const status = delivery === "sent" ? "sent" : delivery === "failed" ? "failed" : "suppressed";
  await (
    await tables()
  ).query(
    `update b_routine_run set finished_at = now(), ok = $2, note = $3,
    execution = '${outcome}', delivery = '${status}', delivery_error = ${deliveryError ? "$4" : "null"}
    where execution_id = $1 and finished_at is null`,
    [
      executionId,
      completed && delivery !== "failed",
      (error || deliveryError)?.slice(0, 1000) || null,
      ...(deliveryError ? [deliveryError.slice(0, 1000)] : []),
    ],
  );
}

// Keep the claim even on a timeout: Eve may have accepted an invoke before the response was lost.
export async function claimAction(key: string) {
  const result = await (await tables()).query(`insert into b_routine_action (request_id) values ($1) on conflict do nothing`, [key]);
  return result.rowCount === 1;
}

export async function retryDelivery(name: string, executionId: string) {
  const pool = await tables();
  const {
    rows: [run],
  } = await pool.query(
    `update b_routine_run set delivery = 'retrying' where routine = $1 and execution_id = $2
       and execution = 'completed' and delivery = 'failed' returning destination, display`,
    [name, executionId],
  );
  if (!run) return { error: "This result isn't available for redelivery." };
  let sending = false;
  try {
    const { get } = await import("@vercel/blob");
    const file = await get(`routines/${run.display}/${executionId}.md`, { access: "private", useCache: false });
    if (file?.statusCode !== 200) throw Error("No saved reply. The task was not rerun.");
    const text = await new Response(file.stream).text();
    const { postRoutine } = await import("./routine-post.js");
    sending = true;
    await postRoutine(run.destination, `*${run.display}*\n${text.trim()}`);
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    await pool.query(`update b_routine_run set delivery = $2, delivery_error = $3 where execution_id = $1`, [
      executionId,
      sending ? "unknown" : "failed",
      error.slice(0, 1000),
    ]);
    return { error };
  }
  await pool.query(`update b_routine_run set delivery = 'sent', delivery_error = null, note = null, ok = true where execution_id = $1`, [
    executionId,
  ]);
  return { redelivered: executionId };
}

// Enabling a schedule doesn't call preparePayload. Keep history, but count only runs since
// the last successful disable, and never run the disabling occurrence on a provider retry.
export async function paused(routine: string, executionId: string, error: string | null) {
  await (
    await tables()
  ).query(
    `insert into b_routine_pause (routine, execution_id, paused_at, pending_error, reason) values ($1, $2, now(), $3, $4)
     on conflict (routine) do update set execution_id = $2, paused_at = now(), pending_error = $3, reason = $4`,
    [routine, executionId, error, error ? `${FAILURES_TO_PAUSE} consecutive failures: ${error}` : "Paused by owner"],
  );
}

export async function pauseNotified(routine: string, executionId: string) {
  await (
    await tables()
  ).query(`update b_routine_pause set pending_error = null where routine = $1 and execution_id = $2`, [routine, executionId]);
}

export async function failingStreak(routine: string, executionId: string) {
  const r = await (
    await tables()
  ).query(
    `select p.execution_id as paused_by, p.pending_error, recent.ok, recent.note from (select $1::text as routine) s
     left join b_routine_pause p using (routine)
     left join lateral (
       select ok, note from b_routine_run where routine = s.routine and finished_at is not null
         and (p.paused_at is null or started_at > p.paused_at) order by started_at desc limit $2
     ) recent on true`,
    [routine, FAILURES_TO_PAUSE],
  );
  const rows = r.rows;
  if (rows[0]?.paused_by === executionId) return { retry: true, error: rows[0].pending_error };
  const failed = rows.length === FAILURES_TO_PAUSE && rows.every((row) => row.ok === false);
  return { error: failed ? rows[0].note || "unknown error" : null };
}

/** Every routine b knows about, with its last few runs. */
export async function overview(display = "") {
  const pool = await tables();
  const routines = await pool.query(
    `select display, payload, updated_at, p.reason from b_routine left join b_routine_pause p on p.routine = display
     where ($1 = '' or display = $1) order by display`,
    [display],
  );
  const runs = await pool.query(
    `select display, execution_id, started_at, finished_at, ok, note, routine, execution, delivery, delivery_error,
       (select reason from b_routine_pause p where p.routine = r.routine) as pause_reason from (
       select *, row_number() over (partition by routine order by started_at desc) as n from b_routine_run where ($1 = '' or display = $1 or routine = $1)
     ) r where n <= 5 order by display, started_at desc`,
    [display],
  );
  const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);
  // Tool results must be plain JSON: pg hands back Date objects.
  return routines.rows.map((row) => ({
    display: row.display as string,
    ...(row.payload as RoutinePayload),
    pauseReason: row.reason as string | null,
    updatedAt: iso(row.updated_at),
    runs: runs.rows
      .filter((run) => run.routine === row.display || run.display === row.display)
      .map((run) => ({
        routine: run.routine as string,
        pauseReason: run.pause_reason as string | null,
        executionId: run.execution_id as string,
        startedAt: iso(run.started_at),
        finishedAt: iso(run.finished_at),
        ok: run.ok as boolean | null,
        execution: (run.execution ??
          (run.ok == null ? "running" : run.ok || run.note?.startsWith("Delivery failed:") ? "completed" : "failed")) as string,
        delivery: (run.delivery ?? "unknown") as Delivery,
        deliveryError: run.delivery_error as string | null,
        error: (run.note as string | null) ?? undefined,
      })),
  }));
}
