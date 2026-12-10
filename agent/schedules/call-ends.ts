import { defineSchedule } from "eve/schedules";

// Every 2 minutes, wakes phone calls that have ended and text turns that promised a message they never
// sent, so b keeps what it promised.
// Plain code; a model only runs for a call that actually ended.
export default defineSchedule({
  cron: "*/2 * * * *",
  run({ waitUntil }) {
    if (!process.env.B_VOICE_TOKEN) return;
    waitUntil(
      fetch(`${process.env.B_PUBLIC_URL ?? "https://b.raygen.dev"}/eve/v1/voice/ended`, {
        method: "POST",
        headers: { authorization: `Bearer ${process.env.B_VOICE_TOKEN}` },
      }).then(async (res) => console.log("call-ends", res.status, await res.text())),
    );
  },
});
