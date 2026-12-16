import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

const SPEC_DOC = `Spec format: {theme?, root, elements} where elements is a flat map of key -> {type, props?, children?, visible?}; containers reference children by key, and visible:false hides an element and its subtree. theme is {accent, bg} (hex).
Containers (children): column, row, grid {columns}, stack (each child positioned by its own props.place: fill/center/top/bottom/left/right/top-left/top-right/bottom-left/bottom-right), pages {active: child key or index}.
Content types: text {text, size, color, mono}, icon {name, size}, image {src (https), fit}, stat {label, value, unit, icon}, badge {text}, divider, spacer {size}, progress {value, min, max, label, color}, gauge {value, min, max, unit, label, color}, sparkline {data, color}.
Data types: chart, table {headers, rows, align?, caption?}, fields {items: [{label, value}], columns}.
Common props on any element: width, height (px number, "fill" or "50%"), grow, padding (n | [v,h] | [t,r,b,l]), gap, align, justify, background, border, radius, color. variant:"card" gives a rounded dark surface (bg #131a22, 1px #1f2a35 outline, radius 16, padding 20).
size tokens for text/stats: xs 14, sm 17, md 21, lg 28, xl 40, xxl 56, huge 84, or a raw number. color tokens: "muted", "accent", or a hex value.
Icons (props.name): thermometer, droplet, humidity, wind, sun, moon, cloud, rain, snow, zap, clock, activity, gauge, check, alert, info, star, heart, bot, message, battery.
chart props: kind line|area|bar|pie|donut, title, categories (x labels), series [{name, values, color?}] for line/area/bar, segments [{label, value, color?}] for pie/donut, plus min, max, unit, xLabel, yLabel, height, legend.
Compact weather example:
{"theme":{"accent":"#22d3ee"},"root":"app","elements":{"app":{"type":"column","props":{"padding":40,"gap":24},"children":["title","hero","fields1"]},"title":{"type":"text","props":{"text":"Boise","size":"lg","color":"muted"}},"hero":{"type":"row","props":{"gap":32,"grow":1},"children":["temp","chart1"]},"temp":{"type":"stat","props":{"label":"now","value":41,"unit":"°F","icon":"thermometer"}},"chart1":{"type":"chart","props":{"kind":"line","grow":1,"categories":["0","1","2"],"series":[{"name":"temp","values":[41,43,45]}]}},"fields1":{"type":"fields","props":{"columns":3,"items":[{"label":"humidity","value":"38%"},{"label":"wind","value":"7 mph"},{"label":"high","value":"52°F"}]}}}}`;

const screen_show = defineTool({
  description: `Put a designed panel on the owner's Inspiron wall display (1600x900) for ttl_minutes (0 = the default 5; the server clamps to 1-30), then mission control comes back by itself when the TTL expires. Nothing is shown permanently: use screen_reset to bring mission control back early. This does NOT wake a panel that is asleep with DPMS off unless wake is true. screenshot:true saves a picture of the real display a few seconds after the panel appears and returns its path on the pi Satellite.

${SPEC_DOC}`,
  inputSchema: z.object({
    spec: z.record(z.string(), z.unknown()).describe("The canvas spec object: {theme?, root, elements}. Give it in full; elements is a flat map of key -> element."),
    ttl_minutes: z.number().describe("How long to show the panel, in minutes, before mission control returns by itself. 0 = the default 5. Clamped to 1-30."),
    title: z.string().describe('A short label for the panel footer, such as "weather". "" for no title (the footer then just says b).'),
    wake: z.boolean().describe("True to force the Inspiron panel on (xset dpms force on) before showing/screenshotting. False leaves a sleeping panel asleep."),
    screenshot: z.boolean().describe("True to save a PNG screenshot of the real display a few seconds after the panel appears, and return its path."),
  }),
  availableInSubagents: false,
  label: { start: ({ title }) => (title ? `Showing “${title}” on the wall display` : "Showing a panel on the wall display") },
  async execute({ spec, ttl_minutes, title, wake, screenshot }) {
    const { pushScreen } = await import("../lib/satellites/screen.js");
    const result = await pushScreen({ spec, ttlMinutes: ttl_minutes, title, wake, screenshot });
    return {
      ok: result.ok,
      view: result.view ?? null,
      expires_at: result.expires_at ?? null,
      warnings: result.warnings ?? [],
      screenshot: result.screenshot ?? null,
      ...(result.error ? { error: result.error } : {}),
    };
  },
});

export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? screen_show : null));
