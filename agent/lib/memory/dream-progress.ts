import { db } from "../db.js";
import { DEEP_MAX_CHARS, DEFAULT_MAX_CHARS } from "./dream.js";
import { between } from "./transcripts.js";

// The applied cursor and the reader's provisional high-water mark are distinct:
// a crash while filing findings must replay them, never silently lose them.
const progress = () =>
  db(
    "dream-progress",
    `create table if not exists b_dream_progress (
  singleton boolean primary key default true check (singleton),
  applied timestamptz not null, pending timestamptz, run text,
  attempted timestamptz, status text, lag_alert timestamptz
);
alter table b_dream_progress add column if not exists deep_day text,
  add column if not exists pending_day text,
  add column if not exists deep_resume timestamptz`,
  );

const boise = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Boise",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  hourCycle: "h23",
});

// The first scheduled read after 03:00 local owns the deep pass. A missed slot remains
// due; only an applied, untruncated report counts. Partial deep reads resume even when
// their prefix lies entirely behind the routine cursor.
export function scheduledWindow(applied: Date, lastDay: string | null, resume: Date | null, now: Date) {
  const { year, month, day, hour } = Object.fromEntries(boise.formatToParts(now).map(({ type, value }) => [type, value]));
  const today = `${year}-${month}-${day}`;
  const yesterday = new Date(Date.parse(today) - 86_400_000).toISOString().slice(0, 10);
  const overdue = lastDay !== null && lastDay < yesterday;
  const deep = !!resume || overdue || (Number(hour) >= 3 && (!lastDay || lastDay < today));
  const start = resume?.getTime() ?? (deep ? Math.min(applied.getTime(), now.getTime() - 86_400_000) : applied.getTime());
  return { since: new Date(start).toISOString(), deepDay: deep ? today : null, maxChars: deep ? DEEP_MAX_CHARS : DEFAULT_MAX_CHARS };
}

export function lagging(oldest: string | undefined, lastAlert: Date | null, now: number) {
  const sixHours = 6 * 60 * 60_000;
  return !!oldest && now - Date.parse(oldest) >= sixHours && (!lastAlert || now - lastAlert.getTime() >= sixHours);
}

export async function startDream(since: string, run: string) {
  const pool = await progress();
  const {
    rows: [state],
  } = await pool.query(
    `insert into b_dream_progress (applied, run, attempted, status)
    values ($1, $2, now(), 'reading') on conflict (singleton) do update set
    run = excluded.run, attempted = now(), pending = null, pending_day = null, status = 'reading'
    returning applied, lag_alert, deep_day, deep_resume, attempted`,
    [since, run],
  );
  const applied: Date = state.applied;
  // An idle owner isn't a backlog. Ignore the intentionally repeated boundary millisecond.
  const [oldest] = await between({ since: new Date(applied.getTime() + 1).toISOString(), limit: 1 });
  const alert = lagging(oldest?.at, state.lag_alert, Date.now());
  if (alert) {
    console.warn("dream_lag " + JSON.stringify({ applied, oldest: oldest.at }));
    await pool.query("update b_dream_progress set lag_alert = now() where run = $1", [run]);
  }
  return { ...scheduledWindow(applied, state.deep_day, state.deep_resume, state.attempted), lagAlert: alert ? oldest.at : null };
}

export async function stageDream(run: string, status: string, through: string, deepDay: string | null) {
  const pool = await progress();
  await pool.query(
    `update b_dream_progress set status = $2, pending_day = $4,
    pending = case when $2 = 'failed' then null else $3::timestamptz end where run = $1 and status = 'reading'`,
    [run, status, through, deepDay],
  );
}

export async function applyDream(run: string) {
  const pool = await progress();
  const {
    rows: [row],
  } = await pool.query(
    `update b_dream_progress set applied = greatest(applied, pending),
    deep_day = case when status = 'completed' and pending_day is not null then pending_day else deep_day end,
    deep_resume = case when status = 'applied' then deep_resume when status = 'partial' and pending_day is not null then pending end,
    status = 'applied' where run = $1 and pending is not null returning applied`,
    [run],
  );
  if (!row) throw new Error("No successful read for this run; leave the cursor unchanged.");
  return { applied: row.applied.toISOString() };
}
