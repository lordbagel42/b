// The wire format shared by display adapters. No HTML, credentials, or session auth.
import { z } from "zod";

const element = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string(), style: z.enum(["plain", "bold", "muted"]).optional() }),
  z.object({ type: z.literal("field"), label: z.string(), value: z.string() }),
  z.object({
    type: z.literal("input"),
    id: z.string(),
    label: z.string(),
    placeholder: z.string().optional(),
    multiline: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("choice"),
    id: z.string(),
    label: z.string(),
    options: z
      .array(z.union([z.string(), z.object({ label: z.string(), image: z.string().url(), description: z.string() })]))
      .min(2)
      .max(20)
      .describe("Plain labels or picture cards with an HTTPS photo and a short description. Use one kind per choice."),
  }),
  z.object({ type: z.literal("button"), id: z.string(), label: z.string(), style: z.enum(["default", "primary", "danger"]).optional() }),
  z.object({ type: z.literal("link"), label: z.string(), url: z.string().url() }),
  z.object({ type: z.literal("divider") }),
]);

export const screen = z.object({
  title: z.string().min(1).max(120),
  elements: z.array(element).min(1).max(40).describe("Top to bottom. Include at least one button to submit."),
});
export const step = screen.extend({
  button: z.string().describe("Button id on the first screen."),
  choice: z.string().optional().describe("For a branch, the choice id on the first screen."),
  option: z.string().optional().describe("Exact option label for that branch."),
});
const percent = z.number().min(0).max(100);
export const detail = z
  .object({
    title: z.string().trim().min(1).max(120),
    text: z.string().trim().min(1).max(2000),
    image: z.string().url().startsWith("https://").optional(),
    alt: z.string().trim().min(1).optional(),
    highlights: z
      .array(
        z.object({
          label: z.string().trim().min(1).max(100),
          x: percent,
          y: percent,
          width: percent.positive(),
          height: percent.positive(),
        }),
      )
      .max(8)
      .default([])
      .describe("Regions on the original image. x and y are the top left. All four measurements are percentages, 0–100."),
  })
  .refine(
    (d) => (!d.image || d.alt) && d.highlights.every((h) => d.image && h.x + h.width <= 100 && h.y + h.height <= 100),
    "Provide alt text for the image and keep every highlight inside it.",
  );

export type DisplayElement = z.infer<typeof element>;
export type DisplayStep = z.infer<typeof step>;
export type DisplayDetail = z.infer<typeof detail>;
export type Display = z.infer<typeof screen> & {
  revision: number;
  steps: DisplayStep[];
  detail?: DisplayDetail & { version: string };
};
export type Selection = { revision: number; button: string; values: Record<string, string> };

export const hasOption = (e: DisplayElement, option?: string) =>
  e.type === "choice" && e.options.some((o) => (typeof o === "string" ? o : o.label) === option);

export function screenError(elements: DisplayElement[], steps: DisplayStep[] = []): string | undefined {
  const ids = elements.flatMap((e) => ("id" in e ? [e.id] : []));
  if (ids.some((id) => !id.trim()) || elements.some((e) => e.type === "button" && !e.label.trim()))
    return "Give each control an id and each button a label.";
  if (new Set(ids).size !== ids.length) return "Element ids must be unique.";
  if (!elements.some((e) => e.type === "button")) return "Add at least one button; taps are how answers reach you.";
  for (const [i, s] of steps.entries()) {
    if (!elements.some((e) => e.type === "button" && e.id === s.button)) return "Unknown step button.";
    if (
      (s.choice !== undefined || s.option !== undefined) &&
      !elements.some((e) => "id" in e && e.id === s.choice && hasOption(e, s.option))
    )
      return "Unknown step choice or option.";
    if (steps.slice(0, i).some((p) => p.button === s.button && (p.choice !== s.choice || p.option === s.option)))
      return "Use one distinct branch per option of a single choice.";
    const error = screenError(s.elements);
    if (error) return error;
  }
}

// Resolve against the authoritative screen, never a client-supplied destination.
export function select(display: Display, input: Selection) {
  if (input.revision !== display.revision) return { error: "stale" } as const;
  const button = display.elements.find((e) => e.type === "button" && e.id === input.button);
  if (button?.type !== "button") return { error: "invalid" } as const;
  const values: Record<string, string> = Object.create(null);
  for (const e of display.elements) {
    if (e.type !== "input" && e.type !== "choice") continue;
    const value = input.values[e.id];
    if (typeof value !== "string") continue;
    if (e.type === "choice" && !hasOption(e, value)) return { error: "invalid" } as const;
    if (value.trim()) values[e.id] = value.slice(0, 4000);
  }
  const branches = display.steps.filter((s) => s.button === button.id);
  const next = branches.find((s) => s.choice === undefined || values[s.choice] === s.option);
  if (branches.length && !next && !values[branches[0].choice!]) return { error: "choice" } as const;
  return { event: { page: display.title, button: button.label, id: button.id, values, displayed: next?.title }, next };
}
