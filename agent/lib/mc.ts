// The live snapshot behind the mission-control TUI: who is in the fleet, what is on the board, and
// what has actually happened lately. Fleet and activity come from Postgres, and the board from Vercel Board, so the TUI shows real state instead of a timeline typed into a script.

import { db as open } from "./db.js";
import { BoardAccessError, listTasks, recentTasks, type Task } from "./board.js";
import { listSatellites, type Satellite } from "./satellites.js";
import { listReports } from "./reports.js";
import { workerDb, workerEnv } from "./workers.js";

export type FleetMember = {
  name: string;
  status: string;
  hostname: string | null;
  arch: string | null;
  subnets: string[];
  labels: string[];
  /** Last command a helper ran on it, if any. */
  lastCommandAt: string | null;
  lastCommand: string | null;
  lastExit: number | null;
};

export type McEvent = {
  /** Stable key: `<source>:<row id>` so the TUI can dedupe without trusting timestamps. */
  key: string;
  ts: string;
  tag: "CMD" | "TASK" | "BUG" | "MSG" | "FLEET";
  msg: string;
  level: "info" | "warn";
};

export type Snapshot = {
  now: string;
  fleet: FleetMember[];
  tasks: Task[];
  /** Set when the board could not be read; the TUI shows it verbatim in NEXT UP. */
  boardError: string | null;
  events: McEvent[];
};

const cut = (text: string, n = 120) => {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

function member(sat: Satellite): FleetMember {
  return {
    name: sat.name,
    status: sat.status,
    hostname: sat.info?.hostname ?? sat.hostname,
    arch: sat.info?.arch ?? null,
    subnets: sat.info?.subnets ?? [],
    labels: sat.info?.labels ?? [],
    lastCommandAt: null,
    lastCommand: null,
    lastExit: null,
  };
}

/**
 * One query for every satellite's most recent command, so the FLEET panel can show what actually
 * happened on each machine rather than a ping.
 */
async function attachActivity(fleet: FleetMember[]) {
  if (!fleet.length) return fleet;
  const pool = await open(
    "satellites",
    `create table if not exists satellite_activity (
      id bigserial primary key,
      satellite_id text not null,
      call_id text,
      command text not null,
      started_at timestamptz not null default now(),
      finished_at timestamptz,
      exit_code int,
      output_tail text
    );`,
  );
  const { rows } = await pool.query(
    `select distinct on (a.satellite_id) a.satellite_id, a.command, a.started_at, a.exit_code, s.name
       from satellite_activity a join satellite s on s.id = a.satellite_id
      order by a.satellite_id, a.id desc`,
  );
  const byName = new Map(rows.map((r: any) => [r.name, r]));
  return fleet.map((m) => {
    const r = byName.get(m.name) as any;
    if (!r) return m;
    return { ...m, lastCommandAt: r.started_at, lastCommand: cut(r.command, 90), lastExit: r.exit_code };
  });
}

/**
 * Recent real events, newest last: every command a helper ran, every board change, every filed
 * report, and — the point of the mission log — every message b received and every line it said.
 * The conversation is the thing the owner actually wants to watch, so it is part of this feed
 * rather than a separate panel.
 */
async function recentEvents(since: string | null, boardOk: boolean, limit = 60): Promise<McEvent[]> {
  const pool = await open(
    "satellites",
    `create table if not exists satellite_activity (
      id bigserial primary key,
      satellite_id text not null,
      call_id text,
      command text not null,
      started_at timestamptz not null default now(),
      finished_at timestamptz,
      exit_code int,
      output_tail text
    );`,
  );
  // b_message is created by lib/messages.ts the first time something is logged; a cold process may
  // reach this query before that has ever run, so make sure it exists here too.
  await open(
    "messages",
    `create table if not exists b_message (
      id bigserial primary key,
      at timestamptz not null default now(),
      dir text not null,
      channel text not null,
      who text,
      text text not null
    );`,
  );
  const after = since ?? new Date(Date.now() - 30 * 60_000).toISOString();
  const { rows } = await pool.query(
    `with cmd as (
       select 'CMD' as tag, ('a:' || a.id) as key, a.started_at as ts,
              coalesce(s.name, 'satellite') || ' » ' || left(regexp_replace(a.command, '\\s+', ' ', 'g'), 140) as msg,
              a.exit_code
         from satellite_activity a left join satellite s on s.id = a.satellite_id
        where a.started_at > $1
     ), report as (
       select 'BUG' as tag, ('r:' || r.id || ':' || extract(epoch from r.updated_at)::text) as key,
              r.updated_at as ts,
              left(r.title, 110) || ' → ' || r.status as msg,
              null::int as exit_code
         from b_report r
        where r.updated_at > $1
     ), msg as (
       select 'MSG' as tag, ('m:' || m.id) as key, m.at as ts,
              case when m.dir = 'in' then '← ' else '→ ' end
                || coalesce(nullif(m.channel, ''), 'message')
                || case when m.who is null or m.who = '' then '' else ' ' || m.who end
                || ': ' || left(m.text, 180) as msg,
              null::int as exit_code
         from b_message m
        where m.at > $1
     )
     select * from (
       select * from cmd union all select * from report union all select * from msg
     ) e order by ts desc limit $2`,
    [after, limit],
  );
  const [tasks, workers] = await Promise.all([boardOk ? recentTasks(after).catch(() => []) : [], workerEvents(after, limit)]);
  const taskEvents: McEvent[] = tasks.map((t) => ({
    key: `t:${t.id}:${t.updatedAt}`,
    ts: t.updatedAt,
    tag: "TASK",
    msg: `${t.status === "done" ? "✓ " : "board: "}${cut(t.title, 120)}`,
    level: "info",
  }));
  const dbEvents: McEvent[] = rows.map((r: any) => ({
    key: r.key,
    ts: r.ts instanceof Date ? r.ts.toISOString() : String(r.ts),
    tag: r.tag as McEvent["tag"],
    msg: r.msg,
    level: (r.exit_code !== null && r.exit_code !== 0 ? "warn" : "info") as McEvent["level"],
  }));
  return [...dbEvents, ...taskEvents, ...workers].sort((a, b) => a.ts.localeCompare(b.ts)).slice(-limit);
}

// Reuse the card's public activity labels and outcomes, never the worker's task or reply.
export async function workerEvents(after: string, limit: number): Promise<McEvent[]> {
  const { rows } = await (
    await workerDb()
  ).query(
    `select w.id, w.status, w.updated_at, s.label, s.result from b_worker w
     left join lateral (select label,result from b_worker_step where worker_id=w.id and turn_key=w.turn_key
       and result is distinct from 'update' order by at desc limit 1) s on true
     where w.env=$1 and w.updated_at>$2 order by w.updated_at desc limit $3`,
    [workerEnv, after, limit],
  );
  return rows.map(({ id, status, updated_at, label, result }) => ({
    key: `worker:${id}:${updated_at.toISOString()}`,
    ts: updated_at.toISOString(),
    tag: "TASK",
    msg: [id, status, label, result].filter(Boolean).join(" · "),
    level: status === "failed" ? "warn" : "info",
  }));
}

export async function snapshot(since: string | null = null): Promise<Snapshot> {
  const [sats, board, reports] = await Promise.all([
    listSatellites(),
    listTasks({ status: "open", limit: 40 }).then(
      (tasks) => ({ tasks, error: null }),
      (error) => ({
        tasks: [] as Task[],
        error: error instanceof BoardAccessError ? error.message : `Vercel Board unreachable: ${String(error?.message ?? error)}`,
      }),
    ),
    listReports(1),
  ]);
  const fleet = await attachActivity(sats.filter((s) => s.status === "paired").map(member));
  // listReports warms its table so the events query can reach b_report on a cold process.
  void reports;
  const events = await recentEvents(since, !board.error);
  return { now: new Date().toISOString(), fleet, tasks: board.tasks, boardError: board.error, events };
}
