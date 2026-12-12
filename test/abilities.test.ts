import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type { Turn } from "../agent/lib/learn.js";

// Exercise the real learner and dynamic do_ tools without a provider, GitHub, Postgres or devices.
const state = {
  file: null as string | null,
  offline: false,
  sent: [] as string[],
  phrases: [] as string[],
  strikes: [] as string[],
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
const stubs: Record<string, string> = {
  "eve/tools": `export const defineDynamic = fn => fn, defineTool = tool => tool;`,
  "owner.js": `export const isOwner = () => true;`,
  "db.js": `export const db = async () => s;`,
  "memory-repo.js": `
    export const listFiles = async () => s.file ? [{path: 'abilities/night.md', content: s.file}] : [];
    export const readListed = async files => files;
    export const readFile = async () => {
      if (s.offline) throw new Error('offline');
      return s.file && {content: s.file};
    };
    export const writeFile = async (_, text) => { s.file = text; return {commit: 'abc'}; };`,
  "mcp-servers.js": `
    export const mcpServers = {home: {}};
    export const withMcpClient = async (_, ctx, fn) => fn({callTool({name}) {
      s.sent.push(name); return {content: 'done'};
    }});`,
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
    const key = specifier.replace(/^.*\/lib\/|^\.\//, "");
    if (Object.hasOwn(stubs, key)) return { url: `ability-test:${key}`, shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.startsWith("ability-test:")) return next(url, context);
    return { format: "module", shortCircuit: true, source: `const s = globalThis.abilityTest;\n${stubs[url.slice(13)]}` };
  },
});

const { learnFromTurn, rememberPhrase, turnOf } = await import("../agent/lib/learn.js");
const { drain } = await import("../agent/lib/learn-queue.js");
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

test("an ability plus another action never teaches a partial phrase", async () => {
  const mixed = turn("do_lights", "close_blinds");
  assert.equal(await rememberPhrase(mixed), null);
  assert.equal(await learnFromTurn(mixed), null);
  assert.deepEqual(state.phrases, []);
  assert.equal(await rememberPhrase(previous), previous.said);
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
    state.fail = fail;
    assert.deepEqual(await drain(), []);
    assert.ok(!state.job.done);
    state.fail = "";
    state.job.claimed = false; // lease expired
    assert.deepEqual(await drain(), [fail]);
    assert.deepEqual(state.models.sort(), fail === "phrase" ? ["learn", "review"] : ["learn", "review", fail].sort());
    assert.deepEqual(state.phrases, [said]);
    assert.deepEqual(state.strikes, [fail]);
    assert.deepEqual(await drain(), []);
  });
}
