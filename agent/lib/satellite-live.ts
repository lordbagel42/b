// One persistent Slack message per helper job, edited as tool events arrive.
import { db } from "./db.js";
import { activityName, activityResult } from "./satellite-card.js";

type Job = "working" | "completed" | "failed" | "cancelled";

interface Helper {
  call_id: string;
  job_call_id: string;
  satellite: string;
  title: string;
  job: Job;
  job_started_at: Date;
  job_ended_at: Date | null;
  trace_from: string;
  slack_channel: string | null;
  slack_ts: string | null;
}

interface Entry {
  id: string;
  kind: "activity" | "note" | "tool" | "thought";
  text: string;
  started_at: Date;
  finished_at: Date | null;
  failed: boolean | null;
  output: string | null;
  exit_code: number | null;
}

const pool = () =>
  db(
    "satellite-live",
    `create table if not exists satellite_helper (
      call_id text primary key,
      job_call_id text not null,
      satellite text not null,
      session_id text,
      title text not null,
      job text not null,
      job_started_at timestamptz not null default now(),
      job_ended_at timestamptz,
      trace_from bigint not null default 0,
      slack_channel text,
      slack_ts text
    );
    create index if not exists satellite_helper_session on satellite_helper (session_id);
    create table if not exists satellite_trace (
      id bigserial primary key,
      call_id text not null,
      key text not null,
      kind text not null,
      text text not null,
      started_at timestamptz not null default now(),
      finished_at timestamptz,
      failed boolean
    );
    create unique index if not exists satellite_trace_key on satellite_trace (call_id, key);
    alter table satellite_trace add column if not exists output text;
    alter table satellite_trace add column if not exists exit_code integer;`,
  );

/**
 * Starts a job's live log: the first job of a helper (`jobCallId` is `callId`), or a follow-up to it
 * (`jobCallId` is the follow-up's call), which gets a fresh message at the bottom of the thread.
 * `slackThreadId` is a Chat SDK thread ID, as slackThreadId() returns it. Running it again for the
 * same job, as a retried step does, posts nothing new.
 */
export async function openLive(callId: string, jobCallId: string, satellite: string, slackThreadId: string | null) {
  try {
    const db = await pool();
    const [, channel, threadTs] = slackThreadId?.split(":") ?? [];
    await db.query(
      `insert into satellite_helper (call_id, job_call_id, satellite, title, job, trace_from, slack_channel)
         values ($1, $2, $3, $4, 'working', (select coalesce(max(id), 0) from satellite_trace where call_id = $1), $5)
       on conflict (call_id) do update set job_call_id = $2, title = $4, job = 'working', job_started_at = now(),
         job_ended_at = null, trace_from = (select coalesce(max(id), 0) from satellite_trace where call_id = $1), slack_channel = $5, slack_ts = null
         where satellite_helper.job_call_id <> $2`,
      [callId, jobCallId, satellite, "Satellite helper", channel ?? null],
    );
    const helper = await getHelper(callId);
    if (!helper?.slack_channel || helper.slack_ts || helper.job !== "working" || helper.job_call_id !== jobCallId) return;
    const view = render(helper, []);
    const posted = await slack("chat.postMessage", {
      channel: helper.slack_channel,
      ...(threadTs && { thread_ts: threadTs }),
      ...view,
      unfurl_links: false,
      unfurl_media: false,
    });
    if (posted.ts) {
      await db.query(`update satellite_helper set slack_ts = $2 where call_id = $1 and job_call_id = $3`, [callId, posted.ts, jobCallId]);
      // The live log is a message b's account posts into the thread outside any turn. Later updates
      // only edit it, so the record keeps the line it opened with (lib/slack-outbound.ts).
      const { rememberPost } = await import("./slack-outbound.js");
      await rememberPost({
        threadId: `slack:${helper.slack_channel}:${threadTs ?? ""}`,
        ts: posted.ts,
        text: `${view.text} (a Satellite helper's live log in this thread; it updates as the helper works)`,
        source: "a Satellite helper's live log",
      });
    }
  } catch (error) {
    console.warn("satellite live log: couldn't open", error);
  }
}

/**
 * Marks the job finished and shows its outcome. It throws when Slack refuses the update, so the
 * step retries instead of leaving the message saying "working".
 */
export async function closeLive(callId: string, job: Exclude<Job, "working">) {
  const db = await pool();
  await db.query(`update satellite_helper set job = $2, job_ended_at = coalesce(job_ended_at, now()) where call_id = $1`, [callId, job]);
  // Don't invent a successful exit for a tool whose settlement never arrived.
  await refresh(callId);
}

/** Shows guidance b sent the running helper. */
export async function noteLive(callId: string, key: string) {
  await safely(async () => {
    await addEntry(callId, key, "note", "Guidance sent");
    refreshSoon(callId);
  });
}

/**
 * Links a helper's session to its log, so its model and tool events find it. A helper's turns name
 * the call that started them: the first on_satellite call, or a follow-up's.
 */
export async function linkSession(callId: string, sessionId: string) {
  await safely(async () => {
    const db = await pool();
    await db.query(
      `update satellite_helper set session_id = $2 where (call_id = $1 or job_call_id = $1) and session_id is distinct from $2`,
      [callId, sessionId],
    );
  });
}

export async function toolStartedLive(sessionId: string, toolCallId: string, tool: string, input: unknown) {
  await safely(async () => {
    const callId = await helperFor(sessionId);
    if (!callId) return;
    await addEntry(callId, toolCallId, "activity", activityName(tool, input));
    refreshSoon(callId);
  });
}

export async function toolSettledLive(sessionId: string, toolCallId: string, outcome: string, raw: unknown, error: unknown) {
  await safely(async () => {
    const callId = await helperFor(sessionId);
    if (!callId) return;
    const db = await pool();
    const result = activityResult(outcome, raw, error);
    await db.query(
      `update satellite_trace set finished_at = now(), failed = $3, output = $4, exit_code = $5
       where call_id = $1 and key = $2 and kind = 'activity' and finished_at is null`,
      [callId, toolCallId, result.failed, result.details, result.exit_code],
    );
    refreshSoon(callId);
  });
}

async function safely(work: () => Promise<void>) {
  // The log is a view: a failure to write it never touches the helper's work.
  try {
    await work();
  } catch (error) {
    console.warn("satellite live log:", error);
  }
}

async function getHelper(callId: string) {
  const db = await pool();
  const r = await db.query(`select * from satellite_helper where call_id = $1`, [callId]);
  return (r.rows[0] as Helper | undefined) ?? null;
}

// A helper's session keeps its log for life, so a hit never goes stale.
const helpers = new Map<string, string>();

async function helperFor(sessionId: string) {
  const known = helpers.get(sessionId);
  if (known) return known;
  const db = await pool();
  const r = await db.query(`select call_id from satellite_helper where session_id = $1`, [sessionId]);
  const callId = (r.rows[0]?.call_id as string | undefined) ?? null;
  if (callId) helpers.set(sessionId, callId);
  return callId;
}

async function addEntry(callId: string, key: string, kind: "activity" | "note", text: string) {
  const db = await pool();
  // Keys come from eve's call and event IDs, so a replayed event doesn't log twice.
  await db.query(`insert into satellite_trace (call_id, key, kind, text) values ($1, $2, $3, $4) on conflict do nothing`, [
    callId,
    key,
    kind,
    text,
  ]);
}

// Updates the message in the background, so the helper's events never wait on Slack. Updates for
// one helper run one at a time, and events that arrive meanwhile fold into one more update.
const refreshing = new Map<string, { again: boolean }>();

function refreshSoon(callId: string) {
  const running = refreshing.get(callId);
  if (running) {
    running.again = true;
    return;
  }
  const state = { again: false };
  refreshing.set(callId, state);
  void (async () => {
    do {
      state.again = false;
      await safely(async () => {
        // This update can land after closeLive's, from another instance or after a stall. If it
        // showed a job that has ended since, it writes again so the message ends on the outcome.
        const shown = await refresh(callId);
        if (shown === "working" && (await getHelper(callId))?.job !== "working") state.again = true;
      });
    } while (state.again);
    refreshing.delete(callId);
  })();
}

/** Rewrites the message from the database and returns the job state it showed. */
async function refresh(callId: string, request: (method: string, body: Record<string, unknown>) => Promise<unknown> = slack) {
  const helper = await getHelper(callId);
  if (!helper?.slack_channel || !helper.slack_ts) return null;
  const db = await pool();
  const r = await db.query(`select * from satellite_trace where call_id = $1 and id > $2 and kind in ('activity', 'note') order by id`, [
    callId,
    helper.trace_from,
  ]);
  await request("chat.update", { channel: helper.slack_channel, ts: helper.slack_ts, ...render(helper, r.rows) });
  return helper.job;
}

// A refresh re-reads the log, never the device. Match the actual clicked message,
// not a call ID supplied by a button; follow-ups have their own timestamp.
export async function handleSatelliteRefresh(
  action: { user: { id: string }; messageTs?: string },
  slack: { channelId?: string | null; request: (op: string, body: unknown) => Promise<unknown> },
) {
  const { ownerSlackId } = await import("./owner.js");
  if (!ownerSlackId || action.user.id !== ownerSlackId || !action.messageTs || !slack.channelId) return;
  const db = await pool();
  const result = await db.query(`select call_id from satellite_helper where slack_channel = $1 and slack_ts = $2`, [
    slack.channelId,
    action.messageTs,
  ]);
  const callId = result.rows[0]?.call_id;
  if (!callId) return;
  const update = async (op: string, body: Record<string, unknown>) => {
    if (body.channel === slack.channelId && body.ts === action.messageTs) await slack.request(op, body);
  };
  if ((await refresh(callId, update)) === "working" && (await getHelper(callId))?.job !== "working") {
    await refresh(callId, update);
  }
}

const SHOWN = 30;

export function render(helper: Helper, entries: Entry[], now = Date.now()) {
  const started = new Date(helper.job_started_at).getTime();
  const ended = helper.job_ended_at ? new Date(helper.job_ended_at).getTime() : now;
  const took = duration(ended - started);
  // Legacy tool-only views are still renderable, but refresh never loads their raw
  // traces, and a new activity log must never mix in old tool output.
  const kind = entries.some((e) => e.kind === "activity") ? "activity" : "tool";
  const steps = entries.filter((e) => e.kind === kind || e.kind === "note");
  const tools = steps.filter((e) => e.kind === kind);
  const failures = tools.filter((e) => e.failed);
  const pending = tools.filter((e) => !e.finished_at);
  const working = helper.job === "working";
  const status = {
    working: "Working",
    completed: failures.length || pending.length ? "Helper finished with issues" : "Helper finished",
    failed: "Helper failed",
    cancelled: "Helper stopped",
  }[helper.job];
  const title = `Satellite · ${helper.satellite} · ${status} · ${took}`;
  const visible = steps.slice(-SHOWN);
  const tasks = visible.map((e) => row(e, ended, working));
  const hidden = steps.slice(0, -SHOWN);
  if (hidden.length) {
    const issue = hidden.filter((e) => e.kind !== "note" && (e.failed || !e.finished_at)).at(-1);
    const detail = issue && row(issue, ended, working);
    tasks.unshift({
      task_id: "earlier",
      title: `${hidden.length} earlier steps`,
      status: detail?.status ?? "complete",
      ...(detail && { output: richText(describe(detail)) }),
    });
  }
  const totals = [
    tools.length
      ? `${tools.length} tool call${tools.length === 1 ? "" : "s"}`
      : working
        ? "Waiting for the first tool call"
        : "No tool calls recorded",
    failures.length && `${failures.length} failed`,
    pending.length && `${pending.length} ${working ? "running" : "without results"}`,
    hidden.length && `${hidden.length} older steps hidden`,
  ]
    .filter(Boolean)
    .join(" · ");
  if (!tasks.length)
    tasks.push({ task_id: "start", title: totals, status: working ? "in_progress" : helper.job === "completed" ? "complete" : "error" });
  const plain = (text: string) => ({ type: "plain_text", text });
  const blocks = [
    { type: "plan", title, tasks },
    ...(tools.length ? [{ type: "context", elements: [plain(totals)] }] : []),
    ...(working ? [{ type: "actions", elements: [{ type: "button", action_id: "sat_refresh", text: plain("Refresh progress") }] }] : []),
  ];
  const recent = tasks.slice(-5);
  if (tasks.length > 5 && tasks[0].status !== "complete") recent.unshift(tasks[0]);
  return { text: [title, ...recent.map(describe), ...(tools.length ? [totals] : [])].join("\n"), blocks };
}

function row(entry: Entry, ended: number, working: boolean) {
  const task_id = `s${entry.id}`;
  if (entry.kind === "note") return { task_id, title: "Guidance sent", status: "complete" };
  const title = clip(entry.text, 80);
  const elapsed = duration((entry.finished_at ? new Date(entry.finished_at).getTime() : ended) - new Date(entry.started_at).getTime());
  if (!entry.finished_at) {
    if (working) return { task_id, title: `${title} · Running ${elapsed}`, status: "in_progress" };
    return { task_id, title, status: "error", output: richText(`No result recorded after ${elapsed}`) };
  }
  const parts = [`${entry.failed ? "Failed" : "Done"} in ${elapsed}`];
  if (typeof entry.exit_code === "number") parts.push(`exit ${entry.exit_code}`);
  if (entry.output) parts.push(entry.output);
  return { task_id, title, status: entry.failed ? "error" : "complete", output: richText(parts.join(" · ")) };
}

function describe(task: ReturnType<typeof row>) {
  return [task.title, task.output?.elements[0].elements[0].text].filter(Boolean).join(" · ");
}

function richText(text: string) {
  return { type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: clip(text, 420) }] }] };
}

function clip(text: string, max: number) {
  const flat = text.trim().replace(/\s+/g, " ");
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

function duration(ms: number) {
  const clamped = Math.max(0, ms);
  const wholeMs = Math.round(clamped);
  if (wholeMs < 1000) return `${wholeMs}ms`;
  const s = Math.round(clamped / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

async function slack(method: string, body: Record<string, unknown>) {
  const { getToken } = await import("@vercel/connect");
  const token = await getToken("slack/b", { subject: { type: "app" } });
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
    });
    // chat.update allows about one edit a second per message; wait out a rate limit once.
    if (res.status === 429 && attempt === 1) {
      await new Promise((resolve) => setTimeout(resolve, Number(res.headers.get("retry-after") ?? 1) * 1000));
      continue;
    }
    const data = (await res.json()) as { ok?: boolean; error?: string; ts?: string };
    if (!data.ok) throw new Error(`${method} failed: ${data.error ?? res.status}`);
    return data;
  }
}
