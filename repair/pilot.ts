import { createHash } from "node:crypto";
import { fixtures, type Fixture } from "../agent/lib/repair-case.js";

export const paths = { "report-note": "agent/channels/reports.ts", "note-trim": "agent/lib/report-update.ts" };
export const sha = (s: string) => typeof s === "string" && /^[0-9a-f]{40}$/.test(s);
export const digest = (s: string) => createHash("sha256").update(s).digest("hex");

// Trusted harness, supplied by the host, never loaded from candidate files. No valid update
// or device call. Exceptions, import failures and timeouts are not a red reproduction.
export function probe(name: Fixture) {
  return name === "report-note"
    ? `
    process.env.B_REPORTS_TOKEN = 'synthetic';
    const { default: channel } = await import('./agent/channels/reports.ts');
    const route = channel.routes.find(r => r.path === '/eve/v1/reports/:id');
    async function run(body) {
      const request = new Request('https://fixture.invalid/eve/v1/reports/r_fixture', {
        method: 'POST', headers: {authorization: 'Bearer synthetic'}, body: JSON.stringify(body)
      });
      const res = await route.handler(request, { params: { id: 'r_fixture' } });
      if (res.status !== 400) throw Error('unexpected status');
      return (await res.json()).error;
    }
    const control = await run({status: 'invalid'});
    const actual = await run({status: 'fixed', note: 'x'.repeat(2001)});
    if (!/^status must be one of /.test(control)) throw Error('control');
    console.log(actual === control ? 'status-instead-of-note' :
      actual === 'note must be a string of at most 2000 characters' ? 'green' : 'unknown');
  `
    : `
    const { trimNote } = await import('./agent/lib/report-update.ts');
    const sample = 'x'.repeat(500);
    if (trimNote(sample) !== sample || trimNote('  hi ') !== 'hi') throw Error('control');
    const actual = trimNote(sample + 'x');
    console.log(actual === sample + '…' ? 'green' : actual === sample + 'x' ? 'untrimmed' : 'unknown');
  `;
}

export function freeze(name: Fixture, base: string, failure: string) {
  if (!sha(base) || !Object.hasOwn(fixtures, name) || failure !== (name === "report-note" ? "status-instead-of-note" : "untrimmed"))
    return null;
  return Object.freeze({ name, base, failure, ...fixtures[name], harness: digest(probe(name)) });
}

// Only the diagnostic expression, or the numeric presentation limit. No arbitrary TS,
// imports, test edits, changed validation/authorization logic, new files or mode changes.
export function editable(name: Fixture, source: string) {
  const re =
    name === "report-note"
      ? /^( +)if \(!parsed\.success\) return Response\.json\(\{ error: `status must be one of \$\{STATUSES\.join\(", "\)\}` \}, \{ status: 400 \}\);$/gm
      : /^export const NOTE_LIMIT = \d{1,4};$/gm;
  const matches = source.match(re);
  if (matches?.length !== 1) throw Error("outside pilot");
  return matches[0]!;
}

export function apply(name: Fixture, source: string, proposal: unknown) {
  if (!proposal || typeof proposal !== "object" || Object.keys(proposal).sort().join() !== "path,replacement") return null;
  const { path, replacement } = proposal as Record<string, unknown>;
  if (path !== paths[name] || typeof replacement !== "string" || replacement.length > 400) return null;
  const old = editable(name, source);
  if (name === "note-trim") {
    if (!/^export const NOTE_LIMIT = [1-9]\d{1,2};$/.test(replacement)) return null;
  } else {
    const error = 'parsed.error.issues[0]?.path[0] === "note" ? "note must be a string of at most 2000 characters" : ';
    const canonical = old.replace("error: ", `error: ${error}`);
    if (replacement.trim() !== canonical.trim()) return null;
  }
  return old === replacement ? null : source.replace(old, () => replacement);
}

export type Release = { base: string; candidate: string; name: Fixture; harness: string };
export function canShip(
  r: Release,
  check: {
    main: string;
    parent: string;
    tested: string;
    changed: string[];
    failure: string;
    test: boolean;
    typecheck: boolean;
    build: boolean;
    reviewed: boolean;
    probe: string;
    enabled: boolean;
  },
) {
  const frozen = freeze(r.name, r.base, check.failure);
  return (
    frozen !== null &&
    sha(r.candidate) &&
    r.candidate !== r.base &&
    r.base === check.main &&
    r.base === check.parent &&
    r.candidate === check.tested &&
    check.changed.length === 1 &&
    check.changed[0] === paths[r.name] &&
    check.test === true &&
    check.typecheck === true &&
    check.build === true &&
    check.reviewed === true &&
    check.probe === "green" &&
    r.harness === frozen.harness &&
    check.enabled === true
  );
}

export function rollout(r: Release, main: string, live: string, smoke: boolean | null, expired: boolean) {
  if (main !== r.candidate || !sha(main) || !sha(r.base) || main === r.base) return "halt";
  if (live === r.base) return expired ? "not-live" : "wait";
  if (live !== r.candidate || smoke === null) return "halt";
  return smoke === true ? "healthy" : "revert";
}
