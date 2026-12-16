import type { SessionAuth } from "eve/context";
import { isOwner, ownerSlackId } from "../owner.js";

export function privateOwner(ctx: { session: { auth: SessionAuth }; conversation?: { space?: { type: string } | null } | null }) {
  const caller = ctx.session.auth.current;
  return (
    !!caller && isOwner(caller) && caller.authenticator !== "sms" && !caller.attributes.via && ctx.conversation?.space?.type === "direct"
  );
}

const scope = JSON.stringify([process.env.VERCEL_ENV ?? "development", ownerSlackId ?? null]);
async function interactions() {
  const { db } = await import("../db.js");
  return db(
    "commitment-interactions",
    `create table if not exists b_commitment_interaction (
    scope text not null, session_id text not null, id text not null, kind text not null, opened timestamptz not null,
    settled boolean not null default false, primary key(scope,session_id,id))`,
  );
}

// Never retain prompts, option values, sign-in links or tool arguments. A replay
// of the opening event cannot undo a settlement.
export async function recordInteraction(session: string, id: string, kind: string | null, now: Date) {
  const pool = await interactions();
  if (kind === null) {
    await pool.query(`update b_commitment_interaction set settled=true where scope=$1 and session_id=$2 and id=$3`, [scope, session, id]);
  } else {
    await pool.query(
      `insert into b_commitment_interaction(scope,session_id,id,kind,opened) values ($1,$2,$3,$4,$5) on conflict do nothing`,
      [scope, session, id, kind, now],
    );
  }
}

type Item = { id: string; title: string; status: string; updated: string; priority?: number };
type Reader = () => Promise<Item[]>;
const readers: Record<string, Reader> = {
  async interaction() {
    const { rows } = await (
      await interactions()
    ).query(
      `select id,kind,opened from b_commitment_interaction
      where scope=$1 and not settled and opened > now()-interval '7 days' order by opened,id limit 100`,
      [scope],
    );
    return rows.map((r) => ({ id: r.id, title: r.kind, status: "pending", updated: r.opened.toISOString() }));
  },
  async promise() {
    const { db } = await import("../db.js");
    const pool = await db("commitment-promises", "select 1");
    if (!(await pool.query(`select to_regclass('b_unsent_promise') as name`)).rows[0].name) return [];
    const { rows } = await pool.query(`select operation_id,auth,said,created_at from b_unsent_promise
      where woken_at is null order by created_at desc,operation_id limit 100`);
    return rows
      .filter((r) => isOwner(r.auth) && !r.auth.attributes?.via)
      .map((r) => ({
        id: r.operation_id,
        status: "unsent",
        title: r.said,
        updated: r.created_at.toISOString(),
      }));
  },
  async worker() {
    const { workerDb, workerEnv } = await import("../workers/workers.js");
    const { rows } = await (
      await workerDb()
    ).query(
      `select id,title,status,updated_at from b_worker
      where env=$1 and status not in ('done','cancelled') order by updated_at desc,id limit 100`,
      [workerEnv],
    );
    return rows.map((r) => ({ id: r.id, title: r.title, status: r.status, updated: r.updated_at.toISOString() }));
  },
  async board() {
    // listTasks also migrates legacy rows by posting tasks. An inbox read must never post.
    const { team, CHANNEL, toTask } = await import("../mission-control/board.js");
    const page = await team.tasks.list({ channel: `${CHANNEL}/`, state: "open", limit: 200 });
    return page.tasks
      .map(toTask)
      .filter((t) => t.status !== "done")
      .map((t) => ({
        id: t.id,
        title: t.title,
        status: t.status,
        priority: t.priority,
        updated: t.updatedAt,
      }));
  },
  async report() {
    const { reportsDb } = await import("../reports.js");
    const { rows } = await (
      await reportsDb()
    ).query(`select id,title,status,updated_at from b_report
      where status in ('open','needs-info') order by updated_at desc,id limit 100`);
    return rows.map((r) => ({ id: r.id, title: r.title, status: r.status, updated: r.updated_at.toISOString() }));
  },
  async routine() {
    const { schedules } = await import("eve/schedules");
    const { default: routines } = await import("../../schedules/routines.js");
    const { listRoutines } = await import("./routine-control.js");
    return (await listRoutines(await schedules(routines), ""))
      .filter((r) => r.state !== "completed" || r.runs[0]?.ok === false)
      .map((r) => {
        const run = r.runs[0];
        const status = r.pauseReason ? "paused" : !run ? "not run" : run.ok == null ? "running" : run.ok ? "last run ok" : "failed";
        return { id: r.name, title: r.when || r.display, status, updated: run?.finishedAt ?? run?.startedAt ?? r.updatedAt };
      });
  },
};

const attention = new Set(["pending", "unsent", "blocked", "needs-info", "waiting", "failed", "stopped", "paused"]);
export async function commitments(limit = 50, sources = readers) {
  const names = Object.keys(sources).sort();
  const results = await Promise.allSettled(
    names.map(async (source) =>
      (await sources[source]()).map((item) => ({
        source,
        ...item,
        title: item.title.replace(/\s+/g, " ").trim().slice(0, 160),
        needsAttention: attention.has(item.status),
      })),
    ),
  );
  const items = results.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
  items.sort(
    (a, b) =>
      Number(b.needsAttention) - Number(a.needsAttention) ||
      (a.priority ?? 3) - (b.priority ?? 3) ||
      Date.parse(a.updated) - Date.parse(b.updated) ||
      a.source.localeCompare(b.source) ||
      a.id.localeCompare(b.id),
  );
  return {
    items: items.slice(0, limit),
    omitted: Math.max(0, items.length - limit),
    unavailable: names.filter((_, i) => results[i].status === "rejected"),
  };
}
