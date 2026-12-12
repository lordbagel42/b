// Finished turns waiting for the learner. eve runs a memory capture inside the step that settles a
// turn, so a model call there would hold up their next message; on a phone call that's a pause they
// hear. The capture only queues the turn here and pings /eve/v1/learn (channels/learn.ts), which
// answers at once and learns in the background. The collect schedule sweeps anything a ping missed.

import type { Turn } from "./learn.js";
import type { Phrase } from "./abilities.js";
import { db as open } from "./db.js";

const MAX_ATTEMPTS = 5;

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
     alter table b_learn
       add column if not exists learned boolean not null default false,
       add column if not exists mapping jsonb,
       add column if not exists reviewed boolean not null default false,
       add column if not exists attempts int not null default 0;
     create index if not exists b_learn_open on b_learn (created_at) where done_at is null;`,
  );

export async function enqueue(id: string, now: Turn, previous: Turn | null) {
  await (
    await db()
  ).query(`insert into b_learn (id, now, previous) values ($1, $2, $3) on conflict (id) do nothing`, [
    id,
    JSON.stringify(now),
    previous ? JSON.stringify(previous) : null,
  ]);
}

/** Takes up to `limit` waiting turns for five minutes; a crashed run's turns come back after that. */
export async function claim(limit: number) {
  const { rows } = await (
    await db()
  ).query(
    `update b_learn set claimed_until = now() + interval '5 minutes', attempts = attempts + 1
     where id in (
       select id from b_learn
       where done_at is null and (claimed_until is null or claimed_until < now()) and created_at > now() - interval '1 day'
         and attempts < $2
       order by (previous is not null and not reviewed) desc, created_at limit $1 for update skip locked
     )
     returning id, now, previous, learned, reviewed, attempts, mapping`,
    [limit, MAX_ATTEMPTS],
  );
  return rows as {
    id: string;
    now: Turn;
    previous: Turn | null;
    learned: boolean;
    reviewed: boolean;
    attempts: number;
    mapping: (Phrase & { updated: string }) | null;
  }[];
}

export async function finish(id: string) {
  await (await db()).query(`update b_learn set done_at = now() where id = $1`, [id]);
}

/** Learns from every waiting turn; called by the /learn route and the sweep. */
export async function drain() {
  const { learnFromTurn, reviewCorrection } = await import("./learn.js");
  const done: string[] = [];
  // Claim just before starting so later jobs don't spend their lease waiting.
  for (let i = 0; i < 5; i++) {
    const [job] = await claim(1);
    if (!job) break;
    const pool = await db();
    const pending = [];
    if (job.previous && !job.reviewed) {
      pending.push(
        reviewCorrection(job.previous, job.now, job.id).then(async (corrected) => {
          await pool.query(`update b_learn set reviewed = true where id = $1`, [job.id]);
          if (corrected?.id) {
            const { notifyAbility } = await import("./ability-card.js");
            await notifyAbility(
              corrected.slug,
              corrected.retired
                ? "I retired this ability after two failures."
                : corrected.disabled
                  ? `I turned off “${corrected.phrase}” after your correction.`
                  : "I recorded your correction. No shortcut changed.",
            );
          }
        }),
      );
    }
    if (!job.learned) {
      const learn = async () => {
        const lib = await import("./abilities.js");
        let mapping = job.mapping;
        let slug = mapping?.slug;
        if (mapping) {
          // Don't restore a stale shortcut after the owner changed the ability between attempts.
          const { readFile } = await import("./memory-repo.js");
          const file = await readFile(lib.path(mapping.slug));
          const current = file && lib.parse(mapping.slug, file.content);
          if (!current || current.retired || current.updated !== mapping.updated) mapping = null;
        } else {
          const learned = await learnFromTurn(job.now);
          mapping = learned?.mapping ?? null;
          slug = learned?.ability.slug;
          if (mapping) await pool.query(`update b_learn set mapping = $2 where id = $1`, [job.id, JSON.stringify(mapping)]);
        }
        const saved = mapping && (await lib.recordPhrase(mapping));
        await pool.query(`update b_learn set learned = true, mapping = null where id = $1`, [job.id]);
        if (slug && (!job.mapping || mapping)) {
          const { notifyAbility } = await import("./ability-card.js");
          await notifyAbility(
            slug,
            saved ? `I learned to run this when you say “${mapping!.phrase}”.` : "I saved the steps without adding an instant shortcut.",
          );
        }
      };
      pending.push(learn());
    }
    const failures = (await Promise.allSettled(pending)).filter((result) => result.status === "rejected");
    if (failures.length) {
      console.error(
        "learning from a turn failed",
        job.id,
        job.attempts,
        failures.map((f) => f.reason),
      );
      if (job.attempts === MAX_ATTEMPTS) console.error("learning retries exhausted", job.id);
      continue;
    }
    await finish(job.id);
    done.push(job.id);
  }
  return done;
}
