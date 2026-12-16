// Per-Slack-user daily cap on model spend, since the reply gate let every Slack user in (2026-12-10).
// hooks/quota.ts adds each model run's AI Gateway cost to the caller's row for the UTC day; the Slack
// channel refuses a new turn once a guest's row reaches the cap. The owner is never capped.
import { db } from "../db.js";
import { ownerSlackId } from "../owner.js";

/** Daily cap per guest in US dollars. B_SLACK_DAILY_CAP_USD overrides it; 0 refuses every guest. */
export function dailyCapUsd(): number {
  const raw = Number(process.env.B_SLACK_DAILY_CAP_USD);
  return process.env.B_SLACK_DAILY_CAP_USD && Number.isFinite(raw) && raw >= 0 ? raw : 1;
}

const spend = () =>
  db(
    "slack-spend",
    `create table if not exists b_slack_spend (
  day date not null, user_id text not null, usd double precision not null default 0, turns integer not null default 0,
  primary key (day, user_id)
)`,
  );

const today = () => new Date().toISOString().slice(0, 10);

export async function recordSpend(userId: string, usd: number) {
  await (
    await spend()
  ).query(
    `insert into b_slack_spend (day, user_id, usd, turns) values ($1, $2, $3, 1)
     on conflict (day, user_id) do update set usd = b_slack_spend.usd + excluded.usd, turns = b_slack_spend.turns + 1`,
    [today(), userId, usd],
  );
}

/** True when a guest has spent the day's cap. Fails open: a database error never silences b. */
export async function overCap(userId: string): Promise<boolean> {
  if (userId === ownerSlackId) return false;
  try {
    const { rows } = await (
      await spend()
    ).query<{ usd: number }>("select usd from b_slack_spend where day = $1 and user_id = $2", [today(), userId]);
    return Number(rows[0]?.usd ?? 0) >= dailyCapUsd();
  } catch {
    return false;
  }
}

/** Today's spend per Slack user, highest first, as Slack text. */
export async function spendReport(): Promise<string> {
  const { rows } = await (
    await spend()
  ).query<{ user_id: string; usd: number; turns: number }>(
    "select user_id, usd, turns from b_slack_spend where day = $1 order by usd desc",
    [today()],
  );
  const cap = dailyCapUsd();
  if (rows.length === 0) return `no model spend recorded today (${today()} UTC). guest cap: $${cap.toFixed(2)}`;
  const lines = rows.map(
    (r) =>
      `<@${r.user_id}>: $${Number(r.usd).toFixed(4)} over ${r.turns} model runs${r.user_id === ownerSlackId ? " (owner, no cap)" : Number(r.usd) >= cap ? " (capped)" : ""}`,
  );
  return `spend today (${today()} UTC), guest cap $${cap.toFixed(2)}:\n${lines.join("\n")}`;
}
