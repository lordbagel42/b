import { defineSchedule } from "eve/schedules";

// Refreshes the atlas and the Home Assistant event index every 30 minutes. Plain code, no model calls.
export default defineSchedule({
  cron: "*/30 * * * *",
  run({ waitUntil }) {
    waitUntil(
      import("../lib/atlas/collectors/index.js")
        .then(({ collectAll }) => collectAll())
        .then((results) => console.log("collectors", JSON.stringify(results))),
    );
    waitUntil(
      import("../lib/atlas/home-events.js")
        .then(({ indexEvents }) => indexEvents())
        .then((result) => console.log("home_events", JSON.stringify(result)))
        .catch((error) => console.error("home_events failed", error)),
    );
  },
});
