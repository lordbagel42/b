// memory__edit's input and replacement rules, as pure string work so they test offline; memory.ts
// owns the read and the commit.
//
// Each rejected edit call costs a model round trip. In a day of production traces (2026-12-14),
// 7 of ~150 memory__edit calls failed validation only because DeepSeek named the fields like the
// sandbox's edit_file (oldText/newText) or sent several replacements as `edits`, and the dream made
// up to five edits to one file as five sequential calls. Those shapes now mean what they say, and
// `edits` applies several replacements in one call and one commit.

import { z } from "zod";

const replacement = z.object({
  old: z.string().min(1).describe("Exact text to replace; must appear exactly once"),
  new: z.string().describe("Replacement text; empty to delete"),
});

type Raw = Record<string, unknown>;
const isRecord = (value: unknown): value is Raw => typeof value === "object" && value !== null && !Array.isArray(value);

// oldText/newText become old/new; a call with only `edits` takes its first entry as old/new.
function normalize(input: unknown) {
  if (!isRecord(input)) return input;
  const named = (raw: unknown) =>
    isRecord(raw) ? { ...raw, old: raw.old ?? raw.oldText, new: raw.new ?? raw.newText, oldText: undefined, newText: undefined } : raw;
  const out = named(input) as Raw;
  const edits = Array.isArray(out.edits) ? out.edits.map(named) : out.edits;
  if (out.old === undefined && out.new === undefined && Array.isArray(edits) && edits.length) {
    const [first, ...rest] = edits as Raw[];
    return { ...out, old: first?.old, new: first?.new, edits: rest };
  }
  return { ...out, edits };
}

export const editInput = z.preprocess(
  normalize,
  replacement.extend({
    path: z.string().min(1),
    why: z.string().min(1).max(200),
    edits: z
      .array(replacement)
      .max(20)
      .optional()
      .describe(
        "More replacements in the same file, applied after the first and in order, in the same commit. Use it instead of several edit calls to one file.",
      ),
  }),
);

/** Applies each replacement in order to the text left by the ones before it; throws, changing nothing, if any `old` isn't there exactly once. */
export function applyEdits(path: string, content: string, edits: { old: string; new: string }[]) {
  return edits.reduce((text, edit, index) => {
    const count = text.split(edit.old).length - 1;
    if (count !== 1) {
      const which = edits.length > 1 ? `Replacement ${index + 1}'s text` : "The text";
      throw new Error(`${which} appears ${count} times in ${path}; it must appear exactly once. Nothing was saved.`);
    }
    return text.replace(edit.old, () => edit.new);
  }, content);
}
