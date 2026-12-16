// Finished turns waiting for the learner. eve runs a memory capture inside the step that settles a
// turn, so a model call there would hold up their next message; on a phone call that's a pause they
// hear. The capture only queues the turn here and pings /eve/v1/learn (channels/learn.ts), which
// answers at once and learns in the background. The learn schedule (schedules/learn.ts) sweeps
// anything a ping missed.

import type { Phrase } from "./abilities.js";
import type { Caller } from "../caller.js";
import { db as open } from "../db.js";
import type { Turn } from "./learn.js";
import { isOwner } from "../owner.js";
import { publicBase } from "../public-url.js";
import { saidIn, textOf, turnStart } from "../said.js";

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

type Message = { role: string; content: unknown; kind?: string; metadata?: Record<string, unknown> };

function saidAndReplied(messages: readonly Message[]) {
  const said = saidIn(messages.filter((m) => m.role === "user" && (m.kind === undefined || m.kind === "user")));
  const replied = textOf([...messages].reverse().find((m) => m.role === "assistant") ?? { role: "assistant", content: "" });
  return { said, replied };
}

// The owner asked for something live (not a worker, a worker's report, a webhook, or an eval), so b
// may learn from it: a phrase that runs an ability instantly is saved here, at once. Learning an
// ability and reviewing a correction need a model call, so they're queued and run from
// /eve/v1/learn without holding up their next message. See lib/abilities/learn.ts. Run from the memory
// capture once a turn completes (memory/memory.ts).
export async function queueTurn(ctx: {
  operationId: string;
  messages: readonly unknown[];
  turn: { id: string; input: readonly unknown[] };
  session: { auth: { current: Caller | null; steeredBy?: readonly unknown[] } };
}) {
  const caller = ctx.session.auth.current;
  // Imported here: the queue's workers (the /learn route, the sweep) need none of eve.
  const { isScheduleAuth } = await import("eve/schedules");
  const { isOwnRun } = await import("../caller.js");
  if (!caller || isScheduleAuth(caller) || !isOwner(caller) || ctx.session.auth.steeredBy?.length) return;
  if (["worker", "worker-report", "events", "eval"].includes(String(caller.attributes.via)) || isOwnRun(caller)) return;
  const messages = ctx.messages as Message[];
  const start = turnStart(messages, ctx.turn);
  const { turnOf, rememberPhrase } = await import("./learn.js");
  const { replied } = saidAndReplied(messages.slice(start));
  const now = turnOf(saidIn(ctx.turn.input), replied, messages.slice(start));

  const phrase = await rememberPhrase(now);
  if (phrase) console.log(`ability_phrase ${JSON.stringify({ phrase })}`);

  // The turn before this one, when it's still in the history, in case this message corrects it.
  const previousId = messages[start - 1]?.metadata?.["eve.turn"];
  const previousStart = previousId ? messages.findIndex((m) => m.metadata?.["eve.turn"] === previousId) : -1;
  const previous =
    previousStart >= 0
      ? (() => {
          const p = saidAndReplied(messages.slice(previousStart, start));
          return turnOf(p.said, p.replied, messages.slice(previousStart, start));
        })()
      : null;
  // Nothing for the learner: no connection call this turn, and no ability last turn to correct.
  const usedConnection = now.ran.some(
    (r) => r.ok && r.name.includes("__") && !r.name.startsWith("memory__") && !r.name.startsWith("eve__"),
  );
  const correctable = !!previous?.ran.some((r) => r.ok && r.name.startsWith("do_"));
  if (!usedConnection && !correctable) return;
  await enqueue(ctx.operationId, now, correctable ? previous : null);
  await fetch(`${publicBase()}/eve/v1/learn`, {
    method: "POST",
    signal: AbortSignal.timeout(2_000),
  }).catch(
    () => {}, // The sweep picks it up.
  );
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
    mapping: (Phrase & { updated: string; siblings?: { phrase: string; args: Record<string, unknown>; reply: string }[] }) | null;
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
          if (corrected?.id && (corrected.retired || corrected.disabled)) {
            const { notifyAbility } = await import("./ability-card.js");
            await notifyAbility(
              corrected.slug,
              corrected.retired
                ? "I retired this ability after two failures."
                : `I turned off “${corrected.phrase}” after your correction.`,
            );
          }
        }),
      );
    }
    if (!job.learned) {
      const learn = async () => {
        const lib = await import("./abilities.js");
        let mapping = job.mapping;
        if (mapping) {
          // Don't restore a stale shortcut after the owner changed the ability between attempts.
          const { readFile } = await import("../memory/memory-repo.js");
          const file = await readFile(lib.path(mapping.slug));
          const current = file && lib.parse(mapping.slug, file.content);
          if (!current || current.retired || current.updated !== mapping.updated) mapping = null;
        } else {
          const learned = await learnFromTurn(job.now);
          mapping = learned?.mapping ?? null;
          if (mapping) await pool.query(`update b_learn set mapping = $2 where id = $1`, [job.id, JSON.stringify(mapping)]);
        }
        if (mapping) {
          await lib.recordPhrase(mapping);
          for (const s of mapping.siblings ?? []) await lib.recordSibling({ ...s, slug: mapping.slug }, mapping.phrase);
        }
        await pool.query(`update b_learn set learned = true, mapping = null where id = $1`, [job.id]);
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
