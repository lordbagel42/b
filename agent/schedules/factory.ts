import { defineSchedule } from "eve/schedules";

export default defineSchedule({
  cron: "* * * * *",
  run({ waitUntil }) {
    if (process.env.VERCEL_ENV === "production") waitUntil(import("../../repair/queue.js").then(({ tick }) => tick()));
  },
});
