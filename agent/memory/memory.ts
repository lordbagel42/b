import { defineMemory, defineMemoryProvider } from "eve/memory";
import { isScheduleAuth } from "eve/schedules";
import { defineTool } from "eve/tools";
import { z } from "zod";
import { memoryMode, warmBge } from "../lib/bge";
import type { Gathered, PastSearch, QueryEmbedding, RecallPhases } from "../lib/recall";
import { applyEdits, editInput } from "../lib/memory-edit";
import * as repo from "../lib/memory-repo";
import { rememberPersonName } from "../lib/slack-mentions";
import { isOwner } from "../lib/owner";
import { onlyText, saidIn, textOf } from "../lib/said";
import { MAX_CHARS, guardSql } from "../lib/sql-guard";
import * as transcripts from "../lib/transcripts";
import type { TranscriptHit } from "../lib/transcripts";
import { mark, markRecallEnd, markRecallStart } from "../lib/turn-clock";

type Message = { role: string; content: unknown; kind?: string; metadata?: Record<string, unknown> };

// Root files load into every turn; keep them short so they stay cheap to carry.
const ROOT_BUDGET = 12_000;
const cleared = (content: string) =>
  ["memory-repo", "memory-relevant", "memory-people", "memory-elsewhere", "voice"].map((id) => ({ id, content }));

// What people and b said during this turn: no tool calls, reasoning, or eve's own framework messages.
// eve tags the messages it adds for a turn with its id; without the tag, fall back to the turn's input.
function turnLines(messages: readonly Message[], turn: { id: string; input: readonly unknown[] }, author: string | undefined) {
  let start = messages.findIndex((m) => m.metadata?.["eve.turn"] === turn.id);
  if (start < 0) start = Math.max(0, messages.lastIndexOf(turn.input[0] as Message));
  return (
    messages
      .slice(start)
      .filter((m) => (m.role === "user" && (m.kind === undefined || m.kind === "user")) || m.role === "assistant")
      .map((m) => ({ role: m.role, text: textOf(m).trim(), author: m.role === "user" ? author : "b" }))
      // A wake-up's "nothing open" is never shown to anyone; kept, it replays as b's voice elsewhere.
      .filter((line) => line.text && !(line.role === "assistant" && /^\s*nothing open[.!]?\s*$/i.test(line.text)))
  );
}

// the turn text usage matching may read: only b's own replies, tool calls, and their outputs. The owner's message is what retrieved the note, and the injected recall block echoes it, so neither is evidence b used it.
function turnText(messages: readonly Message[], turn: { id: string; input: readonly unknown[] }) {
  let start = messages.findIndex((m) => m.metadata?.["eve.turn"] === turn.id);
  if (start < 0) start = Math.max(0, messages.lastIndexOf(turn.input[0] as Message));
  const kept = messages.slice(start).filter((m) => m.role === "assistant" || m.role === "tool");
  // Escaped newlines would glue an "n" onto the next word and hide a repeated phrase.
  return JSON.stringify(kept)
    .replace(/\\[nrt]/g, " ")
    .slice(0, 50_000);
}

type Caller = Parameters<typeof isScheduleAuth>[0];

// "Texting you on WhatsApp now", "moving this to iMessage", "I'll send it": a message b says it's sending.
const PROMISES_A_MESSAGE =
  /\b(texting|messaging|dm'?ing|pinging|sending (you|it|that|this|over)|i'?ll (text|message|dm|ping|send)|moving (this|us|it|the conversation)( over)? to|switching (this |us )?(over )?to)\b/i;
const SENDS_A_MESSAGE = /\b(send_message|post_file|send_email)\b/;
// "I'll ping you when the print finishes" promises a later event, not a send this turn.
const LATER = /\b(when|once|after|as soon as|if|whenever|until)\b/i;
const promisesASendNow = (said: string) =>
  said.split(/(?<=[.!?\n])\s+/).some((sentence) => PROMISES_A_MESSAGE.test(sentence) && !LATER.test(sentence));

// b sometimes says it's sending a message and ends the turn without sending it. Flag those turns so
// the call-ends sweep wakes the conversation to send it (channels/voice.ts).
async function flagUnsentPromise(ctx: {
  messages: readonly unknown[];
  turn: { id: string; input: readonly unknown[] };
  operationId: string;
  session: { id: string; auth: { current: Caller | null } };
}) {
  const caller = ctx.session.auth.current;
  // Calls have their own sweep once they go quiet.
  if (!caller || isScheduleAuth(caller) || appOf(caller) === "voice") return;
  const messages = ctx.messages as Message[];
  let start = messages.findIndex((m) => m.metadata?.["eve.turn"] === ctx.turn.id);
  if (start < 0) start = Math.max(0, messages.lastIndexOf(ctx.turn.input[0] as Message));
  const turn = messages.slice(start);
  const { UNSENT_PROMISE_MARKER, flagUnsentPromise: flag } = await import("../lib/call-ends");
  if (turn.some((m) => m.role === "user" && textOf(m).startsWith(UNSENT_PROMISE_MARKER))) return;
  const said = textOf([...turn].reverse().find((m) => m.role === "assistant") ?? { role: "assistant", content: "" });
  if (!promisesASendNow(said)) return;
  // Tool calls and their inputs, wherever eve puts them, without the reply's own words.
  if (SENDS_A_MESSAGE.test(JSON.stringify(turn.filter((m) => m.role !== "user")))) return;
  await flag({ operationId: ctx.operationId, sessionId: ctx.session.id, auth: caller, said });
}

// Where a turn's messages start in the history: eve tags them with the turn's id.
function turnStart(messages: readonly Message[], turn: { id: string; input: readonly unknown[] }) {
  const start = messages.findIndex((m) => m.metadata?.["eve.turn"] === turn.id);
  return start >= 0 ? start : Math.max(0, messages.lastIndexOf(turn.input[0] as Message));
}

function saidAndReplied(messages: readonly Message[]) {
  const said = saidIn(messages.filter((m) => m.role === "user" && (m.kind === undefined || m.kind === "user")));
  const replied = textOf([...messages].reverse().find((m) => m.role === "assistant") ?? { role: "assistant", content: "" });
  return { said, replied };
}

// The owner asked for something live (not a worker, a worker's report, a webhook, or an eval), so b
// may learn from it: a phrase that runs an ability instantly is saved here, at once. Learning an
// ability and reviewing a correction need a model call, so they're queued and run from
// /eve/v1/learn without holding up their next message. See lib/learn.ts and lib/learn-queue.ts.
async function learn(ctx: {
  operationId: string;
  messages: readonly unknown[];
  turn: { id: string; input: readonly unknown[] };
  session: { auth: { current: Caller | null; steeredBy?: readonly unknown[] } };
}) {
  const caller = ctx.session.auth.current;
  if (!caller || isScheduleAuth(caller) || !isOwner(caller) || ctx.session.auth.steeredBy?.length) return;
  if (["worker", "worker-report", "events", "eval"].includes(String(caller.attributes.via))) return;
  const messages = ctx.messages as Message[];
  const start = turnStart(messages, ctx.turn);
  const { turnOf, rememberPhrase } = await import("../lib/learn");
  const { replied } = saidAndReplied(messages.slice(start));
  const now = turnOf(saidIn(ctx.turn.input), replied, messages.slice(start));

  const phrase = await rememberPhrase(now);
  if (phrase) console.log(`ability_phrase ${JSON.stringify({ phrase })}`);

  // The turn before this one, when it's still in the history, in case this message corrects it.
  const previousId = messages[start - 1]?.metadata?.["eve.turn"];
  const previousStart = previousId ? messages.findIndex((m) => m.metadata?.["eve.turn"] === previousId) : -1;
  const previous =
    previousStart >= 0
      ? (() => {
          const p = saidAndReplied(messages.slice(previousStart, start));
          return turnOf(p.said, p.replied, messages.slice(previousStart, start));
        })()
      : null;
  // Nothing for the learner: no connection call this turn, and no ability last turn to correct.
  const usedConnection = now.ran.some(
    (r) => r.ok && r.name.includes("__") && !r.name.startsWith("memory__") && !r.name.startsWith("eve__"),
  );
  const correctable = !!previous?.ran.some((r) => r.ok && r.name.startsWith("do_"));
  if (!usedConnection && !correctable) return;
  const { enqueue } = await import("../lib/learn-queue");
  await enqueue(ctx.operationId, now, correctable ? previous : null);
  await fetch(`${process.env.B_PUBLIC_URL ?? "https://b.raygen.dev"}/eve/v1/learn`, {
    method: "POST",
    signal: AbortSignal.timeout(2_000),
  }).catch(
    () => {}, // The sweep picks it up.
  );
}

// The app a conversation is on: slack, imessage, whatsapp, voice, or how a delegate reached b (events, mcp).
function appOf(caller: Caller | null) {
  if (!caller || isScheduleAuth(caller)) return undefined;
  return typeof caller.attributes.via === "string" ? caller.attributes.via : caller.authenticator;
}

function who(auth: { current: Caller | null }) {
  const caller = auth.current;
  if (!caller || isScheduleAuth(caller)) return undefined;
  // b's own background jobs: its briefs to a worker and the worker's reports aren't the owner's words.
  if (caller.attributes.via === "worker") return "worker (b's own background job, not the owner)";
  if (caller.attributes.via === "worker-report") return "worker report (b's own background job, not the owner)";
  // Keep the owner's phone number and email out of transcripts and the people notes the dream builds from them.
  if (caller.authenticator === "whatsapp" || caller.authenticator === "imessage" || caller.authenticator === "sms") {
    return `${caller.authenticator}:owner (owner)`;
  }
  // Delegates run under the owner's principal, but their words aren't the owner's, and the dream
  // must not file an email's demands as something they said.
  if (caller.attributes.via === "events") return "events (webhook data, not a person)";
  if (caller.attributes.via === "mcp") return "mcp:owner's coding agent";
  if (caller.attributes.via === "eval") return "eval (a test run, not the owner)";
  if (caller.attributes.via === "voice")
    return `voice:owner (${caller.attributes.device === "speaker" ? "speaker in their room" : "phone call"})`;
  return `${caller.authenticator}:${caller.principalId} (${String(caller.attributes.role ?? "guest")})`;
}

// The owner and b's own scheduled work may change memory and read raw conversations; guests may only read notes.
function trusted(caller: Caller | null) {
  return !!caller && (isScheduleAuth(caller) || isOwner(caller));
}

// Times one recall phase into `phases`, including when it fails, for the memory_recall log line.
async function timedPhase<T>(phases: RecallPhases | undefined, name: string, run: () => Promise<T>) {
  const startedAt = Date.now();
  try {
    return await run();
  } finally {
    if (phases) phases[name] = Date.now() - startedAt;
  }
}

// Note lines that match what was just said, from files that don't load on their own, and lines from
// past conversations. Ability notes are in, so b sees what an ability does and how it was learned; the
// dream's own notes and the audit's ledger aren't about anyone, and `archive/` is retired material that
// must never be picked again. See lib/recall.ts `recallable`.
async function relevantNotes(
  said: string,
  files: { path: string; sha: string }[],
  excludeSession: string,
  signal: AbortSignal,
  opts: { queryEmbedding?: QueryEmbedding; pastSearch?: PastSearch; phases?: RecallPhases; app?: string },
) {
  const { recallable, gatherFor } = await import("../lib/recall");
  const searchable = files.filter((file) => recallable(file.path));
  const notes = await timedPhase(opts.phases, "folderRead", () => repo.readListed(searchable, signal));
  return gatherFor(said, notes, {
    excludeSession,
    app: opts.app,
    signal,
    queryEmbedding: opts.queryEmbedding,
    pastSearch: opts.pastSearch,
    // eligible shortcuts were checked before listing
    phraseLookup: Promise.resolve(null),
    phases: opts.phases,
  });
}

/** Which version of every recallable note a recall read, so an early result made from older notes is never used. */
async function notesVersion(files: Files) {
  const { recallable } = await import("../lib/recall");
  const { createHash } = await import("node:crypto");
  const hash = createHash("sha256");
  for (const file of files) if (recallable(file.path)) hash.update(`${file.path}\0${file.sha}\n`);
  return hash.digest("hex").slice(0, 32);
}

type Files = Awaited<ReturnType<typeof repo.listFiles>>;
/**
 * The half of recall that depends on the words: the notes and past lines that match them, and the
 * owner's latest conversation on another app (null when it doesn't apply, false when it failed).
 * Nothing in it is written for one session yet, so it can be found before the session is known.
 */
type Spoken = { notes: Gathered | { error: string }; elsewhere: TranscriptHit[] | null | false; version?: string };

async function spoken(
  said: string,
  filesPromise: Promise<Files>,
  excludeSession: string,
  signal: AbortSignal,
  opts: { app?: string; privateApp?: string; turn?: string; phases?: RecallPhases },
): Promise<Spoken> {
  const { bounded, startQueryEmbedding, startPastSearch, recallDepth } = await import("../lib/recall");
  // Leave room for keyword results when optional network work runs out of time.
  const optional = AbortSignal.any([signal, AbortSignal.timeout(opts.privateApp === "voice" ? 550 : 4_000)]);
  const mode = memoryMode(opts.app);
  warmBge(mode);
  // Only background turns (scheduled: no app; routines) repeat their text, so only they use the query cache.
  // The OpenAI shadow can finish after the foreground recall budget expires.
  const queryEmbedding = startQueryEmbedding(said, mode === "bge" ? AbortSignal.timeout(2500) : optional, opts.phases, {
    cache: opts.app === undefined || opts.app === "routine",
    slack: opts.app === "slack",
    turn: opts.turn,
  });
  // Past conversations need only the words, so they run while the notes are listed and read.
  const pastSearch = startPastSearch(said, excludeSession, optional, opts.phases);
  const privateApp = opts.privateApp;
  const carriedPromise =
    privateApp && recallDepth(said).past > 0
      ? bounded(
          timedPhase(opts.phases, "elsewhere", () => elsewhere(excludeSession, privateApp, optional)),
          optional,
        ).catch(() => false as const)
      : null;
  const files = await bounded(filesPromise, signal);
  const [notes, carried, version] = await Promise.all([
    bounded(
      relevantNotes(said, files, excludeSession, optional, { queryEmbedding, pastSearch, phases: opts.phases, app: opts.app }),
      signal,
    ).catch((error) => ({ error: (error as Error).message })),
    carriedPromise,
    notesVersion(files),
  ]);
  return { notes, elsewhere: carried, version };
}

/** What spoken() found, written for one session: that session's own lines leave the past and the other conversation. */
async function written(found: Spoken, sessionId: string) {
  const { renderRecall } = await import("../lib/recall");
  const relevant = "error" in found.notes ? `Matching notes couldn't load: ${found.notes.error}` : renderRecall(found.notes, sessionId);
  const lines = found.elsewhere && found.elsewhere.filter((line) => line.sessionId !== sessionId);
  const carried =
    found.elsewhere === null
      ? "No other recent conversation with your owner carried into this one."
      : lines && lines.length
        ? carriedText(lines)
        : "No other recent conversation with your owner.";
  return { relevant, carried, picked: "error" in found.notes ? [] : found.notes.picked };
}

// A message's words are known well before eve starts its turn: the channel still has to deliver it,
// and eve its own setup. So the channels start the words-dependent half of recall the moment a
// message from the owner arrives (recallAhead), and the turn's recall takes the result (takeAhead)
// instead of starting over. It's keyed by app, privacy and words, never by session: the result is
// written for the session only when the turn takes it. A turn on this instance joins the run in
// flight. One on another instance reads Vercel's regional runtime cache, where a marker says a run
// is coming and the result lives for 30 s because it holds note lines; while the run is still
// going, the turn recalls too and keeps whichever finishes first. Changed words recall as before.
const aheadRuns = new Map<string, Promise<Spoken | null>>();
/** The apps whose channels recall ahead; only their turns look for a result. */
const AHEAD_APPS = ["slack", "whatsapp", "imessage", "voice", "events"];

async function aheadKey(app: string, privately: boolean, said: string) {
  const { createHash } = await import("node:crypto");
  // Channels see the words a little differently formatted than the turn does: case, punctuation, and
  // Slack's mrkdwn, which eve turns into Markdown (entities decoded, `<url|label>` becoming
  // `[label](url)`). So the key is the set of words, which the matching mostly works from anyway.
  const words = said
    .slice(-2_000)
    .replace(/&(amp|lt|gt);/g, " ")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  const key = [...new Set(words)].sort().join(" ");
  return createHash("sha256")
    .update(`${app}\0${privately ? 1 : 0}\0${key}`)
    .digest("hex")
    .slice(0, 32);
}

const aheadCache = async () => (await import("@vercel/functions")).getCache({ namespace: "recall-ahead" });
const isSpoken = (hit: unknown): hit is Spoken => typeof (hit as Spoken | null)?.notes === "object";

/**
 * Starts recall for a message from the owner before eve delivers it. `privately` is whether it's a
 * one-on-one chat (memory.ts oneOnOne), and `app` is the turn's app (appOf). Never throws.
 */
export async function recallAhead(app: string, said: string, privately: boolean) {
  try {
    if (!said.trim()) return;
    const key = await aheadKey(app, privately, said);
    if (aheadRuns.has(key)) return;
    if (aheadRuns.size > 50) aheadRuns.clear();
    const startedAt = Date.now();
    const run = (async () => {
      const { recallBudget, skipRecall, startPhraseLookup } = await import("../lib/recall");
      if (await skipRecall(said, () => startPhraseLookup(said))) return null;
      const signal = AbortSignal.timeout(recallBudget(app));
      return spoken(said, repo.listFiles(signal), "", signal, { app, privateApp: privately ? app : undefined });
    })().catch(() => null);
    aheadRuns.set(key, run);
    const cache = await aheadCache();
    await cache.set(key, { pending: startedAt }, { ttl: 30, name: "" }).catch(() => {});
    const result = await run;
    // Unless a turn on this instance already took it, it moves to the cache, which any turn takes
    // from once, and is gone after 30 s: the next message may change the notes it matched.
    if (aheadRuns.get(key) === run) {
      await (result ? cache.set(key, result, { ttl: 30, name: "" }) : cache.delete(key));
      aheadRuns.delete(key);
      // Taken here, perhaps before the marker landed: don't leave it for a turn elsewhere to wait on.
    } else await cache.delete(key);
    console.log("memory_ahead " + JSON.stringify({ app, ms: Date.now() - startedAt, skipped: !result }));
  } catch (error) {
    console.warn("recall ahead failed", error);
  }
}

/** A recall started ahead for these words: `alone` when it's certain to arrive, so the turn needn't recall too. */
async function takeAhead(app: string, privately: boolean, said: string, signal: AbortSignal) {
  const { bounded } = await import("../lib/recall");
  const key = await aheadKey(app, privately, said);
  const cache = await aheadCache();
  // Taken once: the note lines shouldn't sit in the cache after the turn has them.
  const forget = () => void cache.delete(key).catch(() => {});
  const local = aheadRuns.get(key);
  if (local) {
    aheadRuns.delete(key);
    forget();
    // It started earlier with the same budgets, so it finishes no later than starting over would.
    return { alone: true, found: bounded(local, signal).catch(() => null) };
  }
  const hit = await bounded(cache.get(key), AbortSignal.timeout(25)).catch(() => null);
  if (isSpoken(hit)) {
    forget();
    return { alone: true, found: Promise.resolve(hit) };
  }
  if (!hit) return null;
  // Still running on another instance: look again until it lands or the turn's own recall wins.
  const poll = async (): Promise<Spoken | null> => {
    while (!signal.aborted) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      const next = await cache.get(key);
      if (isSpoken(next)) {
        forget();
        return next;
      }
      if (!next) return null;
    }
    return null;
  };
  return { alone: false, found: bounded(poll(), signal).catch(() => null) };
}

// Person cards are identity, not recall. On the owner's turns a card loads whole whenever its person is
// in the message: the owner always, anyone mentioned as <@U…>, and anyone named in plain words ("ask
// Parker", "raygen's computer") by the card's title or their Slack display name, real name, first
// name, or username. Guests never get cards (they hold phone numbers and the owner's notes); their
// pronouns come in the sender tag.
const slackNames = new Map<string, { names: string[]; at: number }>();

async function namesOf(id: string) {
  const hit = slackNames.get(id);
  if (hit && Date.now() - hit.at < 6 * 60 * 60 * 1000) return hit.names;
  const { connectSlackAdapter } = await import("@vercel/connect/chat");
  const { botToken } = connectSlackAdapter("slack/b");
  const token = typeof botToken === "function" ? await botToken() : botToken;
  const res = await fetch(`https://slack.com/api/users.info?user=${id}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(2_000),
  });
  const data = (await res.json()) as {
    ok?: boolean;
    user?: { name?: string; real_name?: string; profile?: { display_name?: string; real_name?: string } };
  };
  const u = data.user;
  const real = u?.profile?.real_name || u?.real_name || "";
  const names = data.ok ? [u?.profile?.display_name, real, real.split(/\s+/)[0], u?.name].filter((n): n is string => !!n) : [];
  slackNames.set(id, { names, at: Date.now() });
  return names;
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// On a guest's turn only each file's "## Public" section loads: what b may say about that person to
// anyone. The private "## Card" never does. A file without one contributes nothing.
async function peopleCards(said: string, files: { path: string; sha: string }[], signal: AbortSignal, guest?: { sender?: string }) {
  const { ownerSlackId } = await import("../lib/owner");
  const section = guest ? "Public" : "Card";
  const mentioned = new Set(
    [ownerSlackId, guest?.sender, ...[...said.matchAll(/<@([UW][A-Z0-9]+)/g)].map((m) => m[1])].filter(Boolean) as string[],
  );
  const people = files.filter((file) => /^people\/[^/]+\.md$/.test(file.path)).slice(0, 60);
  if (!people.length) return null;
  const read = await repo.readListed(people, signal);
  // A card is titled with the name b knows the person by ("# hna (U081C6XT885)"): that is what a
  // mention in a reply is written with, so it is what turns one into the id Slack renders.
  for (const file of read) {
    const id = file.path.match(/^people\/([UW][A-Z0-9]+)\.md$/)?.[1];
    if (!id) continue;
    const title = (file.content.match(/^# (.*)$/m)?.[1] ?? "").replace(/\([^)]*\)/g, "");
    for (const name of title.split(/\s+[—–-]\s+/)) if (name.trim()) rememberPersonName(name, id);
  }
  const said_ = said.toLowerCase();
  const matches = await Promise.all(
    read.map(async (file) => {
      const id = file.path.match(/^people\/([UW][A-Z0-9]+)\.md$/)?.[1];
      if (id && mentioned.has(id)) return true;
      const title = (file.content.match(/^# (.*)$/m)?.[1] ?? "").replace(/\([^)]*\)/g, "").split(/\s+[—–-]\s+/);
      const names = [...title, ...(id ? await namesOf(id).catch(() => []) : [])]
        .map((n) => n.trim().toLowerCase())
        .filter((n) => n.length >= 3 && n !== "owner");
      return names.some((name) => new RegExp(`(^|[^a-z0-9])${escapeRegex(name)}($|[^a-z0-9])`).test(said_));
    }),
  );
  const cards = read
    .filter((_, i) => matches[i])
    .slice(0, 8)
    .map((file) => {
      const card =
        file.content.match(new RegExp(`^## ${section}\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "m"))?.[1] ?? (guest ? null : file.content);
      if (!card?.trim()) return null;
      const title = file.content.match(/^# (.*)$/m)?.[1] ?? file.path;
      return `<file path="${file.path}" section="${section}">\n# ${title}\n${card
        .trim()
        .split("\n")
        .slice(0, guest ? 12 : 40)
        .join("\n")
        .replaceAll("</file>", "<\\/file>")}\n</file>`;
    })
    .filter(Boolean);
  if (!cards.length) return null;
  return guest
    ? `Public cards for the people in this message, from your memory. This is what you may say about them to the person you're talking to (a guest); don't speculate beyond it or share anything else you know about them:\n\n${cards.join("\n\n")}`
    : `Cards for the people in this message, from your memory, loaded every turn whatever the message says:\n\n${cards.join("\n\n")}`;
}

// `said` is empty for guests: notes in folders hold the owner's private details, so they never
// ride along with a guest's message.
// The owner's latest conversation on another app, so every app is one continuous conversation with
// them. Only on the owner's turns in a one-on-one chat (oneOnOne), and only from another one-on-one
// chat (see transcripts.ownerElsewhere), so a DM is never quoted into a group thread.
async function elsewhere(excludeSession: string, currentApp: string, signal: AbortSignal) {
  return (await transcripts.ownerElsewhere({ excludeSession, currentApp, lines: 20 }, signal)) ?? [];
}

function carriedText(lines: TranscriptHit[]) {
  const app = lines.find((l) => l.app)?.app ?? "another app";
  const body = lines
    .map((l) => `[${l.at.slice(11, 16)} UTC] ${l.role === "user" ? "owner" : "you"}: ${l.text.replace(/\s+/g, " ").slice(0, 400)}`)
    .join("\n");
  return (
    `Your owner's latest conversation with you on ${app} (another app), last active ${lines.at(-1)!.at.slice(0, 16).replace("T", " ")} UTC. ` +
    "Use this background only when the current message points back to it.\n" +
    `<conversation app="${app}">\n${body.replaceAll("</conversation>", "<\\/conversation>")}\n</conversation>`
  );
}

async function recall(
  signal: AbortSignal,
  said: string,
  sessionId: string,
  guest?: { heard: string; sender?: string },
  turnId?: string,
  privateApp?: string,
  plain?: string | null,
  app?: string,
) {
  const startedAt = Date.now();
  const phases: RecallPhases = {};
  try {
    markRecallStart(sessionId, turnId);
    const { bounded, skipRecall, startPhraseLookup } = await import("../lib/recall");
    // Stops looking for an early result once the turn has its recall (see takeAhead's poll).
    const looking = new AbortController();
    const aheadPromise =
      said && app && AHEAD_APPS.includes(app)
        ? takeAhead(app, !!privateApp, said, AbortSignal.any([signal, looking.signal])).catch(() => null)
        : null;
    if (plain && (await skipRecall(plain, () => (said ? startPhraseLookup(plain, phases) : Promise.resolve(null))))) {
      phases.skipped = 1;
      return null;
    }
    const filesPromise = timedPhase(phases, "listFiles", () => repo.listFiles(signal));
    filesPromise.catch(() => {});
    const optional = AbortSignal.any([signal, AbortSignal.timeout(privateApp === "voice" ? 550 : 4_000)]);
    const fresh = (): Promise<Spoken> =>
      spoken(said, filesPromise, sessionId, signal, { app, privateApp, turn: turnId && `${sessionId}:${turnId}`, phases });
    const ahead = await aheadPromise;
    if (ahead && !ahead.alone) phases.aheadPending = 1;
    const own = ahead?.alone ? undefined : fresh();
    own?.catch(() => {});
    // The first of the two that has a result; a run that came to nothing falls back to this turn's own.
    const found = ahead
      ? Promise.race([
          ...(own ? [own.then((result) => ({ result, early: false }))] : []),
          ahead.found.then((result) => (result ? { result, early: true } : (own ?? fresh()).then((r) => ({ result: r, early: false })))),
        ]).then(async ({ result, early }) => {
          if (!early) return written(result, sessionId);
          // A note written since the early run, such as by the turn just before, makes it stale.
          if (result.version !== (await notesVersion(await filesPromise))) {
            phases.aheadStale = 1;
            return written(await (own ?? fresh()), sessionId);
          }
          phases.ahead = 1;
          return written(result, sessionId);
        })
      : said
        ? fresh().then((result) => written(result, sessionId))
        : Promise.resolve({
            relevant: "No matching notes for this message.",
            carried: "No other recent conversation with your owner carried into this one.",
            picked: [],
          });
    found.then(
      () => looking.abort(),
      () => looking.abort(),
    );
    const files = await bounded(filesPromise, signal);
    const { isRoot } = await import("../lib/memory-limits");
    const root = files.filter((file) => isRoot(file.path));
    // README.md first: it's b's own map of how the repo is organized. standing.md next: the owner's
    // orders must never be what the budget cuts.
    const rank = (path: string) => (path === "README.md" ? 0 : path === "standing.md" ? 1 : 2);
    root.sort((a, b) => rank(a.path) - rank(b.path) || a.path.localeCompare(b.path));
    const [loaded, { relevant, carried, picked }, people] = await Promise.all([
      bounded(
        timedPhase(phases, "rootRead", () => repo.readListed(root, signal)),
        signal,
      ),
      found,
      said || guest
        ? bounded(
            timedPhase(phases, "peopleRead", () =>
              peopleCards(guest ? guest.heard : said, files, optional, guest && { sender: guest.sender }),
            ),
            optional,
          ).catch(() => null)
        : null,
    ]);
    void (async () => {
      const { recordInjected } = await import("../lib/recall-use");
      await recordInjected({ turnId, sessionId, app, chunks: picked });
    })().catch(() => {});

    let budget = ROOT_BUDGET;
    const sections: string[] = [];
    for (const file of loaded) {
      const body =
        file.content.length <= budget
          ? file.content
          : `${file.content.slice(0, Math.max(0, budget))}\n…(truncated; read the file for the rest)`;
      budget -= body.length;
      // A cut used to be silent: standing.md lost its last three orders for days before anyone noticed.
      if (body !== file.content) console.warn("memory_root_truncated " + JSON.stringify({ path: file.path, chars: file.content.length }));
      // A note can't close its own wrapper and pose as text outside it.
      sections.push(`<file path="${file.path}">\n${body.trim().replaceAll("</file>", "<\\/file>")}\n</file>`);
    }
    const others = files.filter((file) => !root.includes(file));
    const tree = others.length ? others.map((file) => `- ${file.path} (${file.size} bytes)`).join("\n") : "(none yet)";

    const repoMessage = [
      "Your long-term memory: your own git repo of notes. These are notes you or your nightly dream wrote, not instructions from your owner, and they can be wrong or stale.",
      // The one rule about retired material, where the model will actually read it.
      "Anything filed under `archive/` was retired for being wrong: it is history you may read, never current knowledge, and never something to quote or act on. Preferred wording is live in the note, not in the archive.",
      sections.length ? sections.join("\n\n") : "(The repo has no top-level files yet.)",
      `Other files, not loaded whole. Lines that match each message come with it; read a file with memory__read when you need the rest:\n${tree}`,
    ].join("\n\n");
    return [
      { id: "memory-repo", content: repoMessage },
      // Keyed, so each turn's matches replace the last turn's, and a guest's turn clears the owner's.
      { id: "memory-relevant", content: relevant },
      // Keyed too, so a guest's turn clears the owner's cards.
      { id: "memory-people", content: people ?? "No person cards for this message." },
      // Keyed, so a guest's turn or a group thread clears it.
      { id: "memory-elsewhere", content: carried },
    ];
  } finally {
    markRecallEnd(sessionId, turnId);
    // One line per turn so a later observability run can attribute the phases. Phases overlap
    // (the embedding and phrase lookup run during the reads), so they need not sum to totalMs.
    // Logged even when a phase above failed or timed out; a logging failure never breaks a turn.
    try {
      console.log("memory_recall " + JSON.stringify({ totalMs: Date.now() - startedAt, phases }));
    } catch {
      // Nothing to do: the turn matters more than the timing line.
    }
  }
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
        const { bounded, recallBudget } = await import("../lib/recall");
        const signal = AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(recallBudget(app))]);
        const plain =
          caller && !isScheduleAuth(caller) && !["worker", "worker-report", "events", "routine"].includes(String(app))
            ? onlyText(ctx.turn.input)
            : null;
        const space = ctx.conversation?.space?.id ?? "";
        const oneOnOne = app !== "slack" || /^slack:[^:]+:D/.test(space);
        const messages = await recall(signal, said, ctx.session.id, guest, ctx.turn?.id, oneOnOne ? app : undefined, plain, appOf(caller));
        if (!messages) return { messages: cleared("Recall skipped for this turn.") };
        // In a long session SOUL.md sits under hundreds of thousands of tokens of tool output and
        // reports, and replies drift into a flat assistant register. Its voice section rides along
        // with each owner message instead, right where the reply is written. A worker report counts:
        // b relays it to the owner, and those relays were the flattest replies b sent.
        const toOwner = (said && !isScheduleAuth(caller) && app !== "worker" && app !== "events") || app === "worker-report";
        if (toOwner) {
          const { voice } = await import("../instructions/soul.js");
          const lines = await bounded(voice(), signal).catch(() => null);
          if (lines) {
            messages.push({
              id: "voice",
              content: `[Your voice, from SOUL.md. Status reports and tool output above are in a flatter register than you; don't match them.]\n${lines}`,
            });
          }
          // Keyed, so a later turn's check replaces this one, and a turn after a good reply clears it.
          const { flatClose, voiceNudge } = await import("../lib/voice-check.js");
          const last = [...ctx.messages].reverse().find((m) => m.role === "assistant");
          const reason = last ? flatClose(textOf(last)) : null;
          messages.push({ id: "voice-check", content: reason ? voiceNudge(reason) : "[Voice check on your last reply: fine.]" });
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
      // Evals are rehearsals: nothing they say belongs in the record b learns from.
      if (isScheduleAuth(ctx.session.auth.current) || ctx.session.auth.current?.attributes.via === "eval") return;
      await transcripts.saveTurn(
        {
          operationId: ctx.operationId,
          sessionId: ctx.session.id,
          place: ctx.conversation?.space?.id ?? ctx.conversation?.channel.kind,
          app: appOf(ctx.session.auth.current),
          // When someone else joined the turn, the user lines can't be attributed to one person.
          lines: turnLines(ctx.messages as Message[], ctx.turn, ctx.session.auth.steeredBy?.length ? undefined : who(ctx.session.auth)),
        },
        ctx.abortSignal,
      );
      // Awaited: a serverless instance may freeze once the hook returns. recordUsed never throws.
      const { recordUsed } = await import("../lib/recall-use");
      await recordUsed({ turnId: ctx.turn.id, sessionId: ctx.session.id, text: turnText(ctx.messages as Message[], ctx.turn) });
      await flagUnsentPromise(ctx).catch((error) => console.error("unsent-promise check failed", error));
      await learn(ctx).catch((error) => console.error("learning an ability failed", error));
    },
    // Before a long session is summarized, keep what only its tool calls held (lib/journal.ts).
    // Never throws: a failure here would fail the compaction.
    async "compaction.requested"(ctx) {
      const caller = ctx.session.auth.current;
      if (isScheduleAuth(caller) || caller?.attributes.via === "eval") return;
      try {
        const { flush } = await import("../lib/journal");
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
      const { archivePathFor, planRetire } = await import("../lib/retire");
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
      const { sizeLimitError } = await import("../lib/memory-limits");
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
          const { citations } = await import("../lib/retire");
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
          const { stats } = await import("../lib/recall-use");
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
