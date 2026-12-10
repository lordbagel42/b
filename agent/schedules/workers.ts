import { defineSchedule } from "eve/schedules";

// Every 5 minutes, retries worker reports whose delivery failed when the worker finished. Plain
// code; a model only runs when a report is actually waiting.
export default defineSchedule({
  cron: "*/5 * * * *",
  run({ waitUntil }) {
    waitUntil(
      fetch(`${process.env.B_PUBLIC_URL ?? "https://b.raygen.dev"}/eve/v1/workers/deliver`, { method: "POST" }).then(async (res) => {
        const body = await res.text();
        if (!res.ok || body !== '{"delivered":[]}') console.log("workers", res.status, body);
      }),
    );
  },
});
