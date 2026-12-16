import assert from "node:assert/strict";
import { test } from "node:test";
import { ownerElsewhere } from "../agent/lib/memory/transcripts";

test("delegates, unverified SMS and unknown apps cannot read automatic private context", async () => {
  // An aborted signal makes any attempt to reach the database fail offline.
  for (const currentApp of ["events", "worker", "worker-report", "mcp", "eval", "sms", ""]) {
    const query = { currentApp, excludeSession: "here", lines: 20 };
    assert.equal(await ownerElsewhere(query, AbortSignal.abort()), null, currentApp);
  }
});
