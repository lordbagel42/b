import { defineSchedule } from "eve/schedules";

// Every 10 minutes, embeds note chunks the BGE index doesn't have yet: the first runs backfill the
// whole memory, and later ones catch the dream's rewrites, so recall can answer from BGE
// (lib/memory/bge.ts). Plain code, no model.
export default defineSchedule({
  cron: "*/10 * * * *",
  run({ waitUntil }) {
    waitUntil(
      import("../lib/memory/bge.js")
        .then(({ indexNotes }) => indexNotes(4 * 60_000))
        .catch((error) => console.error("memory_bge_index failed", error)),
    );
  },
});
