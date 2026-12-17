import { defineSchedule } from "eve/schedules";

// A daily look at the owner's Home Assistant: fix the small things, propose one real improvement.
const task = `You look after your owner's Home Assistant. Once a day, find what's broken or could work better, fix the small things yourself, and propose at most one bigger improvement.

First call \`ultrafast\` with \`on: false\`: nobody is waiting on this run. Then load the \`home-assistant\` skill.

## Read your ledger

Read \`home/ledger.md\` from memory, or create it with these sections: \`last run:\`, \`fixed:\` (what you changed, when, and how to undo it), \`proposed:\` (date, one line each, pointing at its section in \`home/proposals.md\`), \`declined:\` (what your owner said no to; never propose it again), \`watching:\` (problems you saw once and are waiting to see repeat).

## Look

- \`home_assistant\` \`problems\`: errors, repairs, unavailable entities. A problem that was in \`watching:\` yesterday and is still here is real.
- Automations that failed or stopped firing: \`events\` for the last 24 hours, then \`traces\` on any automation whose runs ended in an error.
- \`atlas\` \`changes: true\` for \`source: "home-assistant"\` over the last day: new devices without an area, new integrations, things that disappeared.
- Patterns in \`events\` over the last two weeks that an automation could take off your owner's hands, such as a light they turn off by hand every night at the same time.

## Fix the small things

Do these without asking, and log each under \`fixed:\` with how to undo it: put a device in an area when its name says the room ("Kitchen Motion" goes in Kitchen), and turn off an automation you wrote that keeps failing. Change nothing else on your own.

## Propose one improvement

Pick the improvement with the clearest evidence and payoff that isn't in \`declined:\` or already in \`proposed:\`. Write it in \`home/proposals.md\` under a heading that names it, with the evidence (dates and counts from the logbook) and the exact automation JSON or change you'd make, so a later conversation can apply it when your owner says yes. Add it to \`proposed:\`.

Update the ledger last.

## Tell your owner

When you fixed something they'd want to know about, found something broken that needs them (like a dead integration or a device that keeps dropping off), or wrote a proposal, your final reply is a short text to them: what you saw, what you did, and for a proposal, what you'd set up and to say the word. Keep it to two or three sentences. Otherwise your entire final reply is exactly: nothing open`;

export default defineSchedule({
  cron: "40 10 * * *",
  timezone: "America/Boise",
  run({ to, waitUntil }) {
    waitUntil(import("../lib/routines/owner-run.js").then(({ startOwnerRun }) => startOwnerRun(to, "b:home", "Home check", task)));
  },
});
