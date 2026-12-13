import { defineChannel, GET } from "eve/channels";

import { snapshot } from "../lib/mc.js";
import { checkSecret, getSatellite } from "../lib/satellites.js";
import { workerDb } from "../lib/workers.js";

// What the mission-control TUI on inspiron's screen polls: the fleet, the board, and real recent
// activity. Authenticated as a paired Satellite (id + its pairing secret from
// /etc/b-satellite/config.json), so no new shared secret has to exist anywhere.
async function paired(request: Request) {
  const id = request.headers.get("x-satellite-id")?.trim() ?? "";
  const secret = request.headers.get("x-satellite-secret")?.trim() ?? "";
  if (!id || !secret) return null;
  const sat = await getSatellite(id).catch(() => null);
  if (!sat || sat.status !== "paired" || !(await checkSecret(sat, secret))) return null;
  return sat;
}

// DELETE ME: temporary read-only dump of the worker card columns, for diagnosing a card that
// stopped being refreshed.
async function cards(request: Request) {
  const db = await workerDb();
  const ids = (new URL(request.url).searchParams.get("ids") ?? "").split(",").filter(Boolean);
  const workers = await db.query(
    `select id,env,status,turn_key,card_thread,card_group,card_ts,card_lease,card_synced,updated_at,
       now() as db_now, (card_thread is not null) as has_thread, (card_group is null) as no_group,
       (card_lease is null or card_lease<now()) as lease_free, (card_synced is null or updated_at>card_synced) as dirty
     from b_worker where ($1::text[] = '{}' or id = any($1::text[])) order by updated_at desc limit 20`,
    [ids],
  );
  const rows = await db.query(
    `select group_key,env,ts,thread,lease,synced,(lease is null or lease<now()) as lease_free from b_worker_card order by synced desc nulls first limit 20`,
  );
  return Response.json({ workers: workers.rows, cards: rows.rows }, { headers: { "cache-control": "no-store" } });
}

export default defineChannel({
  routes: [
    GET("/eve/v1/mc/cards", async (request) => ((await paired(request)) ? cards(request) : new Response("unauthorized", { status: 401 }))),
    GET("/eve/v1/mc", async (request) => {
      const sat = await paired(request);
      if (!sat) return new Response("unauthorized", { status: 401 });
      const since = new URL(request.url).searchParams.get("since");
      const snap = await snapshot(since && /^\d{4}-\d{2}-\d{2}T/.test(since) ? since : null);
      return Response.json({ satellite: sat.name, ...snap }, { headers: { "cache-control": "no-store" } });
    }),
  ],
});
