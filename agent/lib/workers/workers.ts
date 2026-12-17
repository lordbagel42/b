// b's workers: background copies of b, each in its own durable session on the workers channel, so b
// can hand off long jobs and keep talking. Each finished turn becomes a report that goes back to the
// conversation that started the worker (see channels/workers.ts).
import type { SessionAuth } from "eve/context";

import { db as open } from "../db.js";

export type Auth = NonNullable<SessionAuth["current"]>;

const db = () =>
  open(
    "workers",
    `create table if not exists b_worker (
       id text primary key,
       env text not null,
       title text not null,
       task text not null,
       session_id text,
       origin_session text not null,
       origin_auth jsonb not null,
       worker_auth jsonb not null,
       status text not null default 'working',
       reply text,
       created_at timestamptz not null default now(),
       updated_at timestamptz not null default now()
     );
     alter table b_worker add column if not exists command_until timestamptz, add column if not exists command_id text;
     alter table b_worker add column if not exists cancelling boolean not null default false,
       add column if not exists turn_key text, add column if not exists turn_started timestamptz,
       add column if not exists card_thread text, add column if not exists card_ts text,
       add column if not exists card_lease timestamptz, add column if not exists card_synced timestamptz,
       add column if not exists card_notice text, add column if not exists card_group text;
     create table if not exists b_worker_card (
       group_key text not null, env text not null, thread text not null, ts text,
       lease timestamptz, synced timestamptz, primary key (group_key, env));
     create table if not exists b_worker_step (
       worker_id text not null references b_worker(id), turn_key text not null, step_id text not null,
       label text not null, result text, at timestamptz not null default now(), primary key(worker_id,turn_key,step_id));
     alter table b_worker_step add column if not exists thinking text;
     create table if not exists b_worker_input (
       id text primary key, worker_id text not null references b_worker(id), turn_key text not null, guidance text,
       created_at timestamptz not null default now(), completed_at timestamptz);
     create index if not exists b_worker_input_pending on b_worker_input(worker_id,created_at) where completed_at is null;
     create index if not exists b_worker_session on b_worker (session_id);
     create table if not exists b_worker_report (
       worker_id text not null references b_worker (id),
       turn_id text not null,
       status text not null,
       text text not null,
       created_at timestamptz not null default now(),
       lease_until timestamptz,
       delivered_at timestamptz,
       primary key (worker_id, turn_id)
     );`,
  );

// Preview deployments share the database, so each only delivers the workers it started.
const ENV = process.env.VERCEL_ENV ?? "development";
export { db as workerDb, ENV as workerEnv };

export type Worker = {
  id: string;
  title: string;
  task: string;
  sessionId: string | null;
  originSession: string;
  originAuth: Auth;
  workerAuth: Auth;
  status: string;
  reply: string | null;
  createdAt: Date;
  updatedAt: Date;
  turnKey: string | null;
  startedAt: Date;
  cardThread: string | null;
  /** The jobs one Slack turn started, which share one card. Null keeps the card this worker alone owns. */
  cardGroup: string | null;
  cardTs: string | null;
  notice: string | null;
};

export const workerRow = (r: Record<string, unknown>): Worker => ({
  id: r.id as string,
  title: r.title as string,
  task: r.task as string,
  sessionId: r.session_id as string | null,
  originSession: r.origin_session as string,
  originAuth: r.origin_auth as Auth,
  workerAuth: r.worker_auth as Auth,
  status: r.cancelling && (r.command_until as Date) > new Date() ? "cancelling" : (r.status as string),
  reply: r.reply as string | null,
  createdAt: r.created_at as Date,
  updatedAt: r.updated_at as Date,
  turnKey: r.turn_key as string | null,
  startedAt: (r.turn_started ?? r.created_at) as Date,
  cardThread: r.card_thread as string | null,
  cardGroup: r.card_group as string | null,
  cardTs: r.card_ts as string | null,
  notice: r.card_notice as string | null,
});

export async function createWorker(w: {
  id: string;
  title: string;
  task: string;
  originSession: string;
  originAuth: Auth;
  workerAuth: Auth;
  cardThread?: string | null;
  cardGroup?: string | null;
}) {
  await (
    await db()
  ).query(
    `insert into b_worker (id, env, title, task, origin_session, origin_auth, worker_auth, card_thread, card_group)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     on conflict (id) do nothing`,
    [w.id, ENV, w.title, w.task, w.originSession, w.originAuth, w.workerAuth, w.cardThread ?? null, w.cardGroup ?? null],
  );
}

export async function followWorker(id: string, session: string, auth: Auth) {
  return (
    (
      await (
        await db()
      ).query(`update b_worker set origin_session = $2, origin_auth = $3 where id = $1 and env = $4 and status in ('working','waiting')`, [
        id,
        session,
        auth,
        ENV,
      ])
    ).rowCount === 1
  );
}

export async function setSession(id: string, sessionId: string) {
  await (await db()).query(`update b_worker set session_id = $2 where id = $1`, [id, sessionId]);
}

export async function getWorker(id: string): Promise<Worker | null> {
  const r = await (await db()).query(`select * from b_worker where id = $1 and env = $2`, [id, ENV]);
  return r.rows[0] ? workerRow(r.rows[0]) : null;
}

export async function workerBySession(sessionId: string): Promise<Worker | null> {
  const r = await (await db()).query(`select * from b_worker where session_id = $1`, [sessionId]);
  return r.rows[0] ? workerRow(r.rows[0]) : null;
}

/** The newest workers a conversation started, or every conversation's when `originSession` is null. */
export async function listWorkers(originSession: string | null, limit: number): Promise<Worker[]> {
  const r = await (
    await db()
  ).query(`select * from b_worker where env = $1 and ($2::text is null or origin_session = $2) order by updated_at desc limit $3`, [
    ENV,
    originSession,
    limit,
  ]);
  return r.rows.map(workerRow);
}

// turn.settled can queue a stopped report before the cancel receipt resolves. Hold delivery,
// not recording, until we know the outcome. A crashed caller can't hold reports forever.
export async function beginCommand(id: string, cancel: boolean) {
  const token = crypto.randomUUID();
  const result = await (
    await db()
  ).query(
    `update b_worker set command_until = now() + interval '2 minutes', command_id = $2, cancelling = $3, updated_at = now()
     where id = $1 and status <> 'cancelled' and (not $3::boolean or status in ('working', 'waiting'))
       and (command_until is null or command_until < now())`,
    [id, token, cancel],
  );
  return result.rowCount === 1 ? token : null;
}

export async function endCommand(id: string, token: string, applied: boolean) {
  await (
    await db()
  ).query(
    `update b_worker set command_until = null, command_id = null, status = case when $2 then 'cancelled' else status end,
       cancelling = false, updated_at = now() where id = $1 and command_id = $3`,
    [id, applied, token],
  );
}

/** A turn started: it's working again, and its reply so far is empty. */
export async function startTurn(id: string, turn: string, session: string) {
  await (
    await db()
  ).query(
    `update b_worker set status = 'working', reply = null, updated_at = now(), turn_started = now(),
    turn_key = $2, session_id = $3, card_notice = null where id = $1 and status <> 'cancelled' and turn_key is distinct from $2`,
    [id, turn, session],
  );
}

/**
 * Keeps the latest reply text of the running turn; the last one written is the answer. Writing
 * again also means a paused turn has resumed.
 */
export async function noteReply(id: string, text: string) {
  await (
    await db()
  ).query(
    `update b_worker set reply = $2, status = case when status = 'waiting' then 'working' else status end, updated_at = now() where id = $1`,
    [id, text.trim()],
  );
}

/**
 * Records how a turn ended and queues its report in one statement, so a status never changes
 * without its report. Skipped when b cancelled the worker itself (status `cancelled`, set only by
 * the workers tool) and so already knows. Returns whether a report was queued.
 */
export async function finishTurn(id: string, key: string, status: string, text: string) {
  const r = await (
    await db()
  ).query(
    `with w as (update b_worker set status = $3, updated_at = now() where id = $1 and status <> 'cancelled' returning id)
     insert into b_worker_report (worker_id, turn_id, status, text) select id, $2, $3, $4 from w on conflict do nothing`,
    [id, key, status, text],
  );
  return (r.rowCount ?? 0) > 0;
}

// A job whose session died never gets a turn.settled, so nothing ends it: it stays "working", its
// card is rewritten every minute and the inbox lists it forever. A week with no step, reply or
// command is longer than any real job goes quiet.
const STALE = "7 days";

/** Fails the jobs that have shown no activity for a week, each with a report, and returns how many. */
export async function expireStale() {
  const r = await (
    await db()
  ).query(
    `with w as (update b_worker set status = 'failed', updated_at = now()
       where env = $1 and status in ('working', 'waiting') and updated_at < now() - interval '${STALE}' returning id, turn_key)
     insert into b_worker_report (worker_id, turn_id, status, text)
       select id, coalesce(turn_key, 'none') || ':stale', 'failed', 'It showed no activity for ${STALE} and was closed without finishing.' from w
     on conflict do nothing`,
    [ENV],
  );
  return r.rowCount ?? 0;
}

export type Report = { worker: Worker; turnId: string; status: string; text: string; reportedAt: Date };

/**
 * Leases undelivered reports for two minutes, so a crashed delivery is retried and two never race.
 * Workers one conversation started within two minutes of each other are a fan-out: their reports
 * wait until none of them is still working, so the conversation hears about the batch once instead
 * of once per worker (25 separate DMs on 2026-12-15). After 20 minutes a report goes anyway, so a
 * stuck sibling can't hold the rest.
 */
export async function claimReports(limit = 50): Promise<Report[]> {
  const r = await (
    await db()
  ).query(
    `update b_worker_report r set lease_until = now() + interval '2 minutes'
     from b_worker w
     where w.id = r.worker_id and (r.worker_id, r.turn_id) in (
       select q.worker_id, q.turn_id from b_worker_report q join b_worker qw on qw.id = q.worker_id
       where qw.env = $1 and q.delivered_at is null and (q.lease_until is null or q.lease_until < now())
         and (q.status <> 'stopped' or (qw.status <> 'cancelled' and (qw.command_until is null or qw.command_until < now())))
         and (q.created_at < now() - interval '20 minutes' or not exists (
           select 1 from b_worker s where s.env = qw.env and s.origin_session = qw.origin_session and s.id <> qw.id
             and s.status = 'working' and s.created_at between qw.created_at - interval '2 minutes' and qw.created_at + interval '2 minutes'))
       order by q.created_at limit $2
       for update of q skip locked
     )
     returning r.turn_id, r.status as report_status, r.text as report_text, r.created_at as reported_at, w.*`,
    [ENV, limit],
  );
  return r.rows.map((x) => ({
    worker: workerRow(x),
    turnId: x.turn_id as string,
    status: x.report_status as string,
    text: x.report_text as string,
    reportedAt: x.reported_at as Date,
  }));
}

export async function markDelivered(workerId: string, turnId: string) {
  await (await db()).query(`update b_worker_report set delivered_at = now() where worker_id = $1 and turn_id = $2`, [workerId, turnId]);
}
