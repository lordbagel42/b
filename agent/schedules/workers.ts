import { defineSchedule } from "eve/schedules";
import { wakeWorkers } from "../lib/worker-delivery";

// Every 5 minutes, retries worker reports whose delivery failed when the worker finished. Plain
// code; a model only runs when a report is actually waiting.
export default defineSchedule({
  cron: "*/5 * * * *",
  run({ waitUntil }) {
    waitUntil(wakeWorkers());
  },
});
