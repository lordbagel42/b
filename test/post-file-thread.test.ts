// Files into Slack threads: post_file used to lack a thread parameter entirely, so a file posted to
// a channel always landed top-level and the thread got a link instead (2026-12-12, the Notch Crown
// render). The Chat SDK adapter does thread files: it passes thread_ts to files.uploadV2 when the
// thread id carries one. These checks pin the parameter and the thread-id mapping, with no network.
import assert from "node:assert/strict";
import { test } from "node:test";

const { slackThreadTarget } = await import("../agent/lib/slack/slack-thread.ts");
const postFileModule = await import("../agent/tools/post_file.ts");

const THREAD = "1797051111.417019";
const CHANNEL = "C08T6CY7S10";

/** The tool a dynamic tool module hands the model for one session, without eve's machinery. */
function toolFor(role: string): { description: string; inputSchema: { shape: Record<string, unknown> } } | null {
  const sentinel = postFileModule.default as unknown as Record<symbol, unknown>;
  const evaluate = Object.getOwnPropertySymbols(sentinel)
    .map((symbol) => sentinel[symbol])
    .find((value) => typeof value === "function") as ((ctx: unknown) => unknown) | undefined;
  assert.ok(evaluate, "post_file's dynamic wrapper is missing");
  return evaluate({ session: { auth: { current: { attributes: { role } } } } }) as ReturnType<typeof toolFor>;
}

test("post_file offers a thread_ts, so a file can go into a thread and not just a channel", () => {
  const tool = toolFor("owner");
  assert.ok(tool, "the owner should get post_file");
  assert.ok("thread_ts" in tool.inputSchema.shape, "post_file must take thread_ts");
  assert.match(tool.description, /thread_ts/);
});

test("a guest still gets no post_file", () => {
  assert.equal(toolFor("guest"), null);
});

test("a thread_ts becomes the thread id the Slack adapter uploads files into", () => {
  assert.deepEqual(slackThreadTarget(CHANNEL, THREAD), { threadId: `slack:${CHANNEL}:${THREAD}` });
  // Space around a copy-pasted ts is not an error.
  assert.deepEqual(slackThreadTarget(` ${CHANNEL} `, ` ${THREAD} `), { threadId: `slack:${CHANNEL}:${THREAD}` });
});

test("a thread_ts that isn't a Slack ts is refused instead of posted top-level", () => {
  const target = slackThreadTarget(CHANNEL, "1797051111");
  assert.ok("error" in target);
  assert.match(target.error, /isn't a Slack ts/);
});

test("a thread_ts needs a real channel id in `to`, never a DM or another app", () => {
  for (const notAChannel of ["", "U08R4KDL6UF", "+12085550123", "general"]) {
    const target = slackThreadTarget(notAChannel, THREAD);
    assert.ok("error" in target, `${notAChannel || "(empty)"} should be refused`);
    assert.match(target.error, /only on Slack with a channel ID/);
  }
});
