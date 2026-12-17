import { defineSchedule } from "eve/schedules";

// Every 15 minutes, stamps closed_at on pages past their deadline so a stale row says why it stopped
// taking taps, and edits the posted line of any credential page that expired unsaved, so a "waiting
// for you to save" never sits there forever. Plain code; no model runs.
export default defineSchedule({
  cron: "*/15 * * * *",
  run({ waitUntil }) {
    waitUntil(
      (async () => {
        const { closeExpiredPages, expiredNotices } = await import("../lib/pages/pages.js");
        const { resolveNotice } = await import("../lib/cards/credential-notice.js");
        await closeExpiredPages();
        for (const { id, notice } of await expiredNotices()) await resolveNotice(id, "expired", notice);
      })().catch((error) => console.error("credential-pages sweep failed", error)),
    );
  },
});
