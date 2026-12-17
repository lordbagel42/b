// repairSpec: the regression behind cards that arrived in Slack with only a title and subtitle.
// The model lists every element but leaves the root Card with no children, so nothing below the
// root was reachable and toCard built an empty card. Repair adopts the orphans onto the root, in
// declaration order, and normalises Tables to the even rows Slack requires.
import assert from "node:assert/strict";
import { test } from "node:test";

import { repairSpec, type CardSpec } from "../agent/lib/cards/card-spec.ts";

const orphanSpec = (): CardSpec => ({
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
  },
});

test("a root with no children adopts every orphan in declaration order", () => {
  const repaired = repairSpec(orphanSpec());
  assert.deepEqual(repaired.elements.card?.children, ["section", "fields", "table", "divider"]);
  // Elements a container already references stay nested under that container.
  assert.deepEqual(repaired.elements.section?.children, ["text"]);
  assert.deepEqual(repaired.elements.fields?.children, ["field1", "field2"]);
});

test("a root with omitted children adopts every orphan too", () => {
  const spec = orphanSpec();
  delete spec.elements.card!.children;
  const repaired = repairSpec(spec);
  assert.deepEqual(repaired.elements.card?.children, ["section", "fields", "table", "divider"]);
});

test("a partially filled root keeps its children and gains the rest after them", () => {
  const spec = orphanSpec();
  spec.elements.card!.children = ["table"];
  const repaired = repairSpec(spec);
  assert.deepEqual(repaired.elements.card?.children, ["table", "section", "fields", "divider"]);
});

test("dangling child ids are dropped, at the root and nested", () => {
  const spec = orphanSpec();
  spec.elements.card!.children = ["section", "no-such-element"];
  spec.elements.section!.children = ["text", "ghost"];
  const repaired = repairSpec(spec);
  assert.deepEqual(repaired.elements.section?.children, ["text"]);
  assert.deepEqual(repaired.elements.card?.children, ["section", "fields", "table", "divider"]);
});

test("the root is never its own child", () => {
  const spec = orphanSpec();
  spec.elements.card!.children = ["card", "divider", "card"];
  const repaired = repairSpec(spec);
  assert.deepEqual(repaired.elements.card?.children, ["divider", "section", "fields", "table"]);
  assert.ok(!(repaired.elements.card?.children ?? []).includes("card"));
});

test("repairSpec does not mutate its input", () => {
  const spec = orphanSpec();
  spec.elements.table!.props.rows = [["Island Sushi"], ["Koco Bell", "5.0", "extra"]];
  const before = JSON.stringify(spec);
  const repaired = repairSpec(spec);
  assert.equal(JSON.stringify(spec), before);
  assert.deepEqual(repaired.elements.table?.props.rows, [
    ["Island Sushi", ""],
    ["Koco Bell", "5.0"],
  ]);
});

test("a short table row is padded and a long row is truncated to the header length", () => {
  const spec: CardSpec = {
    root: "card",
    elements: {
      card: { type: "Card", props: { title: "t" }, children: ["table"] },
      table: {
        type: "Table",
        props: {
          headers: ["place", "where", "stars"],
          rows: [["Island Sushi"], ["Koco Bell", "2999 N Lakeharbor", "5.0", "one cell too many"], []],
        },
        children: [],
      },
    },
  };
  const repaired = repairSpec(spec);
  assert.deepEqual(repaired.elements.table?.props.headers, ["place", "where", "stars"]);
  assert.deepEqual(repaired.elements.table?.props.rows, [
    ["Island Sushi", "", ""],
    ["Koco Bell", "2999 N Lakeharbor", "5.0"],
    ["", "", ""],
  ]);
});

test("numeric header and cell values become strings", () => {
  const spec: CardSpec = {
    root: "card",
    elements: {
      card: { type: "Card", props: { title: "t" }, children: ["table"] },
      table: {
        type: "Table",
        props: {
          headers: ["day", 2026],
          rows: [
            ["mon", 12],
            ["tue", 0],
          ],
        },
        children: [],
      },
    },
  };
  const repaired = repairSpec(spec);
  assert.deepEqual(repaired.elements.table?.props.headers, ["day", "2026"]);
  assert.deepEqual(repaired.elements.table?.props.rows, [
    ["mon", "12"],
    ["tue", "0"],
  ]);
});

test("rows that are not arrays are dropped, and a non-array rows prop becomes empty", () => {
  const spec: CardSpec = {
    root: "card",
    elements: {
      card: { type: "Card", props: { title: "t" }, children: ["a", "b"] },
      a: { type: "Table", props: { headers: ["x", "y"], rows: [["one", "two"], "nope", 42, null, ["three"]] }, children: [] },
      b: { type: "Table", props: { headers: ["x"], rows: "not rows" }, children: [] },
    },
  };
  const repaired = repairSpec(spec);
  assert.deepEqual(repaired.elements.a?.props.rows, [
    ["one", "two"],
    ["three", ""],
  ]);
  assert.deepEqual(repaired.elements.b?.props.rows, []);
});

test("a table with no usable headers keeps an empty rows array", () => {
  const spec: CardSpec = {
    root: "card",
    elements: {
      card: { type: "Card", props: { title: "t" }, children: ["a", "b", "c"] },
      a: { type: "Table", props: { rows: [["x", "y"]] }, children: [] },
      b: { type: "Table", props: { headers: [], rows: [["x"]] }, children: [] },
      c: { type: "Table", props: { headers: "place,where", rows: [["x", "y"]] }, children: [] },
    },
  };
  const repaired = repairSpec(spec);
  for (const id of ["a", "b", "c"]) {
    assert.deepEqual(repaired.elements[id]?.props.headers, [], `${id} headers`);
    assert.deepEqual(repaired.elements[id]?.props.rows, [], `${id} rows`);
  }
});

test("non-table elements keep their props untouched", () => {
  const spec = orphanSpec();
  const repaired = repairSpec(spec);
  assert.deepEqual(repaired.elements.text?.props, { content: "All within twenty minutes of downtown" });
  assert.deepEqual(repaired.elements.card?.props, { title: "Weekend ramen", subtitle: "Three spots worth the drive" });
});

test("an empty spec and a spec with one element both survive", () => {
  const empty = repairSpec({ root: "card", elements: {} });
  assert.equal(empty.root, "card");
  assert.deepEqual(empty.elements, {});

  const one = repairSpec({
    root: "card",
    elements: { card: { type: "Card", props: { title: "Just a title" }, children: [] } },
  });
  assert.deepEqual(Object.keys(one.elements), ["card"]);
  assert.deepEqual(one.elements.card?.children, []);
  assert.deepEqual(one.elements.card?.props, { title: "Just a title" });
});

test("body text written as a Card or Section prop renders as a Text block below the title", async () => {
  const { toCard } = await import("@json-render/chat");
  const { cardToBlockKit } = await import("@chat-adapter/slack");
  const spec: CardSpec = {
    root: "card",
    elements: {
      card: { type: "Card", props: { title: "hi niko", text: "this is step two: title plus some text" }, children: ["s"] },
      s: { type: "Section", props: { content: "inside a section" }, children: [] },
    },
  };
  const blocks = cardToBlockKit(toCard(repairSpec(spec)));
  assert.deepEqual(
    blocks.map((block: any) => block.text?.text),
    ["hi niko", "this is step two: title plus some text", "inside a section"],
  );
});

test("withoutImages drops the picture and keeps the rest of the card", async () => {
  const { toCard } = await import("@json-render/chat");
  const { cardToBlockKit } = await import("@chat-adapter/slack");
  const { withoutImages } = await import("../agent/lib/cards/card-spec.ts");
  // The card Slack refused on 2026-12-13: an .svg banner it could not download.
  const spec: CardSpec = {
    root: "card",
    elements: {
      card: { type: "Card", props: { title: "Hack Club", imageUrl: "https://assets.hackclub.com/banners/2025.svg" }, children: ["ctx", "img", "fields", "actions"] },
      ctx: { type: "Text", props: { content: "hackclub.com" }, children: [] },
      img: { type: "Image", props: { url: "https://assets.hackclub.com/banners/2025.svg", alt: "Hack Club" }, children: [] },
      fields: { type: "Fields", props: {}, children: ["f1"] },
      f1: { type: "Field", props: { label: "Served as", value: "markdown" }, children: [] },
      actions: { type: "Actions", props: {}, children: ["open"] },
      open: { type: "LinkButton", props: { label: "Open hackclub.com", url: "https://hackclub.com" }, children: [] },
    },
  };
  const images = (blocks: any[]) => blocks.filter((block) => block.type === "image" || block.accessory?.type === "image").length;
  assert.equal(images(cardToBlockKit(toCard(repairSpec(spec)))), 2);

  const stripped = repairSpec(withoutImages(spec));
  const blocks = cardToBlockKit(toCard(stripped));
  assert.equal(images(blocks), 0);
  // Nothing else was lost: the title, the text, the field and the button are all still there.
  const flat = JSON.stringify(blocks);
  for (const kept of ["Hack Club", "hackclub.com", "Served as", "Open hackclub.com"]) assert.match(flat, new RegExp(kept));
  assert.deepEqual(stripped.elements.card?.props, { title: "Hack Club" });
  assert.deepEqual(stripped.elements.card?.children, ["ctx", "fields", "actions"]);
  assert.equal(stripped.elements.img, undefined);
  // The input spec is untouched.
  assert.equal(spec.elements.img?.type, "Image");
  assert.equal(spec.elements.card?.props.imageUrl, "https://assets.hackclub.com/banners/2025.svg");
});
