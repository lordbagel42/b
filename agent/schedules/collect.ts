import { defineSchedule } from "eve/schedules";

// Refreshes the atlas every 30 minutes. Plain code, no model calls.
export default defineSchedule({
  cron: "*/30 * * * *",
  run({ waitUntil }) {
    waitUntil(
      import("../lib/collectors/index.js")
        .then(({ collectAll }) => collectAll())
        .then((results) => console.log("collectors", JSON.stringify(results))),
    );
  },
});
