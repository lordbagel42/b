import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

function simulate(...args: string[]) {
  return JSON.parse(
    execFileSync(process.execPath, ["--permission", "--allow-fs-read=.", "scripts/simulate.mjs", ...args], {
      encoding: "utf8",
      env: { B_OWNER_SLACK_ID: "other", B_ULTRAFAST_OFF_UNTIL: "2099-01-01T00:00:00Z" },
    }),
  );
}

test("offline dispatch replays the normalized shortcut once, not its opposite", () => {
  const trace = simulate("slack", "turn off the lights");
  assert.deepEqual(simulate("slack", "Please turn off the lights!"), trace);
  assert.deepEqual(simulate("slack", "turn the lights off"), trace);
  assert.deepEqual(simulate("slack", "turn lights off"), trace);
  assert.equal(trace.model, "dispatch");
  assert.equal(trace.tools[0].name, `do_${trace.match.slug}`);
  assert.deepEqual(trace.tools[0].input, { power: "off" });
  assert.equal(trace.reply, "Lights off.");
  assert.equal(trace.stateChanges.length, 1);
  assert.deepEqual(trace.memories, []);

  const miss = simulate("slack", "turn on the lights");
  assert.equal(miss.match, null);
  assert.deepEqual(miss.tools, []);
  assert.equal(miss.reply, null);
  assert.match(miss.memories[0].text, /Lights/);
});

test("routine starts a fresh turn and stops before generation", () => {
  const trace = simulate("routine", "morning-briefing");
  assert.equal(trace.delivery.options.idempotencyKey, `routine:${trace.stateChanges[0].execution_id}`);
  assert.match(trace.delivery.message, /Prepare my morning briefing/);
  assert.match(trace.memories[0].text, /calendar/);
  assert.ok(trace.model && trace.model !== "dispatch");
  assert.equal(trace.reply, null);
});

test("failed cancellation releases its lease without marking the worker cancelled", () => {
  const trace = simulate("worker", "--scenario", "cancel-failed");
  assert.match(trace.tools[0].result.error, /receipt timeout/);
  assert.deepEqual(
    trace.stateChanges,
    [0, 1, 0].map((leased) => ({ status: "working", leased, cancelling: leased })),
  );
});

test("a missed call's opening neither leaks to an unrelated call nor plays after hangup", () => {
  const trace = simulate("voice", "--scenario", "missed-outbound");
  assert.equal(trace.fixtureStatus.cause, "no_answer");
  assert.equal(trace.unrelatedOpening, null);
  assert.equal(trace.opening, null);
  assert.deepEqual(trace.stateChanges, [{ pending: 1 }, { pending: 1 }, { pending: 0 }]);
});
