// b's task board: the list behind the TUI's NEXT UP panel, the thing b promises itself, and what
// subagents read and write. It is the team's real Vercel Board (channel `work`), reached with the
// deployment's OIDC token, so there is no secret to store. The Postgres b_task table it replaced is
// read once, to move what it still held, and then never again.

import { BoardError, board, type MessageView, type ThreadSummaryView } from "@vercel/board";

import { db as open } from "./db.js";

export const CHANNEL = "work";
export const STATUSES = ["next", "doing", "blocked", "done"] as const;
export type BoardStatus = (typeof STATUSES)[number];

/** The shape the TUI already reads from /eve/v1/mc; kept stable across the move to Vercel Board. */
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

export const GRANT_COMMAND =
  "vercel board grants create --project prj_hryHLzSn6mRbsQVKPFrPHR51G0Fc --environment production --can 'work/=read,post,label'";

/** The board refused this deployment. `message` is meant to be shown as is, grant command included. */
export class BoardAccessError extends Error {}

/** What a person should see when a board call fails, or null when the failure isn't the board's. */
export function boardReason(error: unknown): string | null {
  if (error instanceof BoardAccessError) return error.message;
  if (error instanceof BoardError) return `Vercel Board: ${error.message}`;
  return null;
}

export const team = board();

/** Turn a board refusal into something a person can act on; anything else passes through. */
async function call<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof BoardError && (error.code === "board_not_granted" || error.status === 403)) {
      throw new BoardAccessError(
        `Vercel Board refused b (${error.status} ${error.code}: ${error.message}). Grant the project access: ${GRANT_COMMAND}`,
      );
    }
    throw error;
  }
}

const clampPriority = (p: number | undefined) => Math.min(Math.max(Math.round(p || 3), 1), 5);

function status(m: MessageView): BoardStatus {
  const state = m.task?.state;
  if (state === "completed" || state === "failed" || state === "canceled") return "done";
  if (state === "blocked") return "blocked";
  if (state === "claimed" || m.labels?.status === "doing") return "doing";
  return "next";
}

export function toTask(t: ThreadSummaryView): Task {
  const m = t.message;
  const [first = "", ...rest] = m.text.split("\n");
  const s = status(m);
  const updatedAt = [m.createdAt, m.editedAt, t.last?.createdAt].filter(Boolean).sort().at(-1) as string;
  return {
    id: m.id,
    title: first.replace(/^#+\s*/, "").trim(),
    detail: rest.join("\n").trim() || null,
    status: s,
    priority: clampPriority(Number(m.labels?.priority)),
    source: m.author?.handle ?? m.author?.name ?? null,
    createdAt: m.createdAt,
    updatedAt,
    doneAt: s === "done" ? updatedAt : null,
  };
}

const byPriority = (a: Task, b: Task) => a.priority - b.priority || a.createdAt.localeCompare(b.createdAt);

/**
 * The Postgres table this board replaced, and the map from each old id to the board message that
 * took it over, so an id b wrote down before the move still names its task.
 */
const LEGACY = `create table if not exists b_task (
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
create table if not exists b_task_migrated (old_id text primary key, board_id text not null);`;

let moved: Promise<void> | undefined;

/** Move what the old store still held onto the board, once per process. */
function legacy() {
  moved ??= copyLegacyTasks().catch((error) => {
    // A move that fails leaves those tasks where they were, and the next process tries again.
    console.error("board: copying b_task onto the Vercel board failed:", error);
  });
  return moved;
}

async function copyLegacyTasks() {
  const pool = await open("board", LEGACY);
  const { rows } = await pool.query(
    `select t.* from b_task t left join b_task_migrated m on m.old_id = t.id
      where m.old_id is null and t.status <> 'done'
      order by t.priority asc, t.created_at asc`,
  );
  for (const r of rows) {
    const { task } = await call(() =>
      team.tasks.create(CHANNEL, {
        text: body(r.title, r.detail),
        labels: { priority: String(clampPriority(Number(r.priority))) },
        // The old id where a retried post would reuse it: a crash mid-move lands on the same task.
        id: `b-task-${r.id}`,
      }),
    );
    await pool.query(
      `insert into b_task_migrated (old_id, board_id) values ($1, $2) on conflict (old_id) do nothing`,
      [r.id, task.id],
    );
  }
}

/** A board message id, or the board message an id from the old store became. */
async function resolveId(id: string): Promise<string> {
  if (id.startsWith("msg_")) return id;
  await legacy();
  const pool = await open("board", LEGACY);
  const { rows } = await pool.query(`select board_id from b_task_migrated where old_id = $1`, [id]);
  return rows[0]?.board_id ?? id;
}

/** Open work by priority then age, or one status when asked. */
export async function listTasks(opts: { status?: BoardStatus | "open"; limit?: number } = {}) {
  const want = opts.status ?? "open";
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  await legacy();
  const page = await call(() =>
    team.tasks.list({ channel: `${CHANNEL}/`, state: want === "done" ? "all" : "open", limit: 200 }),
  );
  const tasks = page.tasks.map(toTask);
  return (want === "open" ? tasks : tasks.filter((t) => t.status === want)).sort(byPriority).slice(0, limit);
}

/** Tasks touched since `since`, newest activity last, for the mission log. */
export async function recentTasks(since: string, limit = 20) {
  await legacy();
  const page = await call(() => team.tasks.list({ channel: `${CHANNEL}/`, state: "all", latest: true, limit }));
  return page.tasks.map(toTask).filter((t) => t.updatedAt > since);
}

const body = (title: string, detail?: string | null) =>
  detail?.trim() ? `${title.trim()}\n\n${detail.trim()}` : title.trim();

let channel: Promise<unknown> | undefined;

/** The channel exists, or the first post makes it: asked once per process, not on every add. */
function channelReady() {
  channel ??= call(() => team.createChannel(CHANNEL)).catch((error) => {
    if (error instanceof BoardAccessError) throw error;
    // A channel that's already there is fine; so is a board that makes it on the first post.
  });
  return channel;
}

export async function addTask(t: { title: string; detail?: string | null; priority?: number }) {
  await channelReady();
  const { task } = await call(() =>
    team.tasks.create(CHANNEL, {
      text: body(t.title, t.detail),
      labels: { priority: String(clampPriority(t.priority)) },
    }),
  );
  return thread(task.id);
}

async function thread(id: string): Promise<Task | null> {
  try {
    const view = await call(() => team.thread(id));
    if (!view.message.task) return null;
    return toTask({ message: view.message, replies: view.replies.length, last: view.replies.at(-1) ?? null });
  } catch (error) {
    if (error instanceof BoardError && error.code === "message_not_found") return null;
    throw error;
  }
}

export async function findTask(id: string): Promise<Task | null> {
  return thread(await resolveId(id));
}

/** Patch a task. Anything not given stays. */
export async function updateTask(
  id: string,
  patch: { title?: string; detail?: string | null; status?: BoardStatus; priority?: number },
) {
  const taskId = await resolveId(id);
  const current = await thread(taskId);
  if (!current) return null;
  if (patch.title !== undefined || patch.detail !== undefined) {
    const text = body(patch.title ?? current.title, patch.detail === undefined ? current.detail : patch.detail);
    await call(() => team.edit(taskId, text));
  }
  if (patch.priority !== undefined) {
    await call(() => team.label(taskId, { set: { priority: String(clampPriority(patch.priority)) } }));
  }
  if (patch.status !== undefined && patch.status !== current.status) {
    const from = current.status;
    if (from === "blocked") await call(() => team.tasks.unblock(taskId));
    if (from === "done") await call(() => team.tasks.reopen(taskId));
    if (from === "doing" && patch.status !== "done") await call(() => team.label(taskId, { unset: ["status"] }));
    if (patch.status === "doing") await call(() => team.label(taskId, { set: { status: "doing" } }));
    if (patch.status === "blocked") await call(() => team.tasks.block(taskId, patch.detail?.trim() || "blocked"));
    if (patch.status === "done") {
      const claim = await call(() => team.tasks.claim(taskId));
      await call(() => claim.complete());
    }
  }
  return thread(taskId);
}
