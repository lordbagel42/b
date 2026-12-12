// This closed vocabulary is the entire data boundary between reports and the repair host.
export const fixtures = {
  "report-note": { input: "fixed + 2001 x", expected: "400 note limit 2000", control: "invalid status -> 400 status" },
  "note-trim": { input: "501 x", expected: "500 x + …", control: "500 x unchanged" },
} as const;

export type Fixture = keyof typeof fixtures;

export function classify(text: string): Fixture | null {
  if (/stream|compound|permission|approval|device|deploy|credential/i.test(text)) return null;
  if (/report/i.test(text) && /note/i.test(text)) {
    if (/status/i.test(text) && /too long|oversiz|2,?001|limit/i.test(text)) return "report-note";
    if (/trim|ellipsis|truncat|500 character/i.test(text)) return "note-trim";
  }
  return null;
}
