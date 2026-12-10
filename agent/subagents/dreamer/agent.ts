import { defineAgent } from "eve";

// The dream's reader. SubQ Savant is on the AI Gateway with a 4M-token window, so a dream can read a
// whole day of conversations — or several, on a deep pass — in a single request instead of paging
// through them. Started only by the dream tool, which hands it the window; it reports findings and
// writes nothing itself, because applying them belongs where memory's tools live.
//
// Savant's provider 503s now and then; the gateway retries, and a dream that still fails reports the
// error to b.
export default defineAgent({
  description: "Reads a long window of b's conversations and reports what belongs in long-term memory.",
  tool: false,
  model: "subquadratic/subq-savant-1.4",
});
