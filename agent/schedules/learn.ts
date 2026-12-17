import { defineSchedule } from "eve/schedules";

// Every 5 minutes, learns from finished turns whose /eve/v1/learn ping didn't get through
// (lib/abilities/learn-queue.ts). Plain code; a model only runs when a turn is waiting.
export default defineSchedule({
  cron: "*/5 * * * *",
  run({ waitUntil }) {
    waitUntil(
      import("../lib/abilities/learn-queue.js")
        .then(({ drain }) => drain())
        .then((done) => done.length && console.log("learn sweep", JSON.stringify(done))),
    );
  },
});
