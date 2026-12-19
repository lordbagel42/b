import { defineMemory, defineMemoryProvider } from "eve/memory";
import { isScheduleAuth } from "eve/schedules";
import { defineTool } from "eve/tools";
import { z } from "zod";
import { appOf, trusted, who } from "../lib/caller.js";
import { applyEdits, editInput } from "../lib/memory/memory-edit.js";
import * as repo from "../lib/memory/memory-repo.js";
import { isOwner } from "../lib/owner.js";
import { messageText, onlyText, saidIn, textOf, turnStart } from "../lib/said.js";
import { MAX_CHARS, guardSql } from "../lib/memory/sql-guard.js";
import * as transcripts from "../lib/memory/transcripts.js";
import { mark } from "../lib/models/turn-clock.js";

type Message = { role: string; content: unknown; kind?: string; metadata?: Record<string, unknown> };

// Every keyed message a recall can leave in the session, so a turn without one clears them all.
const cleared = (content: string) =>
  ["memory-repo", "memory-relevant", "memory-people", "memory-elsewhere", "voice", "voice-check"].map((id) => ({ id, content }));

// What people and b said during this turn: no tool calls, reasoning, or eve's own framework messages.
function turnLines(messages: readonly Message[], turn: { id: string; input: readonly unknown[] }, author: string | undefined) {
  return (
    messages
      .slice(turnStart(messages, turn))
      .filter((m) => (m.role === "user" && (m.kind === undefined || m.kind === "user")) || m.role === "assistant")
      .map((m) => ({ role: m.role, text: textOf(m).trim(), author: m.role === "user" ? author : "b" }))
      // A wake-up's "nothing open" is never shown to anyone; kept, it replays as b's voice elsewhere.
      .filter((line) => line.text && !(line.role === "assistant" && /^\s*nothing open[.!]?\s*$/i.test(line.text)))
  );
}

// the turn text usage matching may read: only b's own replies, tool calls, and their outputs. The owner's message is what retrieved the note, and the injected recall block echoes it, so neither is evidence b used it.
function turnText(messages: readonly Message[], turn: { id: string; input: readonly unknown[] }) {
  const kept = messages.slice(turnStart(messages, turn)).filter((m) => m.role === "assistant" || m.role === "tool");
  // Escaped newlines would glue an "n" onto the next word and hide a repeated phrase.
  return JSON.stringify(kept)
    .replace(/\\[nrt]/g, " ")
    .slice(0, 50_000);
}

const provider = defineMemoryProvider({
  recall: {
    async "turn.started"(ctx) {
      try {
        const caller = ctx.session.auth.current;
        const said = trusted(caller) ? saidIn(ctx.turn.input) : "";
        // A guest's words are only matched against names, for public cards.
        const guest =
          said || !caller || isScheduleAuth(caller)
            ? undefined
            : { heard: saidIn(ctx.turn.input), sender: caller.authenticator === "slack" ? caller.principalId : undefined };
        const app = appOf(caller);
        const { recallBudget, recallTurn, voiceMessages } = await import("../lib/memory/recall.js");
        const { willDispatch } = await import("../lib/abilities/dispatch.js");
        const signal = AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(recallBudget(app))]);
        // Someone's own message, not b's background work or a webhook: only these can skip recall.
        const live = !!caller && !isScheduleAuth(caller) && !["worker", "worker-report", "events", "routine"].includes(String(app));
        const text = live ? messageText(ctx.turn.input) : null;
        const space = ctx.conversation?.space?.id ?? "";
        const messages = await recallTurn({
          signal,
          said,
          sessionId: ctx.session.id,
          turnId: ctx.turn?.id,
          guest,
          app,
          oneOnOne: app !== "slack" || /^slack:[^:]+:D/.test(space),
          plain: live ? onlyText(ctx.turn.input) : null,
          // A known command needs no recall only when dispatch will answer it without a model.
          command: live && willDispatch(caller, text) ? text : null,
          midway: ctx.messages.some((m) => m.role === "assistant"),
        });
        if (!messages) return { messages: cleared("Recall skipped for this turn.") };
        // The voice reminder rides with each message b answers to its owner. A worker report counts:
        // b relays it to the owner, and those relays were the flattest replies b sent.
        const toOwner = (said && !isScheduleAuth(caller) && app !== "worker" && app !== "events") || app === "worker-report";
        if (toOwner) {
          const last = [...ctx.messages].reverse().find((m) => m.role === "assistant");
          messages.push(...(await voiceMessages(last ? textOf(last) : null, signal)));
        }
        // Everything from here to the first model call is eve's own prompt assembly, so this mark
        // is where b's own turn work ends (see the pre_model line's marks).
        mark(ctx.session.id, ctx.turn?.id, "hook");
        return { messages };
      } catch (error) {
        // A broken memory shouldn't take b down; say so and carry on.
        console.error("memory recall failed", error);
        return { messages: cleared("Your long-term memory is unavailable right now.") };
      }
    },
  },
  capture: {
    async "turn.completed"(ctx) {
      const caller = ctx.session.auth.current;
      // Evals are rehearsals: nothing they say belongs in the record b learns from.
      if (isScheduleAuth(caller) || caller?.attributes.via === "eval") return;
      const messages = ctx.messages as Message[];
      // None of the four reads another's result, so one failing (a Postgres error saving the
      // transcript, say) doesn't cost the turn the others, and the step that settles the turn waits
      // for the slowest instead of all of them in a row. Awaited: a serverless instance may freeze
      // once the hook returns.
      const jobs = {
        transcript: async () =>
          transcripts.saveTurn(
            {
              operationId: ctx.operationId,
              sessionId: ctx.session.id,
              place: ctx.conversation?.space?.id ?? ctx.conversation?.channel.kind,
              app: appOf(caller),
              // When someone else joined the turn, the user lines can't be attributed to one person.
              lines: turnLines(messages, ctx.turn, ctx.session.auth.steeredBy?.length ? undefined : who(ctx.session.auth)),
            },
            ctx.abortSignal,
          ),
        "recall-use": async () => {
          const { recordUsed } = await import("../lib/memory/recall-use.js");
          await recordUsed({ turnId: ctx.turn.id, sessionId: ctx.session.id, text: turnText(messages, ctx.turn) });
        },
        "unsent-promise": async () => (await import("../lib/voice/call-ends.js")).checkUnsentPromise(ctx),
        learn: async () => (await import("../lib/abilities/learn-queue.js")).queueTurn(ctx),
      };
      const names = Object.keys(jobs) as (keyof typeof jobs)[];
      const results = await Promise.allSettled(names.map((name) => jobs[name]()));
      results.forEach((result, i) => {
        if (result.status === "rejected") console.warn(`memory_capture_failed ${names[i]}`, result.reason);
      });
    },
    // Before a long session is summarized, keep what only its tool calls held (lib/memory/journal.ts).
    // Never throws: a failure here would fail the compaction.
    async "compaction.requested"(ctx) {
      const caller = ctx.session.auth.current;
      if (isScheduleAuth(caller) || caller?.attributes.via === "eval") return;
      try {
        const { flush } = await import("../lib/memory/journal.js");
        const saved = await flush(
          { id: ctx.session.id, who: who(ctx.session.auth) ?? "unknown" },
          ctx.messages as Message[],
          ctx.abortSignal,
        );
        if (saved) console.log(`journal_saved ${JSON.stringify({ session: ctx.session.id, commit: saved.commit })}`);
      } catch (error) {
        console.error("saving the journal before compaction failed", error);
      }
    },
  },
  async tools(ctx) {
    const by = who(ctx.session.auth) ?? "dream";
    const commitMessage = (why: string) => `${why.trim()}\n\nvia ${by}, session ${ctx.session.id}`;

    async function retire(input: { path: string; claim: string; why: string; replaced_by: string; sha?: string }, signal: AbortSignal) {
      const { archivePathFor, planRetire } = await import("../lib/memory/retire.js");
      const path = repo.cleanPath(input.path);
      const file = await repo.readFile(path, signal);
      if (!file) throw new Error(`${path} doesn't exist.`);
      if (input.sha && input.sha !== file.sha) throw new Error("Note changed. Inspect the source again.");
      const archived = archivePathFor(path);
      const target = await repo.readFile(archived, signal);
      const at = new Date().toISOString();
      const replacedBy = input.sha ? `${input.replaced_by.trim()} (corrected ${at}, ${by}, session ${ctx.session.id})` : input.replaced_by;
      const plan = planRetire({
        path,
        content: file.content,
        archive: target?.content ?? null,
        claim: input.claim,
        why: input.why,
        replacedBy,
        replacementLine: input.sha ? replacedBy : undefined,
        at,
      });
      // Archive first: if the second write conflicts, no live claim has been lost.
      const saved = await repo.writeFile(
        archived,
        plan.archive,
        commitMessage(`retire a claim from ${path}: ${input.why}`),
        target?.sha,
        signal,
      );
      const live = await repo.writeFile(
        path,
        plan.content,
        commitMessage(`retire claim from ${path} (now in ${archived})`),
        file.sha,
        signal,
      );
      return {
        retired: true,
        removed: plan.removed,
        wasAt: `${path}:${plan.line}`,
        archivedAt: archived,
        replacement: replacedBy,
        commits: { archive: saved.commit, live: live.commit },
      };
    }

    async function checkSize(path: string, content: string, signal: AbortSignal) {
      const { sizeLimitError } = await import("../lib/memory/memory-limits.js");
      const error = sizeLimitError(repo.cleanPath(path), content, await repo.listFiles(signal));
      if (error) throw new Error(error);
    }

    const tools = {
      source: defineTool({
        description:
          "Why do you remember this? Inspect a note line from search_notes, its stated citations and recent file history. Use read_conversations to verify a cited session; file history alone is not evidence for a claim.",
        inputSchema: z.object({ path: z.string().min(1), line: z.number().int().positive() }),
        async execute({ path, line }, call) {
          const file = await repo.readFile(path, call.abortSignal);
          const text = file?.content.split("\n")[line - 1];
          if (!file || !text?.trim()) throw new Error("No claim there. Search notes again.");
          const { citations } = await import("../lib/memory/retire.js");
          return {
            path: file.path,
            sha: file.sha,
            line,
            text,
            citations: citations(text),
            fileHistory: await repo.history(path, 5, call.abortSignal),
          };
        },
      }),

      correct: defineTool({
        description:
          "For an explicit owner correction, replace one live fact in place, citing this session and archiving the old line. Inspect with source first. Use retire instead for removal without replacement.",
        inputSchema: z.object({
          path: z.string().min(1),
          sha: z.string().min(1),
          claim: z.string().min(6).describe("Unique fragment of the old line"),
          replaced_by: z.string().trim().min(1).max(300).describe("Complete new line, including any bullet or card prefix"),
          why: z.string().min(1).max(600),
        }),
        async execute(input, call) {
          const caller = ctx.session.auth.current;
          if (!caller || !isOwner(caller) || (caller.attributes.via && caller.attributes.via !== "voice"))
            throw new Error("Owner corrections only.");
          return retire(input, call.abortSignal);
        },
      }),

      read: defineTool({
        description: "Read one file from your memory repo.",
        inputSchema: z.object({ path: z.string().min(1) }),
        async execute({ path }, call) {
          const file = await repo.readFile(path, call.abortSignal);
          if (!file) throw new Error(`${path} doesn't exist. The file list is in your recalled memory.`);
          return { path: file.path, sha: file.sha, content: file.content };
        },
      }),

      write: defineTool({
        description:
          "Create or fully replace a Markdown file in your memory repo; each write is one commit. Top-level files load into every conversation, so keep them short and put detail in folders. " +
          "A note can't grow past 8,000 bytes, nor the top-level notes past 10,000 together; a write that shrinks a file always goes through. " +
          "Prefer edit for small changes to an existing file.",
        inputSchema: z.object({
          path: z.string().min(1).describe("Such as people/raygen.md or projects/atom.md"),
          content: z.string().max(60_000),
          why: z.string().min(1).max(200).describe("Commit message: what changed and why"),
          sha: z
            .string()
            .optional()
            .describe(
              "To replace an existing file, the sha memory__read returned, so a change made since you read it isn't lost. Omit for a new file.",
            ),
        }),
        async execute({ path, content, why, sha }, call) {
          await checkSize(path, content, call.abortSignal);
          return repo.writeFile(path, content, commitMessage(why), sha, call.abortSignal);
        },
      }),

      edit: defineTool({
        description:
          "Replace exact, unique pieces of text in a memory file; one commit. Read the file first. " +
          "For several changes to one file, pass the rest in edits instead of making more edit calls.",
        inputSchema: editInput,
        async execute({ path, old, new: replacement, edits = [], why }, call) {
          const file = await repo.readFile(path, call.abortSignal);
          if (!file) throw new Error(`${path} doesn't exist.`);
          const content = applyEdits(path, file.content, [{ old, new: replacement }, ...edits]);
          await checkSize(file.path, content, call.abortSignal);
          return repo.writeFile(path, content, commitMessage(why), file.sha, call.abortSignal);
        },
      }),

      delete: defineTool({
        description: "Delete a file from your memory repo; one commit. Git keeps the old version.",
        inputSchema: z.object({ path: z.string().min(1), why: z.string().min(1).max(200) }),
        async execute({ path, why }, call) {
          return repo.deleteFile(path, commitMessage(why), call.abortSignal);
        },
      }),

      retire: defineTool({
        description:
          "Retire one note line that is wrong, stale, or contradicted by the real system: it is removed from the live file " +
          "and filed under archive/ with the date, why it died, and what replaced it. Use this instead of editing a claim in " +
          "place or writing the correction beside it, because a corrected line left next to its stale twin keeps getting " +
          "recalled as if both were true. Archive material is never recalled automatically, so the old claim cannot reach " +
          "you again unless you deliberately read it. Write the replacement claim first (in this file or wherever it " +
          "belongs), check the claim against the real system, then retire the old line in the same run.",
        inputSchema: z.object({
          path: z.string().min(1).describe("The file the claim is in now, such as lessons.md or people/U08R4KDL6UF.md."),
          claim: z.string().min(6).describe("A distinctive fragment of the one line to retire; it must match exactly one line."),
          why: z.string().min(1).max(600).describe("Why it is dead: what it claimed, and what is actually true."),
          replaced_by: z
            .string()
            .min(1)
            .max(600)
            .describe("What you hold instead now, even when it lives in another file; say so when nothing does."),
        }),
        async execute(input, call) {
          return retire(input, call.abortSignal);
        },
      }),

      search_notes: defineTool({
        description:
          "Search every file in your memory repo for lines containing all the given words (case-insensitive). Returns matching lines with their file and line number.",
        inputSchema: z.object({ words: z.string().min(1).describe("Space-separated words; a line must contain all of them") }),
        async execute({ words }, call) {
          const terms = words.toLowerCase().split(/\s+/).filter(Boolean);
          const hits: { path: string; line: number; text: string }[] = [];
          for (const file of await repo.readAll(call.abortSignal)) {
            file.content.split("\n").forEach((text, i) => {
              const lower = text.toLowerCase();
              if (terms.every((term) => lower.includes(term))) hits.push({ path: file.path, line: i + 1, text: text.slice(0, 300) });
            });
          }
          return { hits: hits.slice(0, 50), more: Math.max(0, hits.length - 50) };
        },
      }),

      search_conversations: defineTool({
        description:
          "Search everything ever said to you and by you, across all conversations. This is the raw record, so use it to check or recover details your notes lack. " +
          'Query syntax is like a web search: words, "exact phrase", or, -excluded. Results are ranked by relevance. ' +
          "Each hit names its app (slack, imessage, whatsapp, voice, ...). Search for what was said, not the app's name; filter by app with `app`.",
        inputSchema: z.object({
          query: z.string().min(1),
          app: z.string().optional().describe("Only this app, such as imessage, whatsapp, slack, or voice."),
          since: z.string().datetime({ offset: true }).optional().describe("ISO time, inclusive"),
          until: z.string().datetime({ offset: true }).optional().describe("ISO time, exclusive"),
          limit: z.number().int().min(1).max(50).default(15),
        }),
        async execute(input, call) {
          return await transcripts.search(
            { text: input.query, app: input.app, since: input.since, until: input.until, limit: input.limit },
            call.abortSignal,
          );
        },
      }),

      recent_conversations: defineTool({
        description:
          "List your most recent conversations across every app (Slack, iMessage, WhatsApp, voice, ...), newest first, with the last thing said in each. " +
          'Use it when someone says "continue our iMessage conversation here" or "what were we just talking about": find the conversation, then read it with read_conversations by its sessionId.',
        // Required arguments: DeepSeek drops optional ones.
        inputSchema: z.object({
          app: z.string().describe('An app such as imessage, whatsapp, slack, or voice, or "" for all.'),
          hours: z
            .number()
            .int()
            .min(1)
            .max(24 * 30)
            .describe("How far back, such as 24."),
        }),
        async execute({ app, hours }, call) {
          return {
            conversations: await transcripts.recent({ app: app.trim().toLowerCase() || undefined, hours, limit: 15 }, call.abortSignal),
          };
        },
      }),

      read_conversations: defineTool({
        description:
          "Read conversations in order for a time window, or one whole conversation by its sessionId from a search hit or recent_conversations (pass an early `since` to get all of it). Use it to see the context around a search hit or to review a day.",
        inputSchema: z.object({
          since: z.string().datetime({ offset: true }),
          until: z.string().datetime({ offset: true }).optional(),
          sessionId: z.string().optional(),
          limit: z.number().int().min(1).max(500).default(200),
        }),
        async execute(input, call) {
          return { lines: await transcripts.between(input, call.abortSignal) };
        },
      }),

      describe_log: defineTool({
        description:
          "List the transcript log's tables and columns, with row estimates, the exact transcript bounds, and two sample transcript rows. Run this before query_log so the SQL names real columns.",
        inputSchema: z.object({}),
        async execute() {
          return transcripts.describeLog();
        },
      }),

      query_log: defineTool({
        description:
          "Run a read-only SQL query over the transcript log (b_transcript, and b_recall_use for recall usage). Single SELECT or WITH only, no parameters, other tables are refused, and it runs read-only with a 5 second timeout. Run describe_log first to list the columns.",
        inputSchema: z.object({
          sql: z.string().min(1).describe("One SELECT or WITH query, no parameters"),
          limit: z.number().int().min(1).max(200).default(50),
        }),
        async execute(input) {
          const guarded = guardSql(input.sql);
          if (!guarded.ok) return { error: guarded.error };
          try {
            const json = await transcripts.queryLog(guarded.sql, input.limit);
            return json.length > MAX_CHARS
              ? `${json.slice(0, MAX_CHARS)}\n... (cut at ${MAX_CHARS} characters; narrow the query with filters, aggregates, or a lower limit)`
              : json;
          } catch (error) {
            return { error: `query failed: ${(error as Error).message}`.slice(0, 300) };
          }
        },
      }),

      read_log_window: defineTool({
        description:
          "Read one whole conversation from the transcript log verbatim, in row order, paged by transcript row id with from and to. The closing line says how many turns sit before and after the window, so another call can page either way.",
        inputSchema: z.object({
          sessionId: z.string().min(1),
          from: z.number().int().positive().optional(),
          to: z.number().int().positive().optional(),
          limit: z.number().int().min(1).max(200).default(60),
        }),
        async execute(input) {
          return transcripts.logWindow({ sessionId: input.sessionId, from: input.from, to: input.to, limit: input.limit });
        },
      }),

      recall_stats: defineTool({
        description:
          "Show which recalled note lines turns actually used, from the usage record over injected lines seen at least twice. Use top to find pointers worth keeping, bottom to find lines that get injected but never used.",
        inputSchema: z.object({
          direction: z.enum(["top", "bottom"]),
          limit: z.number().int().min(1).max(50).default(10),
        }),
        async execute(input) {
          const { stats } = await import("../lib/memory/recall-use.js");
          const rows = await stats({ direction: input.direction, limit: input.limit });
          const header = input.direction === "top" ? "Recall use, most used first:" : "Recall use, least used first:";
          if (!rows.length) return `${header}\nNo recalled note lines have been injected at least twice yet.`;
          const lines = rows.map((row) => {
            const snippet = row.snippet.replace(/^-+\s*/, "");
            const shown = snippet.length > 80 ? `${snippet.slice(0, 80)}...` : snippet;
            return `${row.path}:${row.line}  ${row.used}/${row.injected} used (${Math.round(row.rate * 100)}%)  - ${shown}`;
          });
          return [header, ...lines].join("\n");
        },
      }),

      history: defineTool({
        description: "List recent commits to your memory repo, optionally for one file, to see how and why a memory changed.",
        inputSchema: z.object({ path: z.string().optional(), limit: z.number().int().min(1).max(50).default(15) }),
        async execute({ path, limit }, call) {
          return { commits: await repo.history(path, limit, call.abortSignal) };
        },
      }),
    };
    const caller = ctx.session.auth.current;
    // Raw SQL over the log only where the owner typed the turn, or b's own schedules. Delegated turns
    // (email, webhooks, MCP, voice, SMS, workers) carry text anyone can write, so they don't get it.
    if (caller && (isScheduleAuth(caller) || (isOwner(caller) && !caller.attributes.via))) return tools;
    const { describe_log: _describe, query_log: _query, ...rest } = tools;
    if (trusted(caller)) return rest;
    const { read, search_notes, history } = tools;
    return { read, search_notes, history };
  },
});

// One memory for b, shared across everyone it talks to, like a person's memory.
export default defineMemory({
  description: "Your long-term memory.",
  provider,
  scope: "b",
});
