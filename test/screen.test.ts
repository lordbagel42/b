// Tests b's pure pre-flight checks for a canvas spec (agent/lib/satellites/screen.ts): the same
// cheap structural warnings the canvas server returns, so a bad spec can be flagged
// to the model before it is sent to the Inspiron display. No I/O: hand-built specs.
import assert from "node:assert/strict";
import { test } from "node:test";

import { specWarnings } from "../agent/lib/satellites/screen.ts";

const validSpec = {
  theme: { accent: "#22d3ee" },
  root: "app",
  elements: {
    app: { type: "column", props: { padding: 40, gap: 24 }, children: ["title", "temp", "chart1"] },
    title: { type: "text", props: { text: "Boise", size: "lg", color: "muted" } },
    temp: { type: "stat", props: { label: "now", value: 41, unit: "°F", icon: "thermometer" } },
    chart1: {
      type: "chart",
      props: { kind: "line", categories: ["0", "1"], series: [{ name: "temp", values: [41, 43] }] },
    },
  },
};

test("a valid spec has no warnings", () => {
  assert.deepEqual(specWarnings(validSpec), []);
});

test("an unknown element type warns", () => {
  const spec = {
    root: "app",
    elements: {
      app: { type: "column", children: ["weird"] },
      weird: { type: "frobnicate", props: {} },
    },
  };
  const warnings = specWarnings(spec);
  assert.ok(warnings.some((w) => /unknown element type 'frobnicate' in 'weird'/.test(w)), warnings.join("; "));
});

test("a missing root warns, as does a root that is not in elements", () => {
  assert.ok(specWarnings({ elements: { app: { type: "text", props: { text: "hi" } } } }).some((w) => /root/.test(w)));
  assert.ok(specWarnings({ root: "nope", elements: { app: { type: "text", props: { text: "hi" } } } }).some((w) => /root 'nope' is not in elements/.test(w)));
});

test("children naming a missing key warn", () => {
  const spec = {
    root: "app",
    elements: {
      app: { type: "column", children: ["title", "ghost"] },
      title: { type: "text", props: { text: "hi" } },
    },
  };
  assert.ok(specWarnings(spec).some((w) => /missing child 'ghost'/.test(w)));
});

test("an oversized spec warns over the soft limit and errors over 64 KB", () => {
  const base = (n: number) => ({ root: "t", elements: { t: { type: "text", props: { text: "x".repeat(n) } } } });
  assert.ok(specWarnings(base(40_000)).some((w) => /32 KB/.test(w)));
  assert.ok(specWarnings(base(70_000)).some((w) => /64 KB/.test(w)));
});

test("an unknown icon name warns", () => {
  const spec = { root: "i", elements: { i: { type: "icon", props: { name: "banana" } } } };
  assert.ok(specWarnings(spec).some((w) => /unknown icon 'banana' in 'i'/.test(w)));
});

test("a non-object spec warns instead of throwing", () => {
  assert.deepEqual(specWarnings(null), ["spec must be an object"]);
  assert.deepEqual(specWarnings("nope"), ["spec must be an object"]);
  assert.ok(specWarnings({ root: "t" }).some((w) => /elements/.test(w)));
});
