import { defineSchedule } from "eve/schedules";

// Every 15 minutes, edits the posted line of any credential page that expired unsaved, so a
// "waiting for you to save" never sits there forever. Plain code; no model runs.
export default defineSchedule({
  cron: "*/15 * * * *",
  run({ waitUntil }) {
    waitUntil(
      (async () => {
        const { expiredNotices } = await import("../lib/pages.js");
        const { resolveNotice } = await import("../lib/credential-notice.js");
        for (const { id, notice } of await expiredNotices()) await resolveNotice(id, "expired", notice);
      })().catch((error) => console.error("credential-pages sweep failed", error)),
    );
  },
});
