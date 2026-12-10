// b's task board: the one list behind the TUI's NEXT UP panel, the thing b promises itself, and
// (later) what subagents read and write. Kept in Postgres next to everything else so a satellite
// can poll it without a second database.

import { randomBytes } from "node:crypto";

import { db as open } from "./db.js";

export const STATUSES = ["next", "doing", "blocked", "done"] as const;
export type BoardStatus = (typeof STATUSES)[number];

export type Task = {
  id: string;
  title: string;
  detail: string | null;
  status: BoardStatus;
  priority: number;
  source: string | null;
  createdAt: string;
  updatedAt: string;
  doneAt: string | null;
};

const db = () =>
  open(
    "board",
    `create table if not exists b_task (
      id text primary key,
      title text not null,
      detail text,
      status text not null default 'next',
      priority int not null default 3,
      source text,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      done_at timestamptz
    );
    create index if not exists b_task_open on b_task (status, priority, updated_at desc);`,
  );

// pg hands back Date objects for timestamptz, and eve rejects a non-JSON-serializable tool
// result — so a raw Date here turns every board call into a ToolOutputSerializationError even
// though the write succeeded. Everything crossing this boundary is an ISO string.
const iso = (v: unknown): string | null => {
  if (v == null) return null;
  if (v instanceof Date) return v.toISOString();
  return String(v);
};

const row = (r: any): Task => ({
  id: r.id,
  title: r.title,
  detail: r.detail,
  status: r.status,
  priority: Number(r.priority),
  source: r.source,
  createdAt: iso(r.created_at) as string,
  updatedAt: iso(r.updated_at) as string,
  doneAt: iso(r.done_at),
});

/** Open work first, by priority then age; done last when asked for it. */
export async function listTasks(opts: { status?: BoardStatus | "open"; limit?: number } = {}) {
  const status = opts.status ?? "open";
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const params: unknown[] = [limit];
  if (status !== "open") params.push(status);
  const sql =
    status === "open"
      ? `select * from b_task where status <> 'done' order by priority asc, created_at asc limit $1`
      : `select * from b_task where status = $2 order by priority asc, created_at asc limit $1`;
  const { rows } = await (await db()).query(sql, params);
  return rows.map(row);
}

export async function addTask(t: { title: string; detail?: string | null; priority?: number; source?: string | null }) {
  const id = `t_${randomBytes(4).toString("hex")}`;
  const { rows } = await (await db()).query(
    `insert into b_task (id, title, detail, priority, source) values ($1, $2, $3, $4, $5) returning *`,
    [id, t.title.trim(), t.detail?.trim() || null, Math.min(Math.max(t.priority ?? 3, 1), 5), t.source ?? null],
  );
  return row(rows[0]);
}

/** Patch a task. Anything not given stays; moving to done stamps done_at. */
export async function updateTask(
  id: string,
  patch: { title?: string; detail?: string | null; status?: BoardStatus; priority?: number },
) {
  const sets: string[] = [];
  const params: unknown[] = [id];
  const set = (column: string, value: unknown) => {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  };
  if (patch.title !== undefined) set("title", patch.title.trim());
  if (patch.detail !== undefined) set("detail", patch.detail?.trim() || null);
  if (patch.status !== undefined) {
    set("status", patch.status);
    sets.push(patch.status === "done" ? `done_at = now()` : `done_at = null`);
  }
  if (patch.priority !== undefined) set("priority", Math.min(Math.max(patch.priority, 1), 5));
  if (!sets.length) return findTask(id);
  sets.push(`updated_at = now()`);
  const { rows } = await (await db()).query(`update b_task set ${sets.join(", ")} where id = $1 returning *`, params);
  return rows[0] ? row(rows[0]) : null;
}

export async function findTask(id: string) {
  const { rows } = await (await db()).query(`select * from b_task where id = $1`, [id]);
  return rows[0] ? row(rows[0]) : null;
}
