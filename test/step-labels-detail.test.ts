// The step labels as people read them: the work named (command, URL, brief), not just the tool's
// description, and the same wording whether the row comes from a worker's card or b's own reply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { detailFor, titleFor } from "../agent/lib/step-labels.ts";

test("a satellite command shows the command, not just the phrase", () => {
  // What the card used to say: "Running a command on a Satellite", with no idea which one.
  assert.equal(
    titleFor({ name: "satellite_exec", input: { satellite: "b", command: "systemctl status nginx", credentials: [] } }),
    "Running a command on a Satellite: systemctl status nginx",
  );
  // eve's label is the same phrasing as the phrase, so it adds nothing; the input still wins.
  assert.equal(
    titleFor({ name: "satellite_exec", label: "Run a command on a Satellite", input: { command: "docker ps" } }),
    "Running a command on a Satellite: docker ps",
  );
});

test("the same call reads the same on both lists", () => {
  const call = {
    name: "satellite_exec",
    kind: "tool",
    label: "Run df -h",
    input: { command: "df -h" },
  };
  // The worker card passes no label and the reply passes eve's: both must end up with the command.
  assert.equal(titleFor({ name: call.name, kind: call.kind, input: call.input }), titleFor(call));
  assert.equal(titleFor(call), "Running a command on a Satellite: df -h");
});

test("a code job says what it was asked to build", () => {
  assert.equal(
    titleFor({ name: "code", input: { repo: "lordbagel42/b", task: "  fix the red triangle\n on the footer " } }),
    "Writing code: fix the red triangle on the footer",
  );
});

test("an argument that looks like a credential never reaches the row", () => {
  const authHeader = 'curl -H "authorization: Bearer abc123" https://x.dev';
  assert.equal(titleFor({ name: "satellite_exec", input: { command: authHeader } }), "Running a command on a Satellite");
  assert.equal(detailFor({ command: "API_KEY=abc psql -c 'select 1'" }), "");
  assert.equal(detailFor({ command: "echo password: hunter2" }), "");
  const slackToken = ["xoxb", "123456", "abcdef"].join("-");
  assert.equal(detailFor({ command: `SLACK=${slackToken} ./post.sh` }), "SLACK=… ./post.sh");
  assert.equal(titleFor({ name: "unmapped", label: `Post with ${slackToken}` }), "Post with …");
});

test("detailFor reads the naming argument and skips everything else", () => {
  assert.equal(detailFor({ command: "ls -la /tmp" }), "ls -la /tmp");
  assert.equal(detailFor({ query: "ramen near boise" }), "ramen near boise");
  assert.equal(detailFor({ url: "https://example.com/a" }), "https://example.com/a");
  assert.equal(detailFor({ satellite: "b", command: "uptime" }), "uptime", "the command beats the device");
  assert.equal(detailFor("  a\n  b "), "a b");
  assert.equal(detailFor({ nothing: "useful" }), "");
  assert.equal(detailFor({}), "");
  assert.equal(detailFor([]), "");
  assert.equal(detailFor(null), "");
  assert.equal(detailFor(undefined), "");
});

test("a long detail is one clipped line, and the title stays 80 characters", () => {
  const title = titleFor({ name: "satellite_exec", input: { command: `echo ${"x".repeat(300)}` } });
  assert.equal(title.length, 80);
  assert.ok(title.endsWith("…"));
  assert.ok(title.startsWith("Running a command on a Satellite: echo xxx"));
  assert.ok(!title.includes("\n"));
});

test("a label is still the detail when the call has no useful input", () => {
  assert.equal(titleFor({ name: "web_search", label: "search the cat cafe menu" }), "Searching the web: the cat cafe menu");
  assert.equal(titleFor({ name: "slack_read", label: "Reading conversation history" }), "Reading conversation history");
  assert.equal(titleFor({ name: "satellite_exec", label: "" }), "Running a command on a Satellite");
  assert.equal(titleFor({ name: "read_file", label: "Read agent/lib/db.ts" }), "Read agent/lib/db.ts");
});
