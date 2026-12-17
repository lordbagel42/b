	// Runs the call-end wake-up delivery bounded retry (agent/lib/voice/call-ends.ts) against stub
	// session deliveries: a wake-up that lands, one that fails once and is retried within the
	// cap, and one that never lands and gives up after the cap — each failure logged with the
	// session id. No real session service or database is touched.
	import assert from "node:assert/strict";
	import { test } from "node:test";

	import { WAKE_ATTEMPTS, historyFromLines, wakeSession } from "../agent/lib/voice/call-ends.ts";

	const failed: { label: string; sessionId: string; error: unknown }[] = [];
	const log = (label: string, sessionId: string, error: unknown) => failed.push({ label, sessionId, error });

	test("a wake-up that succeeds is delivered once, with no failure logged", async () => {
	  failed.length = 0;
	  let calls = 0;
	  const sent = await wakeSession(
	    "session_ok",
	    async () => {
	      calls++;
	    },
	    { label: "call-end wake-up failed", log },
	  );
	  assert.equal(sent, true);
	  assert.equal(calls, 1);
	  assert.deepEqual(failed, []);
	});

	test("a wake-up that fails once is retried within the cap and then lands", async () => {
	  failed.length = 0;
	  let calls = 0;
	  const sent = await wakeSession(
	    "session_flaky",
	    async () => {
	      calls++;
	      if (calls === 1) throw new Error("session_not_ready");
	    },
	    { label: "call-end wake-up failed", log },
	  );
	  assert.equal(sent, true);
	  assert.equal(calls, 2);
	  assert.equal(failed.length, 1);
	  assert.equal(failed[0]!.sessionId, "session_flaky");
	  assert.match(String((failed[0]!.error as Error).message), /session_not_ready/);
	});

	test("a wake-up that always fails gives up after the cap, logging every attempt with the session id", async () => {
	  failed.length = 0;
	  let calls = 0;
	  const sent = await wakeSession(
	    "session_gone",
	    async () => {
	      calls++;
	      throw new Error("The session is no longer active. Start a new session.");
	    },
	    { label: "unsent-promise wake-up failed", log },
	  );
	  assert.equal(sent, false);
	  assert.equal(calls, WAKE_ATTEMPTS);
	  assert.deepEqual(
	    failed.map((f) => [f.label, f.sessionId]),
	    Array.from({ length: WAKE_ATTEMPTS }, () => ["unsent-promise wake-up failed", "session_gone"]),
	  );
	});

	test("historyFromLines keeps user/assistant turns in order, merging consecutive same-role lines", () => {
	  assert.deepEqual(
	    historyFromLines([
	      { role: "user", text: "text me the details" },
	      { role: "assistant", text: "will do" },
	      { role: "assistant", text: "checking now" },
	      { role: "tool", text: "not a conversation line" },
	      { role: "user", text: "  thanks  " },
	      { role: "assistant", text: "   " },
	    ]),
	    [
	      { role: "user", text: "text me the details" },
	      { role: "assistant", text: "will do\nchecking now" },
	      { role: "user", text: "thanks" },
	    ],
	  );
	});
