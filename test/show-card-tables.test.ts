// A card's Table has to reach Slack as something Slack draws. The adapter turns it into a
// `data_table` block, which Slack accepts and then renders as nothing: raygen got a ramen card with
// only its title and subtitle (bug report r_fe6ed27517). These tests hold the rows to plain text,
// and hold the built payload to having no table block in it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { tableRowsText, tablesAsText, type CardNode } from "../agent/lib/cards.ts";

test("a row keeps every cell, the first bold and the rest labelled by their header", () => {
  const text = tableRowsText({
    type: "table",
    headers: ["place", "where", "stars"],
    rows: [
      ["Island Sushi", "8716 Fairview Ave", "4.7"],
      ["Koco Bell", "2999 N Lakeharbor", "5.0"],
    ],
  });
  assert.equal(text, "*Island Sushi* · where: 8716 Fairview Ave · stars: 4.7\n*Koco Bell* · where: 2999 N Lakeharbor · stars: 5.0");
});

test("a link cell stays a Slack link, not escaped text", () => {
  const text = tableRowsText({ type: "table", headers: ["place", "map"], rows: [["Island Sushi", "<https://maps.example/x|map>"]] });
  assert.equal(text, "*Island Sushi* · map: <https://maps.example/x|map>");
});

test("an empty cell is left out instead of leaving a dangling label", () => {
  const text = tableRowsText({ type: "table", headers: ["place", "where", "stars"], rows: [["Koco Bell", "", "5.0"]] });
  assert.equal(text, "*Koco Bell* · stars: 5.0");
});

test("numbers are not dropped", () => {
  assert.equal(tableRowsText({ type: "table", headers: ["day", "count"], rows: [["mon", 12]] }), "*mon* · count: 12");
});

test("the caption the adapter invents is not a title, a real one is", () => {
  assert.equal(tableRowsText({ type: "table", caption: "Table", headers: ["a"], rows: [["x"]] }), "*x*");
  assert.equal(tableRowsText({ type: "table", caption: "ramen", headers: ["a"], rows: [["x"]] }), "*ramen*\n*x*");
});

test("a table nested in a section is replaced in place and the section keeps its other children", () => {
  const children: CardNode[] = [
    { type: "text", content: "before" },
    {
      type: "section",
      children: [
        { type: "table", headers: ["a", "b"], rows: [["x", "y"]] },
        { type: "text", content: "after" },
      ],
    },
    { type: "table", headers: ["c"], rows: [["z"]] },
  ];
  const out = tablesAsText(children);
  assert.deepEqual(out, [
    { type: "text", content: "before" },
    {
      type: "section",
      children: [
        { type: "text", content: "*x* · b: y" },
        { type: "text", content: "after" },
      ],
    },
    { type: "text", content: "*z*" },
  ]);
});

test("nothing is mutated in place", () => {
  const children: CardNode[] = [{ type: "section", children: [{ type: "table", headers: ["a"], rows: [["x"]] }] }];
  tablesAsText(children);
  assert.equal((children[0]!.children![0] as CardNode).type, "table");
});

test("the card Slack is given has no table block, so no rows can go missing", async () => {
  const { toCard } = await import("@json-render/chat");
  const { cardToBlockKit } = await import("@chat-adapter/slack/blocks");
  const card = toCard(
    {
      root: "card",
      elements: {
        card: { type: "Card", props: { title: "ramen near you (Boise)", subtitle: "5 spots, best first" }, children: ["section"] },
        section: { type: "Section", props: {}, children: ["table"] },
        table: {
          type: "Table",
          props: {
            headers: ["place", "where"],
            rows: [
              ["Island Sushi", "8716 Fairview Ave"],
              ["Koco Bell", "2999 N Lakeharbor"],
            ],
          },
          children: [],
        },
      },
    } as never,
    { limits: { tables: 1, charts: 2 } },
  );
  const blocks = cardToBlockKit({ ...card, children: tablesAsText(card.children) } as never);
  const types = blocks.map((block) => (block as { type: string }).type);
  assert.ok(!types.includes("data_table") && !types.includes("table"), `no table block: ${types.join(", ")}`);
  const section = blocks.find((block) => (block as { type: string }).type === "section") as { text?: { text?: string } };
  assert.match(section.text?.text ?? "", /Island Sushi/);
  assert.match(section.text?.text ?? "", /Koco Bell/);
});
