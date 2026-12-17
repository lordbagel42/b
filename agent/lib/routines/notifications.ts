// A policy only gates an existing delivery. It never starts a worker, retries a task,
// changes an approval, or chooses a new destination for its output.
import { ownerNumbers, ownerSlackId } from "../owner.js";
import { pbxConfigured, type Call } from "../voice/pbx.js";

export const sources = ["worker", "routine", "report"] as const;
export const modes = ["immediate", "briefing", "failure_only", "silent", "escalate", "escalate_phone"] as const;
type Source = (typeof sources)[number];
type Mode = (typeof modes)[number];
export type Notice = { source: Source; id: string; eventId: string; title: string; status: string; failed: boolean };

export function decision(mode: Mode, failed: boolean) {
  const escalates = mode === "escalate" || mode === "escalate_phone";
  return {
    deliver: mode === "immediate" || escalates || (mode === "failure_only" && failed),
    track: mode === "briefing" || escalates,
  };
}

const scope = JSON.stringify([process.env.VERCEL_ENV ?? "development", ownerSlackId ?? null]);
async function store() {
  const { db } = await import("../db.js");
  return db(
    "personal-notifications",
    `
  create table if not exists b_notification_policy (
    scope text not null, source text not null, mode text not null, minutes integer,
    revision bigint not null default 1, primary key(scope, source)
  );
  create table if not exists b_notice (
    scope text not null, source text not null, event_id text not null, subject text not null,
    title text not null, status text not null, revision bigint not null,
    created_at timestamptz not null default now(), due_at timestamptz, acknowledged_at timestamptz, reminded_at timestamptz,
    primary key(scope, source, event_id)
  );
  create table if not exists b_notification_phone_cooldown (
    scope text primary key, claimed_at timestamptz not null
  );`,
  );
}

export async function preferences() {
  const { rows } = await (await store()).query(`select source, mode, minutes from b_notification_policy where scope=$1`, [scope]);
  return sources.map((source) => rows.find((r) => r.source === source) ?? { source, mode: "immediate", minutes: null });
}

export async function setPreference(source: Source, mode: Mode, minutes?: number) {
  const escalates = mode === "escalate" || mode === "escalate_phone";
  if (escalates && (!ownerSlackId || !minutes || !Number.isInteger(minutes) || minutes < 15 || minutes > 10080)) {
    return { error: "Escalation needs an owner and a delay of 15–10080 minutes." };
  }
  if (mode === "escalate_phone" && (process.env.VERCEL_ENV !== "production" || !ownerNumbers[0] || !pbxConfigured())) {
    return { error: "Phone reminders require production, a configured owner cell and the PBX." };
  }
  // Replacing a rule cancels prior reminders. Restoring it must not re-arm old ones.
  await (
    await store()
  ).query(
    `insert into b_notification_policy(scope,source,mode,minutes) values ($1,$2,$3,$4)
    on conflict(scope,source) do update set mode=$3, minutes=$4, revision=b_notification_policy.revision+1
    where (b_notification_policy.mode,b_notification_policy.minutes) is distinct from ($3,$4)`,
    [scope, source, mode, escalates ? minutes : null],
  );
  return preferences();
}

/** Call before normal delivery. False means consumed (including queued for the next briefing).
 * Let DB errors propagate: a failed lookup is not permission to interrupt the owner. */
export async function shouldNotify(event: Notice): Promise<boolean> {
  const pool = await store();
  const {
    rows: [rule],
  } = await pool.query(`select * from b_notification_policy where scope=$1 and source=$2`, [scope, event.source]);
  const policy = decision(rule?.mode ?? "immediate", event.failed);
  if (policy.track) {
    await pool.query(
      `insert into b_notice(scope,source,event_id,subject,title,status,revision,due_at)
      values ($1,$2,$3,$4,$5,$6,$7,now()+$8::integer*interval '1 minute') on conflict do nothing`,
      [scope, event.source, event.eventId, event.id, event.title.slice(0, 160), event.status, rule.revision, rule.minutes],
    );
  }
  return policy.deliver;
}

export async function pendingNotices() {
  const { rows } = await (
    await store()
  ).query(
    `select n.source, subject as id, event_id as "eventId", title, status,
    created_at as updated, mode, due_at as "dueAt", reminded_at as "remindedAt" from b_notice n
    join b_notification_policy using(scope,source,revision)
    where scope=$1 and acknowledged_at is null order by created_at,source,event_id limit 50`,
    [scope],
  );
  return rows.map((r) => ({
    ...r,
    updated: r.updated.toISOString(),
    dueAt: r.dueAt?.toISOString() ?? null,
    remindedAt: r.remindedAt?.toISOString() ?? null,
  }));
}

export async function acknowledge(source: Source, eventId: string) {
  const result = await (
    await store()
  ).query(
    `update b_notice set acknowledged_at=now()
    where scope=$1 and source=$2 and event_id=$3 and acknowledged_at is null`,
    [scope, source, eventId],
  );
  return { acknowledged: result.rowCount === 1 };
}

async function remindBySlack() {
  const claimed = await (
    await store()
  ).query(
    `update b_notice n set reminded_at=now() from b_notification_policy p
    where n.scope=$1 and n.scope=p.scope and n.source=p.source and n.revision=p.revision and p.mode='escalate'
    and n.due_at<=now() and n.acknowledged_at is null and n.reminded_at is null`,
    [scope],
  );
  if (!claimed.rowCount) return;
  // Recorded like every other post b makes on its own, so a reply to the reminder finds what it answers.
  const { dmOwner } = await import("../outbound.js");
  await dmOwner("You have unacknowledged updates. Ask me for your commitments inbox here to review them.", "a reminder");
}

async function remindByPhone() {
  const number = ownerNumbers[0]; // The PBX's fixed "my cell" alias, never a tool argument.
  if (!number || !pbxConfigured()) return;
  // The unique cooldown row arbitrates concurrent sweeps across all sources.
  // Leave updates arriving during cooldown unclaimed so they can still be acknowledged.
  const claimed = await (
    await store()
  ).query(
    `with due as (
      select n.source,n.event_id from b_notice n join b_notification_policy p using(scope,source,revision)
      where scope=$1 and p.mode='escalate_phone' and n.due_at<=now()
        and n.acknowledged_at is null and n.reminded_at is null
      for update of n,p skip locked
    ), slot as (
      insert into b_notification_phone_cooldown(scope,claimed_at)
      select $1,now() where exists(select 1 from due)
      on conflict(scope) do update set claimed_at=now()
      where b_notification_phone_cooldown.claimed_at <= now()-interval '1 hour' returning scope
    ) update b_notice n set reminded_at=now() from due,slot
      where n.scope=slot.scope and n.source=due.source and n.event_id=due.event_id`,
    [scope],
  );
  if (!claimed.rowCount) return;
  const { pbx } = await import("../voice/pbx.js");
  const call = await pbx<Call>("POST", "/v1/calls", {
    target: { type: "pstn", number },
    flow: "b-voice",
    timeout_s: 20,
    requested_by: { agent: "b", channel: "notification-reminder" },
  });
  // Never confirm a challenged dial, retry an ambiguous result, or include notice contents.
  if ("needsConfirmation" in call || "error" in call || call.target?.type !== "pstn" || call.target.number !== number) return;
  const { leaveOpening } = await import("../voice/call-ends.js");
  await leaveOpening(call, "You have unacknowledged updates. Please check your commitments inbox.", "notification-reminder", 20);
}

/** Claim before sending: a missed reminder remains in the inbox, never redialed. */
export async function remindOwner() {
  if (process.env.VERCEL_ENV !== "production" || !ownerSlackId) return;
  await Promise.all([remindBySlack(), remindByPhone()]);
}
