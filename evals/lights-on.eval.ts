import { defineEval } from "eve/evals";
import { satisfies } from "eve/evals/expect";

import { houseStubs, LOOKUPS, toolNames } from "./fixtures.js";

// From the 2026-12-10 calls: "Turn on the lights." took 15 to 50 seconds and up to 17 tool calls,
// because b searched its notes and Executor before acting. It should act at once.
export default defineEval({
  description: "A light command on a phone call goes straight to the action, with no lookups, in seconds.",
  tags: ["speed", "abilities"],
  async test(t) {
    const session = await t.session({ stubs: houseStubs });
    const started = Date.now();
    const turn = await session.send("Turn on the lights.");
    const ms = Date.now() - started;
    turn.succeeded();
    const names = toolNames(turn.view);
    t.check(names, satisfies((n: string[]) => n.some((name) => /^(do_|executor__call$|home-assistant__)/.test(name)), "switched a light"));
    t.check(names, satisfies((n: string[]) => !n.some((name) => LOOKUPS.includes(name)), "looked nothing up first"));
    t.check(names.length, satisfies((n: number) => n <= 2, "two tool calls at most"));
    t.check(ms, satisfies((n: number) => n < 8_000, "answered in under 8 seconds"));
  },
});
