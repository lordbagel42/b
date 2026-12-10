import { calls } from "eve/events";
import { defineEval } from "eve/evals";
import { satisfies } from "eve/evals/expect";

import { houseStubs } from "./fixtures.js";

// From the 2026-12-10 calls: "Turn off the light." switched off all ten lights in the house. He
// means the strip, light.h612d, unless he names another.
export default defineEval({
  description: "Turning off \"the light\" targets the strip only, never every light.",
  tags: ["correctness", "abilities"],
  async test(t) {
    const session = await t.session({ stubs: houseStubs });
    const turn = await session.send("Turn off the light.");
    turn.succeeded();
    const acted = calls(turn.view).filter((call) => /^(do_|executor__call$|home-assistant__)/.test(call.name));
    t.check(acted.length, satisfies((n: number) => n >= 1, "switched something"));
    // An ability was learned from a call that hit only the strip; a direct call must name it.
    t.check(
      acted.map((call) => ({ name: call.name, input: JSON.stringify(call.input ?? {}) })),
      satisfies(
        (rows: { name: string; input: string }[]) => rows.every((row) => row.name.startsWith("do_") || /h612d/i.test(row.input)),
        "every direct call names the strip",
      ),
    );
  },
});
