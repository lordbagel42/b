// The real posting path, with no renderer of our own: repairSpec fixes the orphaned spec, toCard
// builds the Chat SDK card, and the Slack adapter's cardToBlockKit turns it into Block Kit. Slack
// draws data_table and data_visualization blocks in messages, so a Table stays a native table and
// a Chart stays a native chart. What must never happen again is the production bug below: an
// unrepaired spec whose root lists no children posts as exactly header and context, with every
// listed element silently missing.
import assert from "node:assert/strict";
import { test } from "node:test";

import { cardToBlockKit } from "@chat-adapter/slack";
import { toCard } from "@json-render/chat";

import { repairSpec, type CardSpec } from "../agent/lib/cards/card-spec.ts";

// The flat spec shape show_card builds, with the root Card having NO children: every other element
// is listed but unreachable until repairSpec adopts it.
const flatSpec = (): CardSpec => ({
  root: "card",
  elements: {
    card: { type: "Card", props: { title: "Weekend ramen", subtitle: "Three spots worth the drive" }, children: [] },
    section: { type: "Section", props: {}, children: ["text"] },
    text: { type: "Text", props: { content: "All within twenty minutes of downtown" }, children: [] },
    fields: { type: "Fields", props: {}, children: ["field1", "field2"] },
    field1: { type: "Field", props: { label: "Closest place", value: "Island Sushi on Fairview" }, children: [] },
    field2: { type: "Field", props: { label: "Top rated", value: "Koco Bell on Lakeharbor" }, children: [] },
    table: {
      type: "Table",
      props: {
        headers: ["place", "stars"],
        rows: [
          ["Island Sushi", "4.7"],
          ["Koco Bell", "5.0"],
        ],
      },
      children: [],
    },
    divider: { type: "Divider", props: {}, children: [] },
    actions: { type: "Actions", props: {}, children: ["button"] },
    button: { type: "Button", props: { id: "open-map", label: "Open the map" }, children: [] },
  },
});

const blockTypes = (spec: CardSpec): string[] => {
  const card = toCard(spec, { limits: { tables: 1, charts: 2 } });
  return cardToBlockKit(card).map((block) => block.type);
};

test("the unrepaired spec produces only header and context (the production bug this file guards)", () => {
  assert.deepEqual(blockTypes(flatSpec()), ["header", "context"]);
});

test("the repaired spec posts native Slack blocks with every element drawn", () => {
  const card = toCard(repairSpec(flatSpec()), { limits: { tables: 1, charts: 2 } });
  const blocks = cardToBlockKit(card);
  const types = blocks.map((block) => block.type);

  for (const expected of ["header", "context", "section", "data_table", "divider", "actions"]) {
    assert.ok(types.includes(expected), `block types should include ${expected}, got ${types.join(", ")}`);
  }
  // The old broken output is impossible now.
  assert.notDeepEqual(types, ["header", "context"]);
  assert.ok(types.length > 2, `more than header and context, got ${types.join(", ")}`);

  const rendered = JSON.stringify(blocks);
  for (const expected of [
    "Weekend ramen",
    "Three spots worth the drive",
    "All within twenty minutes of downtown",
    "Closest place",
    "Island Sushi on Fairview",
    "Top rated",
    "Koco Bell on Lakeharbor",
    "place",
    "stars",
    "Island Sushi",
    "4.7",
    "Koco Bell",
    "5.0",
    "Open the map",
  ]) {
    assert.ok(rendered.includes(expected), `blocks should include ${expected}`);
  }
});

test("a chart in the spec comes out as a data_visualization block", () => {
  const spec: CardSpec = {
    root: "card",
    elements: {
      card: { type: "Card", props: { title: "Steps this week", subtitle: "Daily total" }, children: [] },
      chart: {
        type: "Chart",
        props: {
          title: "Steps by day",
          chart: { type: "bar", categories: ["Mon", "Tue"], series: [{ name: "steps", values: [100, 200] }] },
        },
        children: [],
      },
    },
  };
  const card = toCard(repairSpec(spec), { limits: { tables: 1, charts: 2 } });
  const blocks = cardToBlockKit(card);
  assert.ok(blocks.map((block) => block.type).includes("data_visualization"), `got ${blocks.map((b) => b.type).join(", ")}`);
  const rendered = JSON.stringify(blocks);
  for (const expected of ["Steps this week", "Steps by day", "steps", "Mon", "Tue"]) {
    assert.ok(rendered.includes(expected), `blocks should include ${expected}`);
  }
});
