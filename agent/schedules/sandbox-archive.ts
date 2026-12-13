import { defineSchedule } from "eve/schedules";

// Every 5 minutes, prunes and archives session sandbox snapshots (see lib/sandbox-archive.ts) so
// sandbox snapshot storage never fills the Vercel plan. Plain code; no model runs.
export default defineSchedule({
  cron: "*/5 * * * *",
  run({ waitUntil }) {
    // Daytona sessions stop with their disk instead of taking a Vercel snapshot, so with that
    // provider selected there is nothing here to prune and the sweep would only spend API calls.
    if (process.env.B_SANDBOX_PROVIDER?.trim().toLowerCase() === "daytona") return;
    waitUntil(
      import("../lib/sandbox-archive.js")
        .then(({ archiveOldSnapshots }) => archiveOldSnapshots())
        .then((result) => console.log("sandbox-archive", JSON.stringify(result)))
        .catch((error) => console.error("sandbox-archive failed", error)),
    );
  },
});
