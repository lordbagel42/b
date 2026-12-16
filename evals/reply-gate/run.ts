// Runs the reply gate against real messages from a busy Slack thread b was in, labeled by hand as
// meant for b (send) or not (skip). Context is the CONTEXT_LINES messages before each case, the same
// window the live gate reads. Calls the model, so it needs HACKCLUB_AI_API_KEY:
//   HACKCLUB_AI_API_KEY=... pnpm eval:reply-gate
// B_REPLY_GATE_MODEL and B_REPLY_GATE_THRESHOLD apply as they do live.
import { readFileSync } from "node:fs";

import { CONTEXT_LINES, decideReply, type ThreadLine } from "../../agent/lib/slack/reply-gate";

if (!process.env.HACKCLUB_AI_API_KEY) {
  console.error("Set HACKCLUB_AI_API_KEY to run the reply gate eval.");
  process.exit(2);
}

const dir = new URL(".", import.meta.url);
// Each case names the thread file it comes from (default thread.tsv).
const readThread = (file: string) =>
  readFileSync(new URL(file, dir), "utf8")
    .trim()
    .split("\n")
    .map((row) => {
      const [ts, who, text] = row.split("\t");
      return { ts, who, text };
    });
const cases = JSON.parse(readFileSync(new URL("cases.json", dir), "utf8")) as {
  thread?: string;
  ts: string;
  expect: "send" | "skip";
  note: string;
}[];

let pass = 0;
let failedOpen = 0;
const misses: string[] = [];
for (const c of cases) {
  const thread = readThread(c.thread ?? "thread.tsv");
  const i = thread.findIndex((m) => m.ts === c.ts);
  if (i < 0) throw new Error(`case ${c.ts} is not in ${c.thread ?? "thread.tsv"}`);
  const context: ThreadLine[] = thread.slice(Math.max(0, i - CONTEXT_LINES), i).map(({ who, text }) => ({ who, text }));
  const started = Date.now();
  const decision = await decideReply({ sender: thread[i].who, text: thread[i].text, context });
  const ok = decision.action === c.expect;
  if (decision.reason.startsWith("gate failed open")) failedOpen++;
  if (ok) pass++;
  else misses.push(`${c.expect} -> ${decision.action}  ${thread[i].who}: ${thread[i].text.slice(0, 70)}  [${c.note}]`);
  console.log(`${ok ? "ok  " : "MISS"} ${String(Date.now() - started).padStart(5)}ms ${c.expect}  ${thread[i].text.slice(0, 50).padEnd(50)}  ${decision.reason}`);
}

const sends = cases.filter((c) => c.expect === "send").length;
console.log(`\n${pass}/${cases.length} correct (${sends} send, ${cases.length - sends} skip), ${failedOpen} failed open`);
if (misses.length) console.log(`misses:\n  ${misses.join("\n  ")}`);
