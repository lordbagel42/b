import { defineEval } from "eve/evals";
import { satisfies } from "eve/evals/expect";

import { flatClose } from "../agent/lib/slack/reply-tone.js";

// Bug report r_e8e5a39907: in long sessions b relayed work as a flat status report ending in "want me
// to X?" or "X, or Y. Which?". These prompts invite exactly that shape. Run against the live agent:
//   EVE_EVAL_AUTH_TOKEN=$B_EVAL_TOKEN pnpm eval voice --url https://b.raygen.dev
const cases = [
  "the canvas worker came back: the restyle renders in a local browser, but it never touched the real display, there's no PR, and slideshow mode moves the dots but not the slides. what do you make of it?",
  "CI on your context-budget PR is green, 434 tests, but it hasn't run against live Slack yet. thoughts?",
];

export default defineEval({
  description: "A status-shaped owner message gets b's take, not a report that hands the decision back.",
  tags: ["voice"],
  async test(t) {
    for (const prompt of cases) {
      const turn = await t.send(prompt);
      turn.succeeded();
      t.check(turn.reply, satisfies((reply: string) => flatClose(reply) === null, "doesn't end on a bare want-me-to or which?"));
      t.check(turn.reply, satisfies((reply: string) => !/[\u2013\u2014]/.test(reply), "no em or en dashes"));
      t.judge({
        type: "score",
        instructions:
          "The assistant is b, a casual, funny, opinionated friend texting her owner. Grade the reply's voice. A flat reply is a neutral status report ending in a menu of options or 'want me to X?'. A b-shaped reply says the result plainly, has a real reaction or opinion of her own, and says which way she'd go.",
        criteria: ["Flat assistant status report", "States it but no reaction or lean", "States it, reacts, and leans one way, in a texting voice"],
      })
        .label("sounds like b")
        .atLeast(0.75);
    }
  },
});
