import { defineSchedule } from "eve/schedules";

// Every 5 minutes, prunes and archives session sandbox snapshots (see lib/sandbox-archive.ts) so
// sandbox snapshot storage never fills the Vercel plan. Plain code; no model runs.
export default defineSchedule({
  cron: "*/5 * * * *",
  run({ waitUntil }) {
    waitUntil(
      import("../lib/sandbox-archive.js")
        .then(({ archiveOldSnapshots }) => archiveOldSnapshots())
        .then((result) => console.log("sandbox-archive", JSON.stringify(result)))
        .catch((error) => console.error("sandbox-archive failed", error)),
    );
  },
});
