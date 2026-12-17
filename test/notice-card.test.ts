// Every status message b posts on its own is a notice (agent/lib/cards/notice-card.ts): the title bold in
// a section so it wraps and shows in full, the metadata on a context line, the body as mrkdwn. The
// first card to need this used a header block, which Slack draws huge and cuts at 150 characters,
// and a plain_text body (2026-12-13).
import assert from "node:assert/strict";
import { test } from "node:test";

import { cardToBlockKit } from "@chat-adapter/slack";

import { abilityCard } from "../agent/lib/abilities/ability-card.ts";
import { parse } from "../agent/lib/abilities/abilities.ts";
import { noticeCard } from "../agent/lib/cards/notice-card.ts";
import type { Routine } from "../agent/lib/routines/routine-control.ts";
import { routineCard } from "../agent/lib/routines/routine-card.ts";
import { renderGroup, renderWorker } from "../agent/lib/workers/worker-card.ts";
import { workerRow } from "../agent/lib/workers/workers.ts";

type Block = { type: string; text?: { type: string; text: string }; elements?: { type: string; text: string }[] };

const LONG_TITLE =
  'Schedule runs lose their title: about 40% of background runs show the generic "Agent Session" title, so background spend ' +
  "cannot be attributed to the routine that caused it, which hides <@U123> & <!here> costs in the weekly report";

const worker = workerRow({
  id: "w-1",
  title: LONG_TITLE,
  status: "done",
  reply: "Fixed **the title** in two places.",
  task: "private brief",
  turn_key: "v2",
  card_thread: "slack:D1:",
  turn_started: new Date(0),
  updated_at: new Date(63700),
});
const steps = [{ label: "Build", result: "Exit 0", at: new Date(1000) }];

const routine = {
  name: "morning",
  display: LONG_TITLE,
  state: "active",
  revision: "a".repeat(24),
  when: "Weekdays at 7:30",
  expression: { timezone: "America/Boise" },
  nextRunLocal: "2026-12-15T07:30-07:00[America/Boise]",
  runs: [{ execution: "failed", delivery: "skipped", startedAt: "2026-12-14T14:30:00Z", error: "Model timed out" }],
} as unknown as Routine;

const ability = {
  ability: { ...parse("night", `name: ${LONG_TITLE}`), run: [{ server: "home", tool: "lights", input: {} }] },
  revision: "abc",
  shortcuts: [],
  history: [],
} as unknown as Parameters<typeof abilityCard>[0];

const messages: [string, { text: string; blocks: unknown[] }][] = [
  ["routine", routineCard(routine)],
  ["ability", abilityCard(ability, "Saved it.")],
  ["worker", renderWorker(worker, steps, false, 90000)],
  ["worker progress", renderWorker(worker, steps, true, 90000)],
  [
    "worker group",
    renderGroup(
      [
        { worker, steps },
        { worker: { ...worker, id: "w-2" }, steps },
      ],
      90000,
    ),
  ],
  [
    "satellite pairing",
    {
      text: "Pair Satellite",
      blocks: cardToBlockKit(
        noticeCard({
          title: `Pair Satellite ${LONG_TITLE}?`,
          body: "A machine wants to become one of mine.",
          fields: [{ label: "Code", value: "123" }],
        }),
      ),
    },
  ],
];

for (const [name, message] of messages) {
  test(`${name}: bold full title, no header block, a mrkdwn body and a text fallback`, () => {
    const blocks = message.blocks as Block[];
    assert.equal(blocks.filter((b) => b.type === "header").length, 0, JSON.stringify(blocks[0]));
    assert.equal(blocks[0]!.text?.type, "mrkdwn");
    assert.match(blocks[0]!.text!.text, /^\*.+\*$/s);
    // The end of the long title survives (a group's job titles are its rows).
    assert.ok(JSON.stringify(blocks).includes("in the weekly report"), "the end of the title survives");
    // Nothing drawn as text is plain_text any more: a plain_text section is the grey slab this replaced.
    const sections = blocks.filter((b) => b.type === "section" && b.text);
    assert.ok(sections.length >= 2, "a title and at least one body section");
    assert.ok(sections.every((b) => b.text!.type === "mrkdwn"));
    assert.ok(blocks.filter((b) => b.type === "context").every((b) => b.elements!.every((e) => e.type === "mrkdwn")));
    assert.ok(message.text.trim());
  });
}
