import { execFileSync } from "node:child_process";
import { sha, paths, probe, type Release } from "./pilot.js";
import type { Fixture } from "../agent/lib/repair-case.js";

const remote = "https://github.com/lordbagel42/b.git";
const env = { PATH: process.env.PATH, HOME: process.env.HOME, GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" };
const limits = { env, timeout: 60_000, maxBuffer: 64 << 20, stdio: "pipe" as const };
function git(args: string[], input?: string) {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { ...limits, input });
}
function revision(value: string) {
  if (!sha(value)) throw Error("invalid revision");
  return value;
}
export function main() {
  git(["fetch", "--no-tags", remote, "refs/heads/main"]);
  return revision(git(["rev-parse", "FETCH_HEAD"]).toString().trim());
}
export function source(base: string, name: Fixture) {
  return git(["cat-file", "blob", `${revision(base)}:${paths[name]}`]).toString();
}

// Build a single-parent commit from immutable objects. Never check out, stage, or execute
// candidate code on the host. Walk the one path bottom-up preserving every sibling.
export function candidate(base: string, name: Fixture, text: string) {
  revision(base);
  const parts = paths[name].split("/");
  let id = git(["hash-object", "-w", "--stdin"], text).toString().trim();
  let mode = "100644 blob";
  while (parts.length) {
    const leaf = parts.pop();
    const entries = git(["ls-tree", "-z", `${base}:${parts.join("/")}`])
      .toString()
      .split("\0");
    const index = entries.findIndex((line) => line.startsWith(`${mode} `) && line.endsWith(`\t${leaf}`));
    if (index < 0) throw Error("unexpected mode");
    entries[index] = `${mode} ${revision(id)}\t${leaf}`;
    id = git(["mktree", "-z"], entries.join("\0")).toString().trim();
    mode = "040000 tree";
  }
  return revision(
    git(["commit-tree", revision(id), "-p", base, "-m", `fix(reports): ${name}`])
      .toString()
      .trim(),
  );
}
export function inspect(r: Release) {
  return {
    parent: git(["show", "-s", "--format=%P", revision(r.candidate)])
      .toString()
      .trim(),
    changed: git(["diff", "--no-renames", "--name-only", revision(r.base), r.candidate])
      .toString()
      .trim()
      .split("\n"),
  };
}
export function publish(r: Release) {
  const { parent, changed } = inspect(r);
  if (parent !== r.base || changed.length !== 1 || changed[0] !== paths[r.name]) throw Error("unsafe ref update");
  if (main() !== r.base) throw Error("main moved");
  git(["push", remote, `${r.candidate}:refs/heads/main`]);
}

export function isolated(commit: string, name: Fixture, check: "probe" | "test" | "typecheck" | "build", image: string) {
  if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw Error("untrusted image");
  const archive = git(["archive", "--format=tar", revision(commit)]);
  const command = check === "probe" ? ["node", "--import", "tsx", "--input-type=module", "-e", probe(name)] : ["pnpm", "run", check];
  const seconds = check === "probe" ? 30 : 600;
  const output = execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "--pull=never",
      "-i",
      "--network=none",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--user=1000:1000",
      "--pids-limit=512",
      "--memory=5g",
      "--cpus=2",
      "--tmpfs=/tmp:rw,exec,size=2g",
      "-e",
      "HOME=/tmp",
      "-e",
      "PHOTON_PROJECT_ID=ci-placeholder",
      "-e",
      "PHOTON_API_KEY=ci-placeholder",
      "-e",
      "POSTGRES_URL=postgres://ci:ci@127.0.0.1:5432/ci",
      "--entrypoint=timeout",
      image,
      "-k",
      "5",
      `${seconds}`,
      "sh",
      "-ec",
      'mkdir /tmp/b; cd /tmp/b; tar xf -; sha256sum -c /opt/deps/SHA256SUMS >/dev/null; cp -a /opt/deps/node_modules .; exec "$@"',
      "runner",
      ...command,
    ],
    { ...limits, input: archive, timeout: (seconds + 20) * 1000 },
  );
  return output.toString().trim();
}
