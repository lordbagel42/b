// The flat-close check on real replies from production transcripts (2026-12-11 to 12-14): the
// shapes raygen flagged must trip it, and ordinary questions and b-shaped replies must not.
import assert from "node:assert/strict";
import { test } from "node:test";

import { flatClose } from "../agent/lib/slack/reply-tone.ts";

const flat = [
  // The reply in bug report r_e8e5a39907.
  "Not done, and that's the honest version: the rebuild renders nicely in a local browser, but it never touched your display and there's no PR.\n\nNothing was pushed or deployed. `/opt/b-canvas` still runs the old version, the screen is off, and mission control is untouched.\n\nI can have it finish the slideshow fix and get it onto the real screen, or drop this and leave the canvas as it was. Which?",
  "434 tests pass on the branch (main's 428 plus 6). CI was still queued when the worker finished, so i'd check that before merging. want me to?",
  "it hasn't touched real Slack yet, so a merge is where we find out how the card actually renders. want me to merge and watch it?",
  "now every one of those gets written down as a message from me, and i see it next time you talk to me there.\n\nwant me to push it to main?",
  "two things to decide: it caches for 5 min now where the old page was `no-store`, and previews are skipped on this project. Should I flip previews on?",
  // 2026-12-14 05:50-05:51, twice in a row: the offer had a lead-in clause in front of it, so the
  // first half of the sentence was a statement and nothing matched.
  "you're right, that link's useless to you. the guest was the one asking, and their question was just whether a stranger getting access to me is intended. i told them i'd pass it on.\n\nso the call i need: should a guest turn be able to promise you a relay at all, or should i just refuse?",
  "still worth knowing: a guest turn can promise you a relay but nothing stores it, so \"i'll pass it on\" really means \"only if i happen to remember.\"\n\nso the call i need: keep the promise loose, or have me decline it and tell them to ask you directly?",
  // 2026-12-14 07:53: an offer with no question mark at all.
  "that approval's already been used: it ran, and 22 old session sandboxes are gone.\n\nit's down from 300G to 80G, and a fresh sandbox opens again, so bash and the browser are back. what's left is 5 sessions from the last few hours, and 3 boxes that aren't mine. say the word and i'll clear those too.",
];

const fine = [
  // Short conversational questions, not a report handing off.
  "meow back. busy day?",
  "which one, the \"i'm not touching it again unprompted\"?",
  "want me to check?",
  // A real clarifying question after context.
  "got your screenshot but it came through as an encrypted blob again, 39418 bytes. which display did you mean, the Inspiron or the TV?",
  // b-shaped: states the thing, has a take, no handback.
  "private runs are gone, and it was worse than a label. the flag was eve's content gate, so run data was being deleted when it ended. honestly glad you pushed on this one.",
  "printing. \"b, Notch Crown\" is on the bed now, heating up, 53 minutes to go.",
  // A status report that ends on a fact, not an offer: the widened check must not swallow these.
  "the fan's on 60% and the bed's at 61 degrees, 34 minutes left. it should be done before i finish this.",
  "no logs in that window, which is the answer: it never fired, and nothing has twice since.",
  // A clause with a colon and a question that isn't b offering to act.
  "one thing i'd watch: does the bridge reconnect on its own after a drop? the docs say it retries, and i'd rather see it than trust that.",
  "",
];

test("status reports that hand the decision back are flagged", () => {
  for (const reply of flat) assert.ok(flatClose(reply), reply);
});

test("ordinary questions and b-shaped replies are left alone", () => {
  for (const reply of fine) assert.equal(flatClose(reply), null, reply);
});
