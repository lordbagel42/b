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

function elapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
}

// Tool arguments and raw output never enter the timeline. The worker writes milestones
// specifically for the owner. Keep those and its report out of shared Slack channels.
export function renderWorker(w: Worker, steps: Step[], detail = false, now = Date.now()) {
  const live = ["working", "waiting", "cancelling"].includes(w.status);
  const privateView = detail || w.cardThread?.startsWith("slack:D");
  const title = privateView ? w.title : "Background job";
  const status = `${states[w.status] ?? w.status} · ${elapsed((live ? now : w.updatedAt.getTime()) - w.startedAt.getTime())} · ${w.id}`;
  const blocks: object[] = [{ type: "header", text: plain(clip(title, 145)) }, context(status)];
  const update = steps.find((s) => s.result === "update");
  if (privateView && !live && w.reply && w.status === "done") blocks.push(section(clip(w.reply, detail ? 2900 : 550)));
  else if (w.status === "waiting")
    blocks.push(section("Waiting on an interaction. Give guidance or stop this job. Input does not approve a request."));
  else if (w.status === "failed") blocks.push(section("The job failed. See progress for the last recorded step."));
  else if (privateView && update && live) blocks.push(section(update.label));
  const current = (live && steps.find((s) => s.result === null)) || steps.find((s) => s.result !== "update");
  const recent = detail ? steps.slice(0, 20).reverse() : privateView && current ? [current] : [];
  if (recent.length) {
    blocks.push({ type: "divider" });
    for (const s of recent) {
      const when = elapsed(s.at.getTime() - w.startedAt.getTime());
      const result = s.result === "update" ? "" : ` · ${s.result ?? (live ? "In progress" : "No result recorded")}`;
      blocks.push(context(`${when}   ${clip(s.label, 350)}${result}`));
      // Why it ran that: the reasoning of the model run that asked for the step, under the step it
      // explains. Every view of the timeline (the card's current step, "See progress", the modal)
      // walks this same loop, so they never disagree about what a step was for.
      if (s.thinking) blocks.push(context(clip(s.thinking, 350)));
    }
  } else if (!steps.length && w.status === "working") blocks.push(section("Starting work…"));
  if (w.notice) blocks.push(context(w.notice));
  if (!detail) {
    const button = (action: string, label: string) => ({
      type: "button",
      action_id: `b_worker_${action}`,
      text: plain(label),
      value: JSON.stringify([w.id, w.turnKey]),
    });
    const elements: object[] = [button("progress", "See progress")];
    if (w.turnKey && (w.status === "working" || w.status === "waiting"))
      elements.push(button("input", "Give input"), {
        ...button("stop", "Stop"),
        style: "danger",
        confirm: {
          title: plain("Stop this job?"),
          text: plain("Work already completed won’t be undone."),
          confirm: plain("Stop job"),
          deny: plain("Keep running"),
        },
      });
    blocks.push({ type: "actions", elements });
  }
  return { text: `${title} · ${status}`, blocks, mrkdwn: false, unfurl_links: false, unfurl_media: false };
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
export async function step(
  session: string,
  key: string,
  label: string | null,
  result: string | null,
  thinking: string | null = null,
) {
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

async function publish(w: Worker, steps: Step[]) {
  const target = parseSlackThreadId(w.cardThread!);
  if (!target) throw Error("Invalid worker card destination");
  const { getToken } = await import("@vercel/connect");
  const token = await getToken("slack/b", { subject: { type: "app" } });
  const response = await fetch(`https://slack.com/api/${w.cardTs ? "chat.update" : "chat.postMessage"}`, {
    method: "POST",
    signal: AbortSignal.timeout(5000),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      channel: target.channelId,
      ...(w.cardTs ? { ts: w.cardTs } : target.threadTs ? { thread_ts: target.threadTs } : {}),
      ...renderWorker(w, steps),
    }),
  });
  const data = (await response.json()) as { ok: boolean; ts?: string; error?: string };
  if (!data.ok || !data.ts) throw Error(data.error ?? "No worker message timestamp");
  return data.ts;
}

// One writer per message. Changes made during an edit stay dirty for the next sweep.
export async function refreshCard(id: string, force = true) {
  try {
    const db = await workerDb();
    const claim = await db.query(
      `update b_worker set card_lease=now()+interval '30 seconds'
      where id=$1 and env=$2 and card_thread is not null and (card_lease is null or card_lease<now())
      and ($3 or card_synced is null or card_synced < now()-interval '3 seconds') returning now()::text as snapshot`,
      [id, workerEnv, force],
    );
    if (!claim.rowCount) return;
    const worker = (await getWorker(id))!;
    const ts = await publish(worker, await stepsFor(worker));
    const result = await db.query(
      `update b_worker set card_ts=$2,card_synced=$3,card_lease=null where id=$1 and card_lease=$3::timestamptz+interval '30 seconds' returning updated_at > $3 as dirty,status`,
      [id, ts, claim.rows[0].snapshot],
    );
    if (result.rows[0]?.dirty && result.rows[0].status !== "working") await refreshCard(id);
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

export async function sweepCards() {
  await (
    await workerDb()
  ).query(
    `update b_worker set cancelling=false, command_id=null, command_until=null,
    card_notice='Stop not confirmed. Check progress before retrying.', updated_at=now()
    where env=$1 and cancelling and command_until<now()`,
    [workerEnv],
  );
  const { rows } = await (
    await workerDb()
  ).query(
    `select id from b_worker where env=$1 and card_thread is not null and (card_synced is null or updated_at>card_synced)
    and (card_lease is null or card_lease<now()) order by updated_at desc limit 10`,
    [workerEnv],
  );
  await Promise.all(rows.map((w) => refreshCard(w.id)));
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
  return worker?.cardTs && worker.turnKey === ref[1] ? worker : null;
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
