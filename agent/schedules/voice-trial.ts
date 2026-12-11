import { defineSchedule } from "eve/schedules";

// One shot, not a recurring job: static schedules cannot disable themselves, so this fires every
// 15 minutes and lib/voice-trial.ts checks the window (and its marker) before doing any work.
// After the window it is a date check and nothing else, no DB call and no model call.
export default defineSchedule({
  cron: "*/15 * * * *",
  run({ waitUntil }) {
    waitUntil(
      import("../lib/voice-trial.js")
        .then(({ runVoiceTrial }) => runVoiceTrial())
        .then((r) => console.log("voice-trial", JSON.stringify(r)))
        .catch((error) => console.error("voice-trial failed", error)),
    );
  },
});
