import { defineSchedule } from "eve/schedules";

// Every 5 minutes: restarts any source listener b hasn't heard from in 10 minutes, such as after its
// Satellite rebooted or its stream went quiet. Plain code; no model runs.
export default defineSchedule({
  cron: "*/5 * * * *",
  run({ waitUntil }) {
    waitUntil(import("../lib/satellites/source-listener.js").then((l) => l.superviseListeners()));
  },
});
