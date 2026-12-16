import { defineChannel, GET } from "eve/channels";

import { snapshot } from "../lib/mission-control/mc.js";
import { checkSecret, getSatellite } from "../lib/satellites/satellites.js";

// What the mission-control TUI on inspiron's screen polls: the fleet, the board, and real recent
// activity. Authenticated as a paired Satellite (id + its pairing secret from
// /etc/b-satellite/config.json), so no new shared secret has to exist anywhere.
export default defineChannel({
  routes: [
    GET("/eve/v1/mc", async (request) => {
      const id = request.headers.get("x-satellite-id")?.trim() ?? "";
      const secret = request.headers.get("x-satellite-secret")?.trim() ?? "";
      if (!id || !secret) return new Response("unauthorized", { status: 401 });
      const sat = await getSatellite(id).catch(() => null);
      if (!sat || sat.status !== "paired" || !(await checkSecret(sat, secret))) {
        return new Response("unauthorized", { status: 401 });
      }
      const since = new URL(request.url).searchParams.get("since");
      const snap = await snapshot(since && /^\d{4}-\d{2}-\d{2}T/.test(since) ? since : null);
      return Response.json(
        { satellite: sat.name, ...snap },
        { headers: { "cache-control": "no-store" } },
      );
    }),
  ],
});
