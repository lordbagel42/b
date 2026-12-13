import { defineSchedule } from "eve/schedules";
import { wakeWorkers } from "../lib/worker-delivery";

// Every minute: retries worker reports whose delivery failed when the worker finished, and sweeps
// the activity cards. The sweep is what keeps a running job's card honest, because a card is only
// rewritten when a step lands and one long call can leave it frozen for the whole run. Both are
// plain code; a model only runs when a report is actually waiting.
export default defineSchedule({
  cron: "* * * * *",
  run({ waitUntil }) {
    waitUntil(wakeWorkers());
    waitUntil(import("../lib/worker-card.js").then((cards) => cards.sweepCards()));
  },
});
