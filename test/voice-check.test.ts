// The flat-close check on real replies from production transcripts (2026-12-11 to 12-13): the
// shapes raygen flagged must trip it, and ordinary questions and b-shaped replies must not.
import assert from "node:assert/strict";
import { test } from "node:test";

import { flatClose } from "../agent/lib/voice-check.ts";

const flat = [
  // The reply in bug report r_e8e5a39907.
  "Not done, and that's the honest version: the rebuild renders nicely in a local browser, but it never touched your display and there's no PR.\n\nNothing was pushed or deployed. `/opt/b-canvas` still runs the old version, the screen is off, and mission control is untouched.\n\nI can have it finish the slideshow fix and get it onto the real screen, or drop this and leave the canvas as it was. Which?",
  "434 tests pass on the branch (main's 428 plus 6). CI was still queued when the worker finished, so i'd check that before merging. want me to?",
  "it hasn't touched real Slack yet, so a merge is where we find out how the card actually renders. want me to merge and watch it?",
  "now every one of those gets written down as a message from me, and i see it next time you talk to me there.\n\nwant me to push it to main?",
  "two things to decide: it caches for 5 min now where the old page was `no-store`, and previews are skipped on this project. Should I flip previews on?",
];

const fine = [
  // Short conversational questions, not a report handing off.
  "meow back. busy day?",
  "which one, the \"i'm not touching it again unprompted\"?",
  // A real clarifying question after context.
  "got your screenshot but it came through as an encrypted blob again, 39418 bytes. which display did you mean, the Inspiron or the TV?",
  // b-shaped: states the thing, has a take, no handback.
  "private runs are gone, and it was worse than a label. the flag was eve's content gate, so run data was being deleted when it ended. honestly glad you pushed on this one.",
  "printing. \"b, Notch Crown\" is on the bed now, heating up, 53 minutes to go.",
  "",
];

test("status reports that hand the decision back are flagged", () => {
  for (const reply of flat) assert.ok(flatClose(reply), reply);
});

test("ordinary questions and b-shaped replies are left alone", () => {
  for (const reply of fine) assert.equal(flatClose(reply), null, reply);
});
