// Finished turns waiting for the learner. eve runs a memory capture inside the step that settles a
// turn, so a model call there would hold up their next message; on a phone call that's a pause they
// hear. The capture only queues the turn here and pings /eve/v1/learn (channels/learn.ts), which
// answers at once and learns in the background. The collect schedule sweeps anything a ping missed.

import type { Turn } from "./learn.js";
import { db as open } from "./db.js";

const db = () =>
  open(
    "learn-queue",
    `create table if not exists b_learn (
       id text primary key,
       now jsonb not null,
       previous jsonb,
       created_at timestamptz not null default now(),
       claimed_until timestamptz,
       done_at timestamptz
     );
     create index if not exists b_learn_open on b_learn (created_at) where done_at is null;`,
  );

export async function enqueue(id: string, now: Turn, previous: Turn | null) {
  await (await db()).query(`insert into b_learn (id, now, previous) values ($1, $2, $3) on conflict (id) do nothing`, [
    id,
    JSON.stringify(now),
    previous ? JSON.stringify(previous) : null,
  ]);
}

/** Takes up to `limit` waiting turns for five minutes; a crashed run's turns come back after that. */
export async function claim(limit: number) {
  const { rows } = await (await db()).query(
    `update b_learn set claimed_until = now() + interval '5 minutes'
     where id in (
       select id from b_learn
       where done_at is null and (claimed_until is null or claimed_until < now()) and created_at > now() - interval '1 day'
       order by created_at limit $1 for update skip locked
     )
     returning id, now, previous`,
    [limit],
  );
  return rows as { id: string; now: Turn; previous: Turn | null }[];
}

export async function finish(id: string) {
  await (await db()).query(`update b_learn set done_at = now() where id = $1`, [id]);
}

/** Learns from every waiting turn; called by the /learn route and the sweep. */
export async function drain() {
  const { learnFromTurn, reviewCorrection } = await import("./learn.js");
  const done: string[] = [];
  for (const job of await claim(5)) {
    const results = await Promise.allSettled([
      learnFromTurn(job.now).then(
        (learned) =>
          learned && console.log(`ability_learned ${JSON.stringify({ slug: learned.ability.slug, replaced: learned.replaced, phrase: learned.phrase })}`),
      ),
      job.previous
        ? reviewCorrection(job.previous, job.now).then((corrected) => corrected && console.log(`ability_corrected ${JSON.stringify(corrected)}`))
        : null,
    ]);
    for (const result of results) if (result.status === "rejected") console.error("learning from a turn failed", job.id, result.reason);
    await finish(job.id);
    done.push(job.id);
  }
  return done;
}
