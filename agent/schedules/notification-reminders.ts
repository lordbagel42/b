import { defineSchedule } from "eve/schedules";

export default defineSchedule({
  cron: "*/5 * * * *",
  async run() {
    const { remindOwner } = await import("../lib/notifications.js");
    await remindOwner();
  },
});
