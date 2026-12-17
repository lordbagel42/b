import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type { Turn } from "../agent/lib/abilities/learn.js";

// Exercise the real learner and dynamic do_ tools without a provider, GitHub, Postgres or devices.
const state = {
  file: null as string | null,
  offline: false,
  sent: [] as string[],
  phrases: [] as string[],
  strikes: [] as string[],
  posts: [] as { channel: string; text: string }[],
  calls: [0, 1],
  models: [] as string[],
  fail: "",
  job: null as null | { id: string; now: Turn; previous: Turn; claimed: boolean; learned?: boolean; reviewed?: boolean; done?: boolean },
  async query(sql: string, args: unknown[]) {
    const job = state.job;
    if (sql.includes("set claimed_until")) {
      if (!job || job.claimed || job.done) return { rows: [] };
      job.claimed = true;
      return { rows: [{ ...job, attempts: 1 }] };
    }
    if (sql.includes("select phrase, slug") || sql.includes("select id::text")) return { rows: [] };
    if (sql.includes("set learned")) job!.learned = true;
    else if (sql.includes("set mapping")) Object.assign(job!, { mapping: JSON.parse(String(args[1])) });
    else if (sql.includes("set reviewed")) job!.reviewed = true;
    else if (sql.includes("set done_at")) job!.done = true;
    else if (sql.includes("insert into ability_phrase")) {
      if (state.fail === "phrase") throw new Error("temporary phrase outage");
      state.phrases.push(String(args[0]));
    } else if (sql.includes("insert into ability_run")) {
      if (!args[1]) state.strikes.push(String(args[3]));
    } else if (!sql.includes("select ok") && !sql.includes("update ability_phrase")) throw new Error(sql);
    return { rows: [], rowCount: 1 };
  },
};
Object.assign(globalThis, { abilityTest: state });
globalThis.fetch = async (url, init) => {
  assert.equal(String(url), "https://slack.com/api/chat.postMessage");
  // b posts form-encoded (lib/slack/slack-api.ts).
  const form = Object.fromEntries(new URLSearchParams(String(init?.body)));
  state.posts.push({ channel: form.channel, text: form.text });
  return Response.json({ ok: true, channel: "DDM", ts: "1.0" });
};
const stubs: Record<string, string> = {
  "@vercel/connect": `export const getToken = async () => 'stub';`,
  "slack-outbound.js": `export const rememberPost = async () => {};`,
  "eve/tools": `export const defineDynamic = fn => fn, defineTool = tool => tool;`,
  "owner.js": `export const isOwner = () => true, ownerSlackId = 'UOWNER';`,
  "db.js": `export const db = async () => s;`,
  "memory-repo.js": `
    export const listFiles = async () => s.file ? [{path: 'abilities/night.md', content: s.file}] : [];
    export const readListed = async files => files;
    export const readFile = async () => {
      if (s.offline) throw new Error('offline');
      return s.file && {content: s.file, sha: 'abc'};
    };
    export const writeFile = async (_, text) => { s.file = text; return {commit: 'abc'}; };`,
  "mcp-servers.js": `
    export const mcpServers = {home: {}};
    export const withMcpClient = async (_, ctx, fn) => fn({callTool({name}) {
      s.sent.push(name); return {content: 'done'};
    }});
    export const callMcpTool = async (_, ctx, name) => { s.sent.push(name); return {content: 'done'}; };`,
  ai: `
    export const Output = {object: x => x};
    export async function generateText({system}) {
      const kind = system.includes('just ran') ? 'review' : 'learn';
      s.models.push(kind);
      if (s.fail === kind) throw new Error('temporary outage');
      if (kind === 'review') return {output: {correction: true, why: 'wrong device'}};
      return {output: {save: true, slug: 'night', name: 'Night', when: 'bedtime', calls: s.calls,
        template: '[]', args: '{}', params: [], reply: 'Done.', selfContained: true, reason: 'routine'}};
    }`,
};
registerHooks({
  resolve(specifier, context, next) {
    const key = specifier.startsWith(".") ? specifier.replace(/^.*\//, "") : specifier;
    if (Object.hasOwn(stubs, key)) return { url: `ability-test:${key}`, shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.startsWith("ability-test:")) return next(url, context);
    return { format: "module", shortCircuit: true, source: `const s = globalThis.abilityTest;\n${stubs[url.slice(13)]}` };
  },
});

const { learnFromTurn, rememberPhrase, turnOf } = await import("../agent/lib/abilities/learn.js");
const { drain } = await import("../agent/lib/abilities/learn-queue.js");
const { default: tools } = await import("../agent/tools/ability.js");
const said = "turn on lights and close blinds";
function turn(...names: string[]) {
  return turnOf(
    said,
    "Done.",
    names.map((name, i) => ({
      role: "assistant",
      content: [
        { type: "tool-call", toolCallId: String(i), toolName: "eve__tool", input: { name, input: {} } },
        { type: "tool-result", toolCallId: String(i), output: { type: "json", value: { ok: true, slug: "lights", args: {} } } },
      ],
    })),
  );
}
const compound = turn("home__lights", "home__blinds");
const previous = { ...turn("do_lights"), said: "turn on lights" };

test("confirmations neither teach shortcuts nor replay old ones", async () => {
  const { findPhrase, phraseOf } = await import("../agent/lib/abilities/abilities.js");
  for (const said of ["Yes.", "Yes, please.", "Okay", "No", "Go ahead", "100%", "Turn it back off."]) {
    assert.equal(await rememberPhrase({ ...previous, said }), null, said);
    assert.equal(await findPhrase(phraseOf(said)!), null, said);
  }
});

test("an ability plus another action never teaches a partial phrase", async () => {
  const mixed = turn("do_lights", "close_blinds");
  assert.equal(await rememberPhrase(mixed), null);
  assert.equal(await learnFromTurn(mixed), null);
  assert.deepEqual(state.phrases, []);
  assert.equal(await rememberPhrase(previous), previous.said);
  assert.deepEqual(state.posts, [], "learning a shortcut is silent");
  state.fail = "phrase";
  assert.equal(await rememberPhrase(previous), null);
  state.fail = "";
});

test("only an exact ordered selection can grow a shortcut", async () => {
  for (const calls of [[0], [1, 0], [0, 0]]) {
    state.calls = calls;
    assert.equal(await learnFromTurn(compound), null);
  }
  assert.equal(await learnFromTurn(turn("home__lights", "close_blinds")), null);
  assert.equal(state.file, null);
});

test("compound replay sends both calls only while the same definition is live", async () => {
  state.file = null;
  state.calls = [0, 1];
  assert.equal((await learnFromTurn(compound))?.mapping?.phrase, said);
  const ctx = { session: { auth: { current: { attributes: {} } } }, memo: (_, fn) => fn() };
  const listed = await tools(ctx);
  const replay = () => listed.do_night.execute({}, ctx);
  assert.equal((await replay()).ok, true);
  assert.deepEqual(state.sent, ["lights", "blinds"]);
  const original = state.file!;
  state.file = original.replaceAll('"blinds"', '"curtains"');
  assert.equal((await replay()).ok, false);
  state.file = null;
  assert.equal((await replay()).ok, false);
  state.offline = true;
  assert.equal((await replay()).ok, false);
  state.offline = false;
  assert.deepEqual(state.sent, ["lights", "blinds"]);
});

for (const fail of ["learn", "review", "phrase"]) {
  test(`a temporary ${fail} failure retries only the unfinished half`, async () => {
    state.job = { id: fail, now: compound, previous, claimed: false };
    state.file = null;
    state.models = [];
    state.phrases = [];
    state.strikes = [];
    state.posts = [];
    state.fail = fail;
    assert.deepEqual(await drain(), []);
    assert.ok(!state.job.done);
    state.fail = "";
    state.job.claimed = false; // lease expired
    assert.deepEqual(await drain(), [fail]);
    assert.deepEqual(state.models.sort(), fail === "phrase" ? ["learn", "review"] : ["learn", "review", fail].sort());
    assert.deepEqual(state.phrases, [said]);
    assert.deepEqual(state.strikes, [fail]);
    assert.deepEqual(state.posts, [], "background learning and retries are silent");
    assert.deepEqual(await drain(), []);
  });
}

test("ability controls stay in the owner's DM and a stale button cannot disable a replacement", async () => {
  const { handleAbilityInteraction } = await import("../agent/lib/abilities/ability-card.js");
  const { control } = await import("../agent/lib/abilities/abilities.js");
  const updates: string[] = [];
  const click = (user: string, channelId: string, revision: string) =>
    handleAbilityInteraction(
      {
        actionId: "ability_disable",
        user: { id: user },
        messageTs: "1.1",
        value: JSON.stringify({ slug: "night", revision }),
      },
      {
        channelId,
        async request(_op, body) {
          updates.push((body as { text: string }).text);
        },
      },
    );
  state.file = "name: Night\nretired: \n";
  await click("UGUEST", "DDM", "abc");
  await click("UOWNER", "CCHANNEL", "abc");
  assert.equal(updates.length, 0);
  await click("UOWNER", "DDM", "old");
  assert.match(updates[0], /Nothing changed/);
  assert.match(await control("night", "old", "undo", crypto.randomUUID()), /Nothing changed/);
  assert.match(await control("night", "abc", "rename", crypto.randomUUID(), "again"), /self-contained/);
  await click("UOWNER", "DDM", "abc");
  assert.match(updates[1], /Disabled the ability/);
  assert.match(state.file!, /Disabled by owner/);
});

test("only the corrected mapping gets an undo button; proof and saved inputs stay out of the card", async () => {
  const { abilityCard } = await import("../agent/lib/abilities/ability-card.js");
  const { parse } = await import("../agent/lib/abilities/abilities.js");
  const token = crypto.randomUUID();
  const view = {
    ability: {
      ...parse("night", "name: Night"),
      check: "private-proof",
      run: [{ server: "home", tool: "lights", input: { code: "private-input" } }],
    },
    revision: "abc",
    shortcuts: [{ token, slug: "night", args: {}, phrase: "lights off", reply: "Done.", uses: 1, disabled_why: "Wrong lamp" }],
    history: [
      {
        id: "1",
        at: new Date(),
        kind: "correction",
        ok: false,
        note: "Wrong lamp",
        detail: { token, phrase: "lights off", revision: "abc" },
        undone_at: null,
      },
    ],
  };
  const card = () => JSON.stringify(abilityCard(view, "Corrected"));
  assert.match(card(), /ability_undo/);
  assert.doesNotMatch(card(), /private-proof|private-input/);
  view.shortcuts[0].token = crypto.randomUUID();
  assert.doesNotMatch(card(), /ability_undo/);
});
