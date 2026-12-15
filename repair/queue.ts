import { randomUUID } from "node:crypto";
import { reportsDb } from "../agent/lib/reports.js";
import { escapeMrkdwn, noticeMessage } from "../agent/lib/notice-card.js";
import { ownerSlackId } from "../agent/lib/owner.js";
import { advance, type Job } from "./factory.js";

type Row = Job & { note: string | null; card: { channel: string; ts: string } | null; notified: boolean; interrupted: boolean };
const labels: Record<string, string> = {
  queued: "Starting workspace",
  plan: "Restarting with fx",
  code: "fx is working",
  reply: "Continuing with your reply",
  review: "Independent review",
  verify: "Testing in Sandbox",
  "awaiting-approval": "Ready for your review",
  approved: "Approved for release",
  watch: "Checking deployment",
  recovering: "Rolling back",
  halt: "Release paused",
  shipped: "Live",
  "needs-info": "Needs attention",
};
export function progress(job: Row) {
  const status = [labels[job.phase], job.kind, job.id];
  return noticeMessage(
    {
      title: job.title || job.id,
      status,
      body: escapeMrkdwn(job.note || "Finding the affected code."),
      details: job.evidence.tests?.length ? [`Regression: ${job.evidence.tests.join(", ")}`] : [],
    },
    status.join(" · "),
  );
}

async function notify(job: Row) {
  if (!ownerSlackId) throw Error("missing owner");
  const { getToken } = await import("@vercel/connect");
  const token = await getToken("slack/b", { subject: { type: "app" } });
  const response = await fetch(`https://slack.com/api/${job.card ? "chat.update" : "chat.postMessage"}`, {
    method: "POST",
    signal: AbortSignal.timeout(5000),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ ...job.card, channel: job.card?.channel ?? ownerSlackId, ...progress(job) }),
  });
  const data = await response.json();
  if (!data.ok || !data.ts || !data.channel) throw Error("card failed");
  return { ts: data.ts, channel: data.channel };
}

export async function tick(run = advance, post = notify) {
  const db = await reportsDb();
  const lease = randomUUID();
  // Don't skip a leased row: the next release must wait for the first one's production check. A job
  // whose fx run is still going waits out a short cooldown (lease null, lease_until set) so others go first.
  const result = await db.query<Row>(
    `with first as (
    select j.report_id,j.lease is not null as interrupted from b_repair j join b_report r on j.report_id=r.id
    where r.delivery='factory' and (j.phase in ('watch','recovering','halt')
      or ($2 and j.phase in ('queued','clarify','reply','plan','code','review','verify','approved') and (j.lease is not null or j.lease_until is null or j.lease_until<now()))
      or (not j.notified and j.phase in ('shipped','needs-info','awaiting-approval') and (j.lease_until is null or j.lease_until<now())))
    order by case when j.phase in ('watch','recovering','halt') then 0 when j.lease is not null then 1
      when j.phase in ('queued','clarify','approved','reply') then 3 when j.phase='code' then 4 else 2 end,j.updated_at,j.report_id limit 1 for update of j
  ) update b_repair j set lease=$1,lease_until=now()+case when j.phase='verify' then interval '40 minutes' else interval '12 minutes' end
    from first f,b_report r
    where f.report_id=j.report_id and r.id=j.report_id and (j.lease_until is null or j.lease_until<now() or j.lease is null)
    and not (j.phase='halt' and j.notified)
    returning r.id,r.title,r.details,r.kind,r.session_id,r.note,j.phase,j.evidence,j.card,j.notified,f.interrupted`,
    [lease, process.env.B_REPAIR_INTAKE !== "off"],
  );
  const job = result.rows[0];
  if (!job) return;
  const save = async (phase: string, note: string) => {
    const status =
      phase === "halt" || phase === "awaiting-approval" ? "needs-info" : phase === "shipped" || phase === "needs-info" ? phase : "open";
    const saved = await db.query(
      `with saved as (update b_repair set phase=$3,evidence=$4,source_sha=$5,updated_at=now(),notified=false
      where report_id=$1 and lease=$2 and lease_until>now() returning report_id)
      update b_report set status=$6,note=$7,updated_at=now() where id in (select report_id from saved)`,
      [job.id, lease, phase, JSON.stringify(job.evidence), job.evidence.base ?? null, status, note],
    );
    if (saved.rowCount !== 1) throw Error("lost lease");
    Object.assign(job, { phase, note, notified: false });
  };
  const terminal = () => ["needs-info", "shipped", "halt", "awaiting-approval"].includes(job.phase);
  const watching = () => ["watch", "recovering"].includes(job.phase);
  let waiting = false;
  try {
    if (!terminal()) {
      // Workspace stages are idempotent and pick up where they stopped. Verification and release aren't.
      if (job.interrupted && ["verify", "approved"].includes(job.phase))
        await save("needs-info", `Interrupted during ${job.phase}. Check the report before retrying.`);
      else waiting = (await run(job, save)) === "wait";
    }
  } catch (error) {
    console.error("factory stage failed", job.id, job.phase);
    if (watching()) {
      job.evidence.healthy = undefined;
      job.evidence.failed = 0;
      await save(job.phase, "Waiting for a confirmed production check.");
    } else
      await save(
        "needs-info",
        error instanceof Error && /^repair sandbox failed: [a-z ]+$/.test(error.message)
          ? error.message
          : `Stopped during ${job.phase}. Check the factory configuration and report before retrying.`,
      );
  }
  if (!job.notified) {
    try {
      job.card = await post(job);
      job.notified = true;
    } catch {
      console.error("factory notification failed", job.id);
    }
  }
  await db.query(
    `update b_repair set lease=null,lease_until=case when $5 then now()+interval '10 minutes' when $6 then now()+interval '2 minutes' end,
    card=$3,notified=$4 where report_id=$1 and lease=$2`,
    [job.id, lease, JSON.stringify(job.card), job.notified, terminal() && !job.notified, waiting],
  );
}
