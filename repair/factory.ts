import { fixtures, type Fixture } from "../agent/lib/repair-case.js";
import { apply, canShip, editable, freeze, paths, rollout, sha, type Release } from "./pilot.js";
import * as host from "./host.js";
import { ask, type Usage } from "./model.js";

export type Phase =
  "queued" | "running" | "needs-info" | "rejected" | "watch" | "shipped" | "not-live" | "halt" | "recovering" | "recovered";
export type Evidence = {
  usage: Usage[];
  rejected: number;
  started: number;
  frozen?: ReturnType<typeof freeze>;
  release?: Release;
  patch?: unknown;
  check?: Parameters<typeof canShip>[1];
  pushed?: number;
  regression?: number;
  rollback?: Release;
  recovered?: number;
  healthySince?: number;
};
export type Context = {
  save: (phase: Phase) => Promise<void>;
  enabled: () => boolean;
  image: string;
  observe: () => Promise<{ live: string; smoke: boolean | null }>;
  host: typeof host;
  ask: typeof ask;
};

export async function work(name: Fixture, e: Evidence, ctx: Context) {
  const { host: h, save, image } = ctx;
  const budget = () => ctx.enabled() && Date.now() - e.started < 45 * 60_000;
  async function model(task: Usage["task"], data: unknown) {
    if (!budget() || e.usage.length >= 5) throw Error("paused or exhausted");
    const entry = { task };
    e.usage.push(entry);
    await save("running"); // reserve first, so a crash never restores spent budget
    const result = await ctx.ask(task, data, entry);
    await save("running");
    return result;
  }
  if (!Object.hasOwn(fixtures, name) || !budget()) return save("needs-info");
  if (!e.frozen && (await model("triage", fixtures[name])).case !== name) return save("needs-info");
  while (e.usage.filter((u) => u.task === "code").length < 2 && budget()) {
    const base = h.main();
    let line: string;
    const source = h.source(base, name);
    try {
      e.frozen = freeze(name, base, h.isolated(base, name, "probe", image));
      if (!e.frozen) return save("needs-info");
      line = editable(name, source);
    } catch {
      return save("needs-info");
    }
    await save("running");
    const data = { ...e.frozen, path: paths[name], line };
    const patch = await model("code", data);
    const text = apply(name, source, patch);
    if (!text) {
      e.rejected++;
      continue;
    }
    e.patch = patch;
    const candidate = h.candidate(base, name, text);
    const release = (e.release = { name, base, candidate, harness: e.frozen.harness });
    const check: Parameters<typeof canShip>[1] = {
      ...h.inspect(release),
      main: base,
      tested: candidate,
      failure: e.frozen.failure,
      test: false,
      typecheck: false,
      build: false,
      reviewed: false,
      enabled: false,
      probe: "",
    };
    e.check = check;
    if (h.source(candidate, name) !== text || check.parent !== base || check.changed.join() !== paths[name]) return save("rejected");
    try {
      check.probe = h.isolated(candidate, name, "probe", image);
      if (check.probe !== "green") {
        e.rejected++;
        continue;
      }
      for (const step of ["test", "typecheck", "build"] as const) {
        if (!budget()) return save("rejected");
        h.isolated(candidate, name, step, image);
        check[step] = true;
      }
    } catch {
      e.rejected++;
      continue;
    }
    check.reviewed = (await model("review", { ...data, patch })).safe === true;
    if (!check.reviewed) {
      e.rejected++;
      continue;
    }
    check.main = h.main();
    if (base !== check.main) {
      e.rejected++;
      continue;
    }
    const before = await ctx.observe();
    check.enabled = budget() && before.live === base && before.smoke === true;
    if (!canShip(release, check)) return save("rejected");
    e.pushed = Date.now();
    await save("watch"); // durable intent before the irreversible boundary, never retry blind
    if (budget()) h.publish(release);
    return;
  }
  return save("rejected");
}

// Separate invocation, no model or b runtime. A positive attribution requires a healthy
// predecessor, the exact candidate still on main and live, and two failed smoke probes.
export async function monitor(e: Evidence, ctx: Context) {
  const { host: h, save } = ctx;
  const r = e.rollback ?? e.release;
  if (!r || !e.pushed || !e.check || !e.release || !canShip(e.release, e.check)) return save("halt");
  const live = await ctx.observe();
  const result = rollout(r, h.main(), live.live, live.smoke, Date.now() - (e.regression ?? e.pushed) > 30 * 60_000);
  if (result === "wait") return;
  if (result === "healthy") {
    if (e.rollback) {
      e.recovered = Date.now();
      return save("recovered");
    }
    e.healthySince ??= Date.now();
    return save(Date.now() - e.healthySince >= 120_000 ? "shipped" : "watch");
  }
  if (result !== "revert" || e.rollback) return save(result === "not-live" ? "not-live" : "halt");
  const again = await ctx.observe();
  const { parent, changed } = h.inspect(r);
  if (
    again.live !== r.candidate ||
    again.smoke !== false ||
    h.main() !== r.candidate ||
    parent !== r.base ||
    changed.length !== 1 ||
    changed[0] !== paths[r.name] ||
    !ctx.enabled()
  )
    return save("halt");
  const original = h.source(r.base, r.name);
  if (apply(r.name, original, e.patch) !== h.source(r.candidate, r.name)) return save("halt");
  const candidate = h.candidate(r.candidate, r.name, original);
  if (!sha(candidate) || h.source(candidate, r.name) !== original) return save("halt");
  e.regression = Date.now();
  e.rollback = { ...r, base: r.candidate, candidate };
  await save("recovering");
  if (ctx.enabled()) h.publish(e.rollback);
}
