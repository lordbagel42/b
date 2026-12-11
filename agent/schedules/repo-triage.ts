import { defineSchedule } from "eve/schedules";

import slack from "../channels/slack.js";
import { triageDue } from "../lib/repo-triage.js";

// Every few hours, wakes b to triage its own repo (lordbagel42/b) and post the summary to a Slack
// channel, where the judgement is worth having. This file only decides *when*: the look, the
// cleanup and the wording are the prompt below, run as an ordinary b turn with its real tools, so a
// repo that changes shape doesn't need a code change to be triaged well.
//
// Handler form rather than a markdown schedule for one reason: a scheduled run's send_message may
// only reach the owner (lib/outbound.ts), and this report belongs in a channel. Sending to the
// channel target starts the session *on* it, so b's reply is the post.
//
// Cron is hourly and lib/repo-triage.ts decides which ticks run, so the cadence is
// B_REPO_TRIAGE_HOURS (default 4, 0 disables) instead of an edit here.
const DEFAULT_CHANNEL = "C0CR44EV87L";

function reportChannel() {
  return process.env.B_REPO_TRIAGE_CHANNEL?.trim() || DEFAULT_CHANNEL;
}

function prompt() {
  const owner = process.env.B_OWNER_SLACK_ID ?? "U08R4KDL6UF";
  return `This is the repo-triage run: go through lordbagel42/b, b's own repo, and tell your owner what needs them.
Nobody is waiting on you, and your reply IS the message: it lands in the channel this session was started
on, as one Slack message. Write it as a message, not a report.

1. Call repo_triage with action "state" (branches [], force false). It returns every open PR with
   GitHub's own merge verdict, every open issue, and every branch sorted by what happened to its PR.
   That snapshot is the whole point: don't rebuild it by paging through the GitHub tools, and don't read
   PR bodies unless a merge verdict genuinely cannot be read without one.

2. Delete the dead branches. Call repo_triage action "delete_branches" with the names in state's
   deletable list, force false. The tool re-checks each one (not main, not protected, no open PR, has a
   merged PR) and refuses the rest, so pass the list and report what it kept and why. Never force: a
   branch without a merged PR is somebody's unfinished work, and naming it in the message is enough.

3. Triage the rest with judgement, not a dump. For each open PR: is it mergeable, and what is it
   waiting on, and from whom (you, your owner, or nothing)?
   - mergeable yes + mergeableState clean + checks pass = mergeable. Say that plainly.
   - blocked = a required review or check is missing. dirty = conflicts, needs a rebase.
     behind = out of date with main and GitHub won't update it by itself. unstable = checks failing.
     unknown = GitHub hadn't worked it out yet; say so instead of guessing.
   - A draft PR is not ready; say so in four words.
   - Anything untouched for days, or needing a decision only your owner can make (merging, model
     routing, money), goes at the top. Your own PRs don't need permission to be described honestly.
   - Issues: one line each, and only ones worth acting on. Say what would close it.

4. Post it: the one or two things that need them first, then a compact list, then what you did
   (branches deleted, anything kept and why). Tag <@${owner}> once, near the top, so it pings. Slack
   markdown, no headings, no tables: short lines, branch and PR names in backticks. Keep it under
   about fifteen lines unless there is genuinely more.

If nothing at all needs them: say the repo is quiet in two lines, tag them, and stop. Never open,
merge, close or comment on a PR from this run: it reports and cleans up dead branches, nothing else.
Don't DM them as well; this message is the report.`;
}

export default defineSchedule({
  cron: "0 * * * *",
  run({ to, waitUntil, appAuth }) {
    const now = new Date();
    if (!triageDue(now)) return;
    const channelId = reportChannel();
    waitUntil(
      to(slack, { channelId })
        // One session per run: a threadless Slack target derives its session from the key, so this
        // has to change every hour it fires.
        .send(prompt(), {
          auth: appAuth,
          title: "repo triage",
          idempotencyKey: `repo-triage:${now.toISOString().slice(0, 13)}`,
        })
        .then(() => console.log("repo-triage", channelId, now.toISOString()))
        .catch((error) => console.error("repo-triage failed", error)),
    );
  },
});
