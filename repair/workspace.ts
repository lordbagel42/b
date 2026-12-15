// Each factory job gets its own persistent Daytona workspace, like an Amp orb: a checkout of b with
// dependencies installed and fx, the coding agent that does the work. It survives between ticks and
// fx sessions, stops when idle, wakes on the next tick, and is deleted once the job ships. It gets the
// Token Pass key and nothing else: no GitHub, database or deployment credentials. Review,
// verification and publishing happen outside it (factory.ts, sandbox.ts, release.ts).
import { createHash } from "node:crypto";

const FX_VERSION = "v0.0.20";
const FX_SHA256: Record<string, string> = {
  x86_64: "20bd61ac3d0558344d540f114d05088fc9f9f4cfeacfed394e785c9ac5af684a",
  aarch64: "cbe0e41a57e031d841f333a83ca18acc3dd0a33943ecbe91a428420a6adb72c8",
};
// Relative to the workspace user's home, so it works whether the image runs as root or not.
export const REPO = "~/b";
const state = (home: string) => `${home}/factory`;
const repo = (home: string) => `${home}/b`;
const PATH = "$HOME/.local/bin:$HOME/.local/pnpm/node_modules/.bin:$PATH";
const MODEL = process.env.B_REPAIR_CODE_MODEL ?? "moonshotai/kimi-k3.1-pro";

/** The slice of a Daytona sandbox a workspace uses, so a test can hand it a fake. */
export interface Workspace {
  readonly state?: string;
  getUserHomeDir(): Promise<string | undefined>;
  start(timeout?: number): Promise<void>;
  delete(timeout?: number, wait?: boolean): Promise<void>;
  readonly process: {
    executeCommand(
      command: string,
      cwd?: string,
      env?: Record<string, string>,
      timeout?: number,
    ): Promise<{ exitCode?: number; result?: string }>;
    createSession(sessionId: string): Promise<void>;
    executeSessionCommand(sessionId: string, req: { command: string; runAsync?: boolean }, timeout?: number): Promise<{ cmdId: string }>;
  };
  readonly fs: {
    uploadFile(file: Buffer, remotePath: string, timeout?: number): Promise<void>;
    downloadFile(remotePath: string, timeout?: number): Promise<Buffer>;
  };
}
export interface WorkspaceClient {
  create(params: Record<string, unknown>, options?: { timeout?: number }): Promise<Workspace>;
  get(name: string): Promise<Workspace>;
}

async function daytona(): Promise<WorkspaceClient> {
  const { Daytona } = await import("@daytona/sdk");
  return new Daytona().v0 as unknown as WorkspaceClient;
}

const q = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
const nameOf = (id: string) => `b-factory-${id.replace(/[^\w-]/g, "-")}`;

/** The job's workspace, woken if it stopped. Undefined while Daytona is still moving it between states. */
async function open(id: string, client: () => Promise<WorkspaceClient>): Promise<Workspace | undefined> {
  const ws = await (await client()).get(nameOf(id));
  if (ws.state === "started") return ws;
  if (ws.state === "stopped" || ws.state === "archived") {
    await ws.start(600);
    return ws;
  }
  if (ws.state === "destroyed" || ws.state === "error" || ws.state === "build_failed") throw Error(`workspace ${ws.state}`);
  return undefined;
}

async function sh(ws: Workspace, command: string, timeout = 600) {
  const result = await ws.process.executeCommand(`bash -lc ${q(`export PATH="${PATH}"; ${command}`)}`, undefined, undefined, timeout);
  return { ok: result.exitCode === 0, output: result.result ?? "" };
}

/** Creates the job's workspace, or finds the one an interrupted tick already made. */
export async function create(id: string, client = daytona): Promise<void> {
  try {
    await (
      await client()
    ).create(
      {
        name: nameOf(id),
        image: "node:26-bookworm",
        resources: { cpu: 4, memory: 8, disk: 10 },
        labels: { app: "b", eve: "factory", report: id },
        // Idle workspaces stop, then archive so they stop holding disk quota; a tick wakes them.
        autoStopInterval: 30,
        autoArchiveInterval: 60,
        autoDeleteInterval: 7 * 24 * 60,
      },
      { timeout: 600 },
    );
  } catch (error) {
    if (!(await open(id, client).catch(() => undefined))) throw error;
  }
}

// Idempotent, so every run can repeat it: installs fx and pnpm, and clones b at the job's branch.
const setup = (id: string, base: string, REPO: string) =>
  [
    "set -euo pipefail",
    `mkdir -p "$HOME/.local/bin"`,
    `grep -q factory-path "$HOME/.profile" 2>/dev/null || echo 'export PATH="${PATH}" # factory-path' >> "$HOME/.profile"`,
    'arch=$(uname -m); [ "$arch" = arm64 ] && arch=aarch64',
    `case $arch in x86_64) sum=${FX_SHA256.x86_64};; aarch64) sum=${FX_SHA256.aarch64};; *) exit 1;; esac`,
    `[ -x "$HOME/.local/bin/fx" ] || { curl -fsSL -o /tmp/fx.tgz https://github.com/vercel-labs/fx/releases/download/${FX_VERSION}/fx-linux-$arch.tar.gz && echo "$sum  /tmp/fx.tgz" | sha256sum -c - && tar -xzf /tmp/fx.tgz -C "$HOME/.local/bin" fx; }`,
    `[ -x "$HOME/.local/pnpm/node_modules/.bin/pnpm" ] || npm install --prefix "$HOME/.local/pnpm" --no-audit --no-fund pnpm@12.0.0`,
    `if [ ! -d ${REPO}/.git ]; then git clone -q https://github.com/lordbagel42/b.git ${REPO}; cd ${REPO}; git checkout -qf -B factory/${id} ${base}; fi`,
    `cd ${REPO}`,
    "git config user.name 'b factory'",
    "git config user.email b-the-agent@users.noreply.github.com",
    "pnpm install --frozen-lockfile",
  ].join("\n");

// Stops everything from the previous run: its session, which holds fx, timeout and the shell, and any
// process fx started (it marks every command with AI_AGENT=fx), including daemons that left the session.
// The boot id check keeps a pid from before a restart from matching an unrelated process.
// /proc files report a size of 0, so compare their text: `cmp -s` would always call them different.
const sameBoot = (STATE: string) => `[ "$(cat ${STATE}/boot 2>/dev/null)" = "$(cat /proc/sys/kernel/random/boot_id)" ]`;
const stopRun = (STATE: string) =>
  `if ${sameBoot(STATE)} && pid=$(cat ${STATE}/pid 2>/dev/null) && [ -n "$pid" ]; then pkill -KILL -s "$pid"; fi; ` +
  `for p in $(grep -lz '^AI_AGENT=fx$' /proc/[0-9]*/environ 2>/dev/null | cut -d/ -f3); do kill -KILL "$p" 2>/dev/null; done`;

// Each fx run is capped so a hung one can't hold the job or burn tokens indefinitely.
const RUN_SECONDS = 3 * 60 * 60;

/** Starts one background run: setup, then fx in a new session or continuing `resume`. */
export async function launch(
  id: string,
  base: string,
  prompt: string,
  resume: string | undefined,
  run: number,
  client = daytona,
): Promise<void> {
  if (!/^[0-9a-f]{40}$/.test(base)) throw Error("invalid revision");
  const ws = await open(id, client);
  if (!ws) throw Error("workspace is busy");
  const key = process.env.B_REPAIR_TOKEN_PASS_KEY;
  if (!key || key === process.env.AI_GATEWAY_API_KEY) throw Error("Token Pass not configured");
  const home = await homeOf(ws);
  const STATE = state(home);
  // Stop anything an earlier run left behind (servers, watchers, an interrupted fx) before the next one
  // starts, so only one fx works in the checkout and no stale process keeps the previous key.
  const reset = await sh(
    ws,
    `mkdir -p ${STATE}; ${stopRun(STATE)}; rm -f ${STATE}/exit ${STATE}/result.json ${STATE}/fx.json ${STATE}/pid; true`,
  );
  if (!reset.ok) throw Error("workspace unavailable");
  await ws.fs.uploadFile(Buffer.from(prompt), `${STATE}/prompt.md`);
  await ws.fs.uploadFile(Buffer.from(setup(id, base, repo(home))), `${STATE}/setup.sh`);
  // The key goes in a file the run reads and removes, never in a command Daytona records.
  await ws.fs.uploadFile(Buffer.from(key), `${STATE}/key`);
  const fx = [
    `timeout --kill-after=60 ${RUN_SECONDS} "$HOME/.local/bin/fx" ask --json --full-access --model ${q(MODEL)} --provider-order token-pass --provider-strict`,
    resume ? `--resume ${q(resume)}` : "",
    `< ${STATE}/prompt.md > ${STATE}/fx.json 2>> ${STATE}/fx.log`,
  ].join(" ");
  // setsid makes the run its own process group, so the next launch can stop all of it. The boot id
  // tells a later poll whether that pid still means this run after the workspace restarted.
  const command = [
    `echo $$ > ${STATE}/pid; cat /proc/sys/kernel/random/boot_id > ${STATE}/boot`,
    `key="$(cat ${STATE}/key)"; rm -f ${STATE}/key`,
    `export PATH="${PATH}" FX_PROVIDER=gateway FX_AUTO_UPGRADE=0 NO_COLOR=1`,
    `{ bash ${STATE}/setup.sh > ${STATE}/fx.log 2>&1 && cd ${repo(home)} && AI_GATEWAY_API_KEY="$key" ${fx}; }`,
    `echo $? > ${STATE}/exit`,
  ].join("; ");
  const session = `fx-${run}-${Date.now()}`;
  await ws.process.createSession(session);
  await ws.process.executeSessionCommand(session, { command: `setsid bash -c ${q(command)}`, runAsync: true });
}

async function homeOf(ws: Workspace) {
  const home = await ws.getUserHomeDir();
  if (!home || !home.startsWith("/")) throw Error("workspace home unknown");
  return home;
}

export type Run =
  | { state: "running" }
  | { state: "interrupted" }
  | {
      state: "finished";
      exit: number;
      session?: string;
      error?: string;
      status?: { status?: string; summary?: string; question?: string };
    };

export async function poll(id: string, client = daytona): Promise<Run> {
  const ws = await open(id, client);
  if (!ws) return { state: "running" };
  const STATE = state(await homeOf(ws));
  const { output } = await sh(
    ws,
    `cat ${STATE}/exit 2>/dev/null || { ${sameBoot(STATE)} && kill -0 "$(cat ${STATE}/pid 2>/dev/null)" 2>/dev/null && echo running || echo gone; }`,
  );
  const exit = output.trim();
  if (exit === "running") return { state: "running" };
  if (!/^\d+$/.test(exit)) return { state: "interrupted" };
  const json = async (path: string) => {
    try {
      return JSON.parse((await ws.fs.downloadFile(path)).toString("utf8"));
    } catch {
      return undefined;
    }
  };
  const result = (await json(`${STATE}/fx.json`)) ?? {};
  const log = Number(exit) === 0 ? "" : (await sh(ws, `tail -c 1500 ${STATE}/fx.log`)).output;
  return {
    state: "finished",
    exit: Number(exit),
    session: typeof result.session_id === "string" ? result.session_id : undefined,
    // fx reports a failed request in `output`; a crash before it answers leaves only the log.
    error: Number(exit) === 0 ? undefined : (typeof result.output === "string" && result.output.trim()) || log || undefined,
    status: await json(`${STATE}/result.json`),
  };
}

export type Change = { files: Record<string, string | null>; digest: string } | { unsupported: string };

// fx controls the workspace's git config, attributes and shell startup files, so read the change with
// plain bash, external diff and filter drivers off, and only regular text files.
const git = "git -c core.hooksPath=/dev/null -c diff.external= -c core.attributesFile=/dev/null -c core.abbrev=no";

/** Everything fx changed since `base`, committed or not: full contents, or null for a deleted file. */
export async function changes(id: string, base: string, client = daytona): Promise<Change> {
  const ws = await open(id, client);
  if (!ws) throw Error("workspace is busy");
  const REPO = repo(await homeOf(ws));
  const run = async (command: string) => {
    const result = await ws.process.executeCommand(`bash -c ${q(`cd ${REPO} && ${command}`)}`, undefined, undefined, 600);
    if (result.exitCode !== 0) throw Error("cannot read workspace changes");
    return result.result ?? "";
  };
  await run(`${git} add -A`);
  const listed = (await run(`${git} diff --cached --no-renames --no-ext-diff --no-textconv --raw --abbrev=40 -z ${base}`)).split("\0");
  const files: Record<string, string | null> = {};
  for (let i = 0; i + 1 < listed.length; i += 2) {
    // :old_mode new_mode old_sha new_sha status, then the path.
    const [, mode, , sha, status] = listed[i]!.split(" ");
    const path = listed[i + 1]!;
    if (status === "D") files[path] = null;
    else if ((mode !== "100644" && mode !== "100755") || !/^[0-9a-f]{40}$/.test(sha ?? "")) return { unsupported: path };
    else {
      // The staged blob itself, not the worktree path, which a symlink or git config could redirect.
      const blob = await run(`${git} cat-file blob ${sha} | base64 -w0`);
      try {
        files[path] = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(blob.trim(), "base64"));
      } catch {
        return { unsupported: path };
      }
    }
  }
  const digest = createHash("sha256").update(JSON.stringify(files)).digest("hex");
  return { files, digest };
}

export async function remove(id: string, client = daytona): Promise<void> {
  const ws = await (await client()).get(nameOf(id)).catch(() => undefined);
  await ws?.delete(120, false);
}
