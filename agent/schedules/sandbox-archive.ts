import { defineSchedule } from "eve/schedules";

// Every 20 minutes, copies session sandbox snapshots older than 2 hours to Blob and deletes them, so
// sandbox snapshot storage never fills the Vercel plan. Plain code; no model runs.
export default defineSchedule({
  cron: "*/20 * * * *",
  run({ waitUntil }) {
    waitUntil(
      import("../lib/sandbox-archive.js")
        .then(({ archiveOldSnapshots }) => archiveOldSnapshots())
        .then((result) => console.log("sandbox-archive", JSON.stringify(result)))
        .catch((error) => console.error("sandbox-archive failed", error)),
    );
  },
});
