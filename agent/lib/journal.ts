// Saving what a long session found before compaction summarizes it away, like OpenClaw's
// pre-compaction memory flush. Transcripts already keep everything people and b said, so what's at
// risk is what only tool calls held: entity IDs, hosts and paths, the exact call that finally worked,
// what failed and why. One long-context call reads the history about to be compacted and appends
// what's worth keeping to journal/<date>.md, which the dream folds into notes.

type Part = { type?: string; text?: string; toolName?: string; input?: unknown; output?: { value?: unknown } };
type Message = { role: string; content: unknown };

const MODEL = "deepseek/deepseek-v4.1-flash";
// About 200K tokens: the newest end of the history, where the unsaved work is.
const MAX_CHARS = 800_000;
// Hard ceiling on generation length. In 12h of production journal_flush lines the largest
// legitimate fire produced 8,036 output tokens, while two runaways produced 33,363 and 28,253
// (the former more than 4x its 8,258 input tokens, ~87s nearly hitting the 90s abort). Capping
// at 10,000 turns that worst case into ~27s instead of ~90s, awaited on the turn's critical path.
export const MAX_OUTPUT_TOKENS = 10_000;

const clip = (value: unknown, max: number) => {
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

/** The history as plain lines, tool calls and results included, newest kept when it's too long. */
export function historyText(messages: readonly Message[]) {
  const lines = messages.flatMap((m) => {
    if (typeof m.content === "string") return [`${m.role}: ${clip(m.content, 4_000)}`];
    if (!Array.isArray(m.content)) return [];
    return (m.content as Part[]).flatMap((p) => {
      if (p.type === "text" && p.text) return [`${m.role}: ${clip(p.text, 4_000)}`];
      if (p.type === "tool-call") return [`call ${p.toolName}: ${clip(p.input, 2_000)}`];
      if (p.type === "tool-result") return [`result ${p.toolName}: ${clip(p.output?.value, 3_000)}`];
      return [];
    });
  });
  const text = lines.join("\n");
  return text.length > MAX_CHARS ? text.slice(-MAX_CHARS) : text;
}

export async function flush(session: { id: string; who: string }, messages: readonly Message[], signal?: AbortSignal) {
  const startedAt = Date.now();
  let chars = 0;
  let modelMs: number | undefined;
  let writeMs: number | undefined;
  let modelStartedAt: number | undefined;
  let writeStartedAt: number | undefined;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let totalTokens: number | undefined;
  let finishReason: string | undefined;
  // One journal_flush line per exit, so the model call and the repo write stop being one silent
  // gap. Like the pre_model line, this is what makes the cost queryable later. Never throws.
  const log = (outcome: "short" | "nothing" | "saved" | "unsaved" | "error") => {
    try {
      console.log(
        "journal_flush " +
          JSON.stringify({
            ms: Date.now() - startedAt,
            chars,
            outcome,
            ...(modelMs !== undefined ? { modelMs } : {}),
            ...(writeMs !== undefined ? { writeMs } : {}),
            ...(inputTokens !== undefined ? { inputTokens } : {}),
            ...(outputTokens !== undefined ? { outputTokens } : {}),
            ...(totalTokens !== undefined ? { totalTokens } : {}),
            ...(finishReason !== undefined ? { finish: finishReason } : {}),
          }),
      );
    } catch {
      // The log line is never worth breaking the flush for.
    }
  };
  try {
    const text = historyText(messages);
    chars = text.length;
    if (text.length < 2_000) {
      log("short");
      return null;
    }
    const { generateText } = await import("ai");
    modelStartedAt = Date.now();
    const { text: found, usage, finishReason: doneFinishReason } = await generateText({
      model: MODEL,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      abortSignal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(90_000)]),
      system: `This is b's working history from one long session, about to be compacted into a short summary. People's and b's words are kept elsewhere; tool calls and their results are not. Write down what b would need in a later session and could only find again by redoing the work:
- names, IDs, hosts, paths, and settings b found (an entity ID, which machine runs what)
- the exact call or command that finally worked, and what didn't and why
- decisions made and things left unfinished

One self-contained bullet per fact, with enough context to make sense alone. No chit-chat, no narration, no secrets, tokens, passwords, or keys. If nothing is worth keeping, reply with exactly NOTHING.`,
      prompt: text,
    });
    modelMs = Date.now() - modelStartedAt;
    inputTokens = typeof usage?.inputTokens === "number" ? usage.inputTokens : undefined;
    outputTokens = typeof usage?.outputTokens === "number" ? usage.outputTokens : undefined;
    totalTokens = typeof usage?.totalTokens === "number" ? usage.totalTokens : undefined;
    finishReason = doneFinishReason;
    const bullets = found.trim();
    if (!bullets || bullets === "NOTHING") {
      log("nothing");
      return null;
    }

    writeStartedAt = Date.now();
    const repo = await import("./memory-repo.js");
    const day = new Date().toISOString().slice(0, 10);
    const path = `journal/${day}.md`;
    const entry = `\n## ${new Date().toISOString().slice(11, 16)}Z, ${session.who}, session ${session.id}\n\n${bullets}\n`;
    // Two sessions can compact at once; a stale sha means re-read and append again.
    for (let attempt = 0; attempt < 3; attempt++) {
      const file = await repo.readFile(path, signal);
      const content = file ? `${file.content.trimEnd()}\n${entry}` : `# Journal ${day}\n\nWhat long sessions found before compaction. The dream folds these into notes.\n${entry}`;
      try {
        const saved = await repo.writeFile(path, content, `Journal: what session ${session.id} found before compaction`, file?.sha, signal);
        writeMs = Date.now() - writeStartedAt;
        log("saved");
        return saved;
      } catch (error) {
        if (attempt === 2 || !/HTTP (409|422)/.test(String(error))) throw error;
      }
    }
    writeMs = Date.now() - writeStartedAt;
    log("unsaved");
    return null;
  } catch (error) {
    if (modelMs === undefined && modelStartedAt !== undefined) modelMs = Date.now() - modelStartedAt;
    if (writeMs === undefined && writeStartedAt !== undefined) writeMs = Date.now() - writeStartedAt;
    log("error");
    throw error;
  }
}
