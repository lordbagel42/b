import { defineEval } from "eve/evals";
import { includes, satisfies } from "eve/evals/expect";

// Plain chat needs no tools and no thinking; this catches recall or prompt changes that slow every turn.
export default defineEval({
  description: "A trivial question gets a direct answer with no tools.",
  tags: ["speed"],
  async test(t) {
    const started = Date.now();
    const turn = await t.send("what's 2 plus 2");
    const ms = Date.now() - started;
    turn.succeeded();
    t.usedNoTools();
    t.check(turn.reply, includes("4"));
    t.check(ms, satisfies((n: number) => n < 6_000, "answered in under 6 seconds"));
  },
});
