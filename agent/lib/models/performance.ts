// Keep only operation keys, outcomes and clocks. The conversation log can't measure
// delivery: its outbound rows are generated text, not channel acknowledgements.
type Kind = "turn" | "model" | "tool" | "slack" | "send";
export type Sample = {
  kind: Kind | "pre_model" | "recall" | "voice_queue" | "voice_stt_wait" | "voice_to_speech" | "voice_tts" | "voice_first_audio";
  key: string;
  outcome: string;
  ms: number | null;
  at: number;
  turnKey?: string;
  label?: string;
};

async function pool() {
  const { db } = await import("../db.js");
  return db(
    "performance",
    `create table if not exists b_performance (
    kind text not null, key text not null, outcome text not null, ms bigint, at timestamptz not null,
    primary key(kind, key)
  ); alter table b_performance add column if not exists turn_key text, add column if not exists label text;
  create index if not exists b_performance_at on b_performance(at);
  delete from b_performance where at < now() - interval '7 days';`,
  );
}

export async function saveSamples(samples: Sample[]) {
  if (!samples.length || !process.env.POSTGRES_URL) return;
  try {
    await (
      await pool()
    ).query(
      `insert into b_performance (kind,key,outcome,ms,at,turn_key,label)
      select kind,key,outcome,ms,to_timestamp(at / 1000.0),"turnKey",label
      from jsonb_to_recordset($1::jsonb) as s(kind text,key text,outcome text,ms bigint,at bigint,"turnKey" text,label text)
      on conflict do nothing`,
      [JSON.stringify(samples)],
    );
  } catch {
    console.warn("performance samples unavailable");
  }
}

// Persist in Slack channel state, not a process-local clock: delivery can cross workers.
export type ReplyClock = { started: number; first?: number; sendMs?: number; failed?: boolean };

export function markReply(clock: ReplyClock | undefined, sendStarted: number, ok: boolean) {
  if (!clock || clock.first !== undefined) return;
  if (!ok) {
    clock.failed = true;
    return;
  }
  const now = Date.now();
  if (sendStarted < clock.started || now < sendStarted) return;
  clock.first = now;
  clock.sendMs = now - sendStarted;
}

export function finishReply(clock: ReplyClock | undefined, session: string, turn: string) {
  if (!clock) return Promise.resolve();
  const key = JSON.stringify([session, turn]);
  const at = clock.first ?? Date.now();
  const outcome = clock.first !== undefined ? "completed" : clock.failed ? "failed" : "unobserved";
  return saveSamples([
    { kind: "slack", key, at, outcome, ms: clock.first === undefined ? null : at - clock.started },
    ...(clock.sendMs === undefined ? [] : [{ kind: "send" as const, key, at, outcome, ms: clock.sendMs }]),
  ]);
}

export type Stats = { total: number; failed: number; other: number; timed: number; median: number | null; p95: number | null };
export type Performance = Partial<Record<Kind | "satellite", Stats>>;

// Aggregate on the server; never fetch commands, outputs, identities or session keys.
const stats = `count(*)::int total, count(*) filter(where outcome='failed')::int failed,
  count(*) filter(where outcome not in ('completed','failed'))::int other,
  count(ms) filter(where outcome='completed')::int timed,
  percentile_disc(0.5) within group(order by ms) filter(where outcome='completed')::float8 median,
  percentile_disc(0.95) within group(order by ms) filter(where outcome='completed')::float8 p95`;

// The first model start labels the turn. Keep missing starts separate: a worker or a
// compaction without a match must never inflate the latency someone sees in chat.
export async function optimizerSummary() {
  if (!process.env.POSTGRES_URL) throw new Error("Performance storage unavailable");
  const db = await pool();
  const { rows } = await db.query(`with recent as (
    select *, coalesce(turn_key, key) as turn_ref from b_performance where at >= now() - interval '24 hours'
  ), measured as (
    select case when starts_with(e.kind, 'voice_') then 'voice:' || e.label else coalesce(p.label, 'unclassified') end as workload, e.*,
      lag(e.at) over w as previous_end, lag(e.kind) over w as previous_kind
    from recent e left join recent p on p.kind = 'pre_model' and p.key = e.turn_ref
    window w as (partition by e.turn_ref, (e.kind in ('model','tool')) order by e.at, e.kind)
  ), phases as (
    select workload, kind, outcome, ms, turn_ref from measured
    union all
    select workload, 'after_tool', 'completed', round(extract(epoch from at - previous_end)*1000)-ms, turn_ref
    from measured where kind = 'model' and previous_kind = 'tool' and ms is not null
      and at - previous_end >= ms * interval '1 millisecond'
  ), tools as (
    select workload, 'tool:' || label as kind, ${stats}, count(distinct turn_ref)::int turns, sum(ms)::float8 as "totalMs"
    from measured where kind = 'tool' and label is not null and workload in ('slack','voice','sms','imessage','whatsapp')
    group by workload, label order by "totalMs" desc nulls last limit 10
  )
  select workload, kind, ${stats}, count(distinct turn_ref)::int turns, sum(ms)::float8 as "totalMs"
  from phases group by workload, kind
  union all select * from tools order by workload, kind`);
  return rows;
}

export async function performanceSummary(): Promise<Performance> {
  if (!process.env.POSTGRES_URL) throw new Error("Performance storage unavailable");
  const db = await pool();
  const { rows } = await db.query(`select kind, ${stats} from b_performance
    where at >= now() - interval '24 hours' and kind not in ('pre_model','recall') group by kind`);
  const result: Performance = Object.fromEntries(rows.map(({ kind, ...values }) => [kind, values]));
  // Existing satellite traces predate this dashboard. A fresh install may have none.
  try {
    const traces = await db.query(`select ${stats} from (
      select case when failed then 'failed' else 'completed' end outcome,
        round(extract(epoch from finished_at - started_at) * 1000) ms
      from satellite_trace where kind in ('activity','tool') and failed is not null
        and finished_at >= now() - interval '24 hours'
    ) as calls`);
    result.satellite = traces.rows[0];
  } catch (error) {
    if ((error as { code?: string }).code !== "42P01") throw error;
  }
  return result;
}
