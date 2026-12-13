import { parseSlackThreadId } from "./slack-thread.js";
import { getWorker, workerDb, workerEnv, workerRow, type Worker } from "./workers.js";

type Step = { label: string; result: string | null; at: Date; thinking?: string | null };
const plain = (text: string) => ({ type: "plain_text", text });
const section = (text: string) => ({ type: "section", text: plain(text) });
const context = (text: string) => ({ type: "context", elements: [plain(text)] });
const clip = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit - 1)}…` : text);
const states: Record<string, string> = {
  working: "Running",
  waiting: "Waiting for input",
  cancelling: "Stopping",
  cancelled: "Cancelled",
  stopped: "Stopped",
  failed: "Failed",
  done: "Finished",
};
const LIVE = ["working", "waiting", "cancelling"];
const CONTROLLABLE = ["working", "waiting"];
const live = (w: { status: string }) => LIVE.includes(w.status);

// Bold text in Slack is mrkdwn, and mrkdwn also reads `<…>` as a link or a mention. A job title is
// only ever text, so escape the three characters that would start one.
const md = (text: string) => ({ type: "mrkdwn", text: text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") });

function elapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
}

function statusLine(w: Worker, now: number) {
  const span = (live(w) ? now : w.updatedAt.getTime()) - w.startedAt.getTime();
  return `${states[w.status] ?? w.status} · ${elapsed(span)}`;
}

// The one control a job gets on a card. Everything else about it lives in the progress modal, so a
// thread with several jobs stays a few lines instead of a stack of full-width buttons.
function progressButton(w: Worker) {
  return {
    type: "button",
    action_id: "b_worker_progress",
    text: plain("See progress"),
    value: JSON.stringify([w.id, w.turnKey]),
  };
}

// Keep step previews, milestones and reports out of shared Slack channels.
export function renderWorker(w: Worker, steps: Step[], detail = false, now = Date.now()) {
  const privateView = detail || w.cardThread?.startsWith("slack:D");
  const title = privateView ? w.title : "Background job";
  const status = `${statusLine(w, now)} · ${w.id}`;
  const blocks: object[] = [{ type: "header", text: plain(clip(title, 145)) }, context(status)];
  const update = steps.find((s) => s.result === "update");
  if (privateView && !live(w) && w.reply && w.status === "done") blocks.push(section(clip(w.reply, detail ? 2900 : 550)));
  else if (w.status === "waiting")
    blocks.push(section("Waiting on an interaction. Give guidance or stop this job. Input does not approve a request."));
  else if (w.status === "failed") blocks.push(section("The job failed. See progress for the last recorded step."));
  else if (privateView && update && live(w)) blocks.push(section(update.label));
  const current = (live(w) && steps.find((s) => s.result === null)) || steps.find((s) => s.result !== "update");
  const recent = detail ? steps.slice(0, 20).reverse() : privateView && current ? [current] : [];
  if (recent.length) {
    blocks.push({ type: "divider" });
    for (const s of recent) {
      const when = elapsed(s.at.getTime() - w.startedAt.getTime());
      const result = s.result === "update" ? "" : ` · ${s.result ?? (live(w) ? "In progress" : "No result recorded")}`;
      blocks.push(context(`${when}   ${clip(s.label, 350)}${result}`));
      // Why it ran that: the reasoning of the model run that asked for the step, under the step it
      // explains. Every view of the timeline (the card's current step, "See progress", the modal)
      // walks this same loop, so they never disagree about what a step was for.
      if (s.thinking) blocks.push(context(clip(s.thinking, 350)));
    }
  } else if (!steps.length && w.status === "working") blocks.push(section("Starting work…"));
  if (w.notice) blocks.push(context(w.notice));
  if (!detail) blocks.push({ type: "actions", elements: [progressButton(w)] });
  return { text: `${title} · ${status}`, blocks, mrkdwn: false, unfurl_links: false, unfurl_media: false };
}

/**
 * One card for every job a Slack turn started. Workers of a group share the thread and the message
 * b answered, so they are one thing b did, and one message: on a phone two jobs were two identical
 * half screens. A group of one renders exactly like the card b posted before groups existed.
 */
export function renderGroup(members: { worker: Worker; steps: Step[] }[], now = Date.now()) {
  if (!members.length) throw Error("A worker card needs a job.");
  if (members.length === 1) return renderWorker(members[0].worker, members[0].steps, false, now);
  // Start order, so Job 1 is always the job that started first, whenever the card is redrawn.
  const jobs = [...members].sort(
    (a, b) => a.worker.startedAt.getTime() - b.worker.startedAt.getTime() || a.worker.id.localeCompare(b.worker.id),
  );
  // One thread for the whole group, so it's private only if every job could name itself there.
  const privateView = jobs.every((j) => j.worker.cardThread?.startsWith("slack:D"));
  const head = headline(jobs.map((j) => j.worker));
  const span = Math.max(...jobs.map(({ worker }) => (live(worker) ? now : worker.updatedAt.getTime()) - worker.startedAt.getTime()));
  const blocks: object[] = [{ type: "header", text: plain("Background jobs") }, context(`${head} · ${elapsed(span)}`)];
  for (const [i, { worker, steps }] of jobs.entries()) {
    const name = privateView ? `*${worker.title}*` : `*Job ${i + 1}*`;
    blocks.push({ type: "section", text: md(`${name}\n${statusLine(worker, now)}`), accessory: progressButton(worker) });
    const current = privateView && live(worker) && steps.find((s) => s.result === null);
    if (current) blocks.push(context(clip(current.label, 350)));
    // The answer to a finished job, where the thread is private enough to say it.
    if (privateView && worker.status === "done" && worker.reply) blocks.push(section(clip(worker.reply, 550)));
    if (worker.notice) blocks.push(context(clip(worker.notice, 300)));
  }
  return { text: `Background jobs · ${head}`, blocks, mrkdwn: false, unfurl_links: false, unfurl_media: false };
}

/** What the group is doing, in a few words: the same for the card's context line and its fallback text. */
function headline(workers: Worker[]) {
  const running = workers.filter(live).length;
  if (running) return `${running} running`;
  const done = workers.filter((w) => w.status === "done").length;
  return done === workers.length ? "Finished" : `${done}/${workers.length} finished`;
}

export async function stepsFor(w: Worker) {
  const { rows } = await (
    await workerDb()
  ).query<Step>(`select label,result,at,thinking from b_worker_step where worker_id=$1 and turn_key=$2 order by at desc limit 20`, [
    w.id,
    w.turnKey,
  ]);
  return rows;
}

// A step is opened when its call is requested and gains its result and reasoning as the call runs:
// the reasoning arrives once the run's stream has ended, which is before the call is cleared to run.
export async function step(session: string, key: string, label: string | null, result: string | null, thinking: string | null = null) {
  const db = await workerDb();
  const { rows } = await db.query(
    `with changed as (
    insert into b_worker_step (worker_id,turn_key,step_id,label,result,thinking)
    select id,turn_key,$2,coalesce($3,'Tool'),$4,$6 from b_worker where session_id=$1 and turn_key is not null and env=$5
      and status in ('working','waiting') and ($3::text is not null or exists (
        select 1 from b_worker_step s where s.worker_id=b_worker.id and s.turn_key=b_worker.turn_key and s.step_id=$2))
    on conflict(worker_id,turn_key,step_id) do update
      set result=coalesce(b_worker_step.result,excluded.result), thinking=coalesce(b_worker_step.thinking,excluded.thinking)
      where (b_worker_step.result is null and excluded.result is not null)
        or (b_worker_step.thinking is null and excluded.thinking is not null)
    returning worker_id)
    update b_worker set updated_at=now() from changed where id=changed.worker_id returning id,card_thread`,
    [session, key, label, result, workerEnv, thinking],
  );
  if (rows[0]?.card_thread) await refreshCard(rows[0].id, result === "update");
}

async function publish(thread: string, ts: string | null, body: object) {
  const target = parseSlackThreadId(thread);
  if (!target) throw Error("Invalid worker card destination");
  const { getToken } = await import("@vercel/connect");
  const token = await getToken("slack/b", { subject: { type: "app" } });
  const response = await fetch(`https://slack.com/api/${ts ? "chat.update" : "chat.postMessage"}`, {
    method: "POST",
    signal: AbortSignal.timeout(5000),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      channel: target.channelId,
      ...(ts ? { ts } : target.threadTs ? { thread_ts: target.threadTs } : {}),
      ...body,
    }),
  });
  const data = (await response.json()) as { ok: boolean; ts?: string; error?: string };
  if (!data.ok || !data.ts) throw Error(data.error ?? "No worker message timestamp");
  return data.ts;
}

/** A worker's card is its group's message once it has one, and its own message when it has no group. */
export async function cardMessageTs(w: Worker): Promise<string | null> {
  if (!w.cardGroup) return w.cardTs;
  const { rows } = await (await workerDb()).query(`select ts from b_worker_card where group_key=$1 and env=$2`, [w.cardGroup, workerEnv]);
  return (rows[0]?.ts as string | undefined) ?? null;
}

/** The jobs whose card is one message, oldest first. */
async function groupWorkers(group: string): Promise<Worker[]> {
  const { rows } = await (
    await workerDb()
  ).query(`select * from b_worker where env=$1 and card_group=$2 order by created_at, id limit 20`, [workerEnv, group]);
  return rows.map(workerRow);
}

// One writer per message. Changes made during an edit stay dirty for the next sweep. A group claims
// the row for its message, so two jobs changing at once still edit one card once.
export async function refreshGroup(group: string, force = true, depth = 0) {
  const thread = group.slice(0, group.lastIndexOf("|"));
  try {
    if (!parseSlackThreadId(thread)) throw Error("Invalid worker card destination");
    const db = await workerDb();
    // A job that already owned a card before its group existed hands that message to the group, so the
    // first grouped write edits the card people are looking at instead of posting a second one beside
    // it and leaving the first to freeze (2026-12-13).
    await db.query(
      `insert into b_worker_card (group_key, env, thread, ts) values ($1,$2,$3,
        (select card_ts from b_worker where env=$2 and card_group=$1 and card_ts is not null order by created_at limit 1))
      on conflict (group_key, env) do nothing`,
      [group, workerEnv, thread],
    );
    const claim = await db.query(
      `update b_worker_card set lease=now()+interval '30 seconds'
      where group_key=$1 and env=$2 and (lease is null or lease<now())
      and ($3 or ts is null or synced is null or synced < now()-interval '3 seconds') returning now()::text as snapshot, ts`,
      [group, workerEnv, force],
    );
    if (!claim.rowCount) return;
    // Taken before the jobs are read, so anything that changes while this edit is in flight is still
    // dirty afterwards and gets one more pass.
    const started = new Date();
    const members = await groupWorkers(group);
    if (!members.length) {
      await db.query(`update b_worker_card set lease=null where group_key=$1 and env=$2`, [group, workerEnv]);
      return;
    }
    const body = renderGroup(await Promise.all(members.map(async (worker) => ({ worker, steps: await stepsFor(worker) }))));
    const ts = await publish(thread, claim.rows[0].ts, body);
    await db.query(
      `update b_worker_card set ts=$2,synced=$3,lease=null where group_key=$1 and env=$5 and lease=$4::timestamptz+interval '30 seconds'`,
      [group, ts, started, claim.rows[0].snapshot, workerEnv],
    );
    if (!claim.rows[0].ts) {
      const { rememberPost } = await import("./slack-outbound.js");
      await rememberPost({
        threadId: thread,
        ts,
        text: `Worker activity card for ${members.length} background ${members.length === 1 ? "job" : "jobs"}. Read the workers for current progress.`,
        source: "worker progress",
      });
    }
    const { rowCount } = await db.query(`select 1 from b_worker where env=$1 and card_group=$2 and updated_at>$3 limit 1`, [
      workerEnv,
      group,
      started,
    ]);
    if (rowCount && depth < 1) await refreshGroup(group, true, depth + 1);
  } catch (error) {
    console.error("worker card refresh failed", group, thread, error);
  }
}

async function refreshLegacyCard(id: string, force = true) {
  try {
    const db = await workerDb();
    const claim = await db.query(
      `update b_worker set card_lease=now()+interval '30 seconds'
      where id=$1 and env=$2 and card_thread is not null and card_group is null and (card_lease is null or card_lease<now())
      and ($3 or card_synced is null or card_synced < now()-interval '3 seconds') returning now()::text as snapshot`,
      [id, workerEnv, force],
    );
    if (!claim.rowCount) return;
    const worker = (await getWorker(id))!;
    const ts = await publish(worker.cardThread!, worker.cardTs, renderWorker(worker, await stepsFor(worker)));
    const result = await db.query(
      `update b_worker set card_ts=$2,card_synced=$3,card_lease=null where id=$1 and card_lease=$3::timestamptz+interval '30 seconds' returning updated_at > $3 as dirty,status`,
      [id, ts, claim.rows[0].snapshot],
    );
    if (result.rows[0]?.dirty && result.rows[0].status !== "working") await refreshLegacyCard(id);
    if (!worker.cardTs) {
      const { rememberPost } = await import("./slack-outbound.js");
      await rememberPost({
        threadId: worker.cardThread!,
        ts,
        text: `Worker ${id} activity card. Read the worker for current progress.`,
        source: "worker progress",
      });
    }
  } catch (error) {
    console.error("worker card refresh failed", id, error);
  }
}

/**
 * How long a running job's card may sit unchanged before it is rewritten for no reason but the
 * clock. One long call means no new step for minutes, and a card frozen at "Running · 40s" for
 * fifty minutes reads as a dead job (2026-12-13, the swarm card nobody could tell was alive).
 */
export const CARD_HEARTBEAT_MS = 60_000;

/**
 * Whether a card is due a rewrite: the job moved since the card was written, it has no card yet, or
 * it's still running and the card's clock has gone stale.
 */
export function cardDue(
  card: { updatedAt: Date; syncedAt: Date | null; live: boolean },
  now = Date.now(),
  heartbeatMs = CARD_HEARTBEAT_MS,
) {
  if (!card.syncedAt) return true;
  if (card.updatedAt.getTime() > card.syncedAt.getTime()) return true;
  return card.live && now - card.syncedAt.getTime() >= heartbeatMs;
}

/** Refresh whatever message shows this worker: its group's card, or its own. */
export async function refreshCard(id: string, force = true) {
  const worker = await getWorker(id).catch((error) => {
    console.error("worker card refresh failed", id, error);
    return null;
  });
  if (!worker) return;
  if (worker.cardGroup) return refreshGroup(worker.cardGroup, force);
  return refreshLegacyCard(id, force);
}

export async function sweepCards() {
  const db = await workerDb();
  await db.query(
    `update b_worker set cancelling=false, command_id=null, command_until=null,
    card_notice='Stop not confirmed. Check progress before retrying.', updated_at=now()
    where env=$1 and cancelling and command_until<now()`,
    [workerEnv],
  );
  const now = Date.now();
  // Candidates, not the answer: cardDue decides, so the rule a card is refreshed by lives in one
  // place and is covered by tests instead of being a SQL condition nobody can exercise.
  const { rows: legacy } = await db.query<{ id: string; status: string; updated_at: Date; card_synced: Date | null }>(
    `select id,status,updated_at,card_synced from b_worker where env=$1 and card_thread is not null and card_group is null
    and (card_lease is null or card_lease<now()) order by updated_at desc limit 40`,
    [workerEnv],
  );
  const stale = legacy.filter((w) => cardDue({ updatedAt: w.updated_at, syncedAt: w.card_synced, live: live(w) }, now));
  // Every group with a job that changed since its message was last written, with no card at all yet,
  // or still running with a clock that has gone stale.
  const { rows: groups } = await db.query<{ grp: string; updated_at: Date; live: boolean; synced: Date | null }>(
    `select w.card_group as grp, max(w.updated_at) as updated_at,
      bool_or(w.status in ('working','waiting','cancelling')) as live, max(c.synced) as synced
    from b_worker w left join b_worker_card c on c.group_key=w.card_group and c.env=w.env
    where w.env=$1 and w.card_group is not null and (c.lease is null or c.lease<now())
    group by w.card_group order by max(w.updated_at) desc limit 40`,
    [workerEnv],
  );
  const due = groups.filter((g) => cardDue({ updatedAt: g.updated_at, syncedAt: g.synced, live: g.live }, now));
  await Promise.all([...stale.map((w) => refreshLegacyCard(w.id)), ...due.map((g) => refreshGroup(g.grp))]);
}

export async function cardWorker(value: string) {
  let ref;
  try {
    ref = JSON.parse(value);
  } catch {
    return null;
  }
  if (!Array.isArray(ref) || typeof ref[0] !== "string") return null;
  const worker = await getWorker(ref[0]);
  if (!worker || worker.turnKey !== ref[1]) return null;
  return (await cardMessageTs(worker)) ? worker : null;
}

export function inputView(value: string) {
  return {
    type: "modal",
    callback_id: "b_worker_input",
    private_metadata: value,
    title: plain("Give input"),
    submit: plain("Send"),
    blocks: [
      {
        type: "input",
        block_id: "guidance",
        label: plain("What should change?"),
        element: { type: "plain_text_input", action_id: "instruction", multiline: true, max_length: 2000 },
      },
    ],
  };
}

/**
 * The progress modal: the whole timeline, and for a running job the two controls that used to sit on
 * the card. Slack never delivers a click on a button inside a modal to onInteraction (eve's Slack
 * channel drops a block_actions payload with no channel or message: parseBlockActionsPayload returns
 * null), so the controls are the modal's own input and its submit, which arrive as a view_submission.
 * The stop checkbox carries the confirm wording, since a modal can't raise a confirm dialog.
 */
export function progressView(w: Worker, steps: Step[]) {
  const blocks: object[] = [...renderWorker(w, steps, true).blocks];
  if (!CONTROLLABLE.includes(w.status)) return { ...view(w, blocks), close: plain("Close") };
  blocks.push(
    { type: "divider" },
    {
      type: "input",
      block_id: "guidance",
      optional: true,
      label: plain("Message for this job"),
      element: {
        type: "plain_text_input",
        action_id: "instruction",
        multiline: true,
        max_length: 2000,
        placeholder: plain("Leave empty to only stop it"),
      },
    },
    {
      type: "input",
      block_id: "stop",
      optional: true,
      label: plain("Stop it"),
      element: {
        type: "checkboxes",
        action_id: "stop",
        options: [{ text: plain("Stop this job. Work already completed won’t be undone."), value: "stop" }],
      },
    },
  );
  return { ...view(w, blocks), submit: plain("Send"), close: plain("Close") };
}

const view = (w: Worker, blocks: object[]) => ({
  type: "modal",
  callback_id: "b_worker_input",
  private_metadata: JSON.stringify([w.id, w.turnKey]),
  title: plain("Job progress"),
  blocks,
});

type ViewState = { view?: { state?: { values?: Record<string, Record<string, { selected_options?: { value?: string }[] }>> } } };

/** Whether the stop box was ticked. A checkbox submits as `""`, so read the box itself. */
export function stopRequested(event: { values: Readonly<Record<string, string>>; raw: Readonly<Record<string, unknown>> }, block = "stop") {
  if (event.values[block]) return true;
  const values = (event.raw as ViewState).view?.state?.values;
  return Boolean(values?.[block]?.stop?.selected_options?.some((option) => option.value === "stop"));
}

export async function queueInput(worker: Worker, id: string, text: string | null) {
  const db = await workerDb();
  await db.query(`insert into b_worker_input(id,worker_id,turn_key,guidance) values($1,$2,$3,$4) on conflict do nothing`, [
    id,
    worker.id,
    worker.turnKey,
    text,
  ]);
}

// The Slack modal has no session handle. Only consume actions already authorized by the Slack hooks.
export async function applyInputs(send: (worker: Worker, guidance: string | null, id: string) => Promise<boolean>) {
  const db = await workerDb();
  await db.query(
    `update b_worker_input i set completed_at=now(),guidance=null from b_worker w
    where i.worker_id=w.id and w.env=$1 and i.completed_at is null and
    (w.turn_key is distinct from i.turn_key or w.status not in ('working','waiting'))`,
    [workerEnv],
  );
  // Lease the worker, not a batch of inputs. A crash leaves the same input first in line.
  for (let n = 0; n < 10; n++) {
    const token = crypto.randomUUID();
    const {
      rows: [input],
    } = await db.query(
      `with next as (
      select i.* from b_worker_input i join b_worker w on w.id=i.worker_id and i.turn_key=w.turn_key
      where w.env=$1 and i.completed_at is null and w.status in ('working','waiting')
        and (w.command_until is null or w.command_until<now())
      order by i.created_at,i.id limit 1 for update of w skip locked)
      update b_worker w set command_until=now()+interval '2 minutes',command_id=$2,cancelling=next.guidance is null,updated_at=now()
      from next where w.id=next.worker_id returning w.*,next.id as input_id,next.guidance`,
      [workerEnv, token],
    );
    if (!input) break;
    const worker = workerRow(input);
    const stop = input.guidance === null;
    let ok = false;
    try {
      [ok] = await Promise.all([send(worker, input.guidance, input.input_id), stop && refreshCard(worker.id)]);
    } catch {
      console.error("worker control failed", worker.id);
    }
    const notice = ok
      ? stop
        ? null
        : "Input delivered"
      : stop
        ? "Stop not confirmed. Check progress before retrying."
        : "Input not confirmed. Check progress before retrying.";
    await db.query(
      `with released as (update b_worker set command_until=null,command_id=null,cancelling=false,
      status=case when $4 and turn_key=$3 then 'cancelled' else status end,
      card_notice=case when turn_key=$3 then $2 else card_notice end,updated_at=now() where id=$1 and command_id=$5 returning id)
      update b_worker_input set completed_at=now(),guidance=null where id=$6 and worker_id in (select id from released)`,
      [worker.id, notice, input.turn_key, stop && ok, token, input.input_id],
    );
    await refreshCard(worker.id);
  }
}
