// An eve sandbox provider that runs a session's commands and files on a Daytona sandbox.
//
// b's only sandbox provider (agent/sandbox.ts). It reads DAYTONA_API_KEY, which `eve build` needs as
// much as the deployment does, since the build is what prepares the template.
//
// One Daytona sandbox per eve session, named from the session id. A template snapshot, built once per
// template key during `eve build`, carries the seeded workspace, the skills, and whatever the authored
// prepare installs (agent-browser and its Chromium), so a session starts warm instead of installing a
// browser on its first call. Idling a session stops its compute and keeps its disk; coming back
// resumes the same files.
import { createHash, randomBytes } from "node:crypto";
import { posix } from "node:path";
import {
  defineSandboxProvider,
  SANDBOX_AGENT_ENV,
  SandboxSessionGoneError,
  type SandboxConnection,
  type SandboxPrepareContext,
  type SandboxSessionContext,
} from "eve/sandbox/provider";

// Bump when the snapshot's contents change shape, so new sessions don't start from an old one.
const TEMPLATE_VERSION = 1;
// The same root eve's built-in providers use, which b's own prompts and file paths already assume.
const WORKSPACE = "/workspace";
const DEFAULT_IMAGE = "node:22-bookworm";
// Daytona's own ceiling is 4 CPU / 8 GiB per sandbox; b needs room for a browser and a `code` run.
const DEFAULT_CPU = 2;
const DEFAULT_MEMORY = 4;
const DEFAULT_DISK = 10;
// Backstop for a sandbox eve never sees go idle (a keyed tool session, or a crash): Daytona stops its
// compute by itself and `resume` wakes it again.
const AUTO_STOP_MINUTES = 60;
// Archive a sandbox twelve hours after it stops, which frees its disk without losing its files. Left at
// Daytona's 7-day default, a session whose `onSessionEnd` never ran (a crash, a deploy mid-turn, a
// retry) holds 10 GiB for a week: 22 of those filled 220 GiB of the org's 300 GiB cap on
// 2026-12-14 and every new sandbox failed for two hours. A day was still too long: about one new
// sandbox an hour put 24 stopped ones (240 GiB) past the cap again on 2026-12-15. Twelve hours
// halves that and still covers a session idle overnight, so the morning's first turn wakes a
// stopped sandbox rather than a cold archive.
const AUTO_ARCHIVE_MINUTES = 12 * 60;

/** The slice of the Daytona SDK this provider uses, so a test can hand it a fake. */
export interface DaytonaClient {
  create(
    params: Record<string, unknown>,
    options?: { readonly timeout?: number; readonly onSnapshotCreateLogs?: (chunk: string) => void },
  ): Promise<DaytonaSandboxHandle>;
  get(nameOrId: string): Promise<DaytonaSandboxHandle>;
  readonly snapshot: {
    get(nameOrId: string): Promise<unknown>;
    delete(snapshot: unknown): Promise<void>;
  };
}

export interface DaytonaSandboxHandle {
  readonly id: string;
  readonly name?: string;
  /** "started", "stopped", "archived", "destroyed", and the states in between. */
  readonly state?: string;
  readonly process: {
    createSession(sessionId: string): Promise<void>;
    executeSessionCommand(
      sessionId: string,
      req: { command: string; runAsync?: boolean; suppressInputEcho?: boolean },
      timeout?: number,
    ): Promise<{ cmdId: string; exitCode?: number }>;
    getSessionCommand(sessionId: string, commandId: string): Promise<{ exitCode?: number }>;
    getSessionCommandLogs(sessionId: string, commandId: string): Promise<{ stdout?: string; stderr?: string }>;
    getSessionCommandLogs(
      sessionId: string,
      commandId: string,
      onStdout: (chunk: string) => void,
      onStderr: (chunk: string) => void,
    ): Promise<void>;
    executeCommand(
      command: string,
      cwd?: string,
      env?: Record<string, string>,
      timeout?: number,
    ): Promise<{ exitCode?: number; result?: string }>;
    sendSessionCommandInput(sessionId: string, commandId: string, data: string): Promise<void>;
    deleteSession(sessionId: string): Promise<void>;
  };
  readonly fs: {
    uploadFile(src: string | Buffer, dst: string, timeout?: number): Promise<void>;
    downloadFile(path: string, timeout?: number): Promise<Buffer>;
    deleteFile(path: string, recursive?: boolean): Promise<void>;
  };
  start(timeout?: number): Promise<void>;
  stop(timeout?: number, force?: boolean): Promise<void>;
  delete(timeout?: number, wait?: boolean): Promise<void>;
  refreshData?(): Promise<void>;
  createSnapshot(name: string, timeout?: number): Promise<unknown>;
}

/** The bit of a sandbox session a prepare hook needs: one shell command, its output, its exit code. */
export interface ShellRunner {
  run(options: { readonly signal?: AbortSignal; readonly command: string }): PromiseLike<{
    readonly exitCode?: number;
    readonly stdout?: string;
    readonly stderr?: string;
  }>;
}

export interface DaytonaSandboxOptions {
  /** Base image the template snapshot is built from. Defaults to B_DAYTONA_IMAGE, then node:22-bookworm. */
  readonly image?: string;
  /** Start the template from an existing snapshot instead of an image, skipping the image build. */
  readonly snapshot?: string;
  readonly cpu?: number;
  readonly memory?: number;
  readonly disk?: number;
  readonly region?: string;
  /** Where commands start and relative paths resolve. Defaults to /workspace. */
  readonly workspaceRoot?: string;
  /** Tests, and anything with its own client, pass one; production loads @daytona/sdk on first use. */
  readonly client?: () => Promise<DaytonaClient>;
  /**
   * Runs inside the template, after the workspace and skills are in place, such as installing
   * agent-browser and its Chromium.
   */
  readonly prepare?: (session: ShellRunner) => Promise<void> | void;
  /** Goes into the template name, so a changed prepare (a new agent-browser) rebuilds the snapshot. */
  readonly prepareKey?: string;
}

/** The template artifact: the snapshot every session sandbox is created from. */
type Artifact = { readonly snapshotId: string } | null;
/** What eve keeps with the session: the sandbox's name, which is all resume() needs. */
type State = { readonly name: string };

let loaded: Promise<DaytonaClient> | undefined;

// Loaded on first use, so the Vercel path never pulls the SDK in and this module is importable even
// where the dependency isn't installed.
async function defaultClient(): Promise<DaytonaClient> {
  loaded ??= (async () => {
    const mod = (await import("@daytona/sdk")) as { Daytona: new () => { v0?: DaytonaClient } };
    const client = new mod.Daytona();
    // 2.x moved the platform API under `v0`; 0.x exposed it on the client itself.
    return client.v0 ?? (client as unknown as DaytonaClient);
  })();
  return loaded;
}

/** The life cycle on its own: `DaytonaSandbox` wraps it, and a test drives it directly. */
export function daytonaEnvironment(options: DaytonaSandboxOptions = {}) {
  const client = options.client ?? defaultClient;
  const root = options.workspaceRoot ?? WORKSPACE;
  const image = options.image ?? process.env.B_DAYTONA_IMAGE ?? DEFAULT_IMAGE;
  const resources = { cpu: options.cpu ?? DEFAULT_CPU, memory: options.memory ?? DEFAULT_MEMORY, disk: options.disk ?? DEFAULT_DISK };

  // Session ids are long and Daytona names are restricted, so hash into a bounded, stable name.
  const nameFor = (sessionId: string) => `eve-${createHash("sha256").update(sessionId).digest("hex").slice(0, 32)}`;

  return {
    async prepare(ctx: SandboxPrepareContext): Promise<Artifact> {
      // The key covers the workspace files, the skill files, the edited sandbox source, and these
      // options, so any of them changing rebuilds the template instead of serving a stale one.
      const template = `eve-tpl-${ctx
        .templateKey({
          provider: "daytona",
          version: TEMPLATE_VERSION,
          base: options.snapshot ?? image,
          size: resources,
          root,
          prepare: options.prepareKey ?? "",
        })
        .slice(0, 32)}`;
      // CI builds (GitHub Actions) only check that b bundles, with placeholder credentials and no
      // Daytona key, so they skip the template. A Vercel build never does: without the key it fails
      // here instead of shipping a deployment whose sessions can't start.
      if (!options.client && !process.env.DAYTONA_API_KEY && !process.env.VERCEL) {
        ctx.log("skipping the Daytona template: no DAYTONA_API_KEY outside Vercel");
        return null;
      }
      const daytona = await client();
      const existing = await snapshotNamed(daytona, template);
      if (existing) {
        ctx.log(`reusing prepared Daytona template ${template}`);
        return { snapshotId: template };
      }
      ctx.log(`building Daytona template ${template} from ${options.snapshot ?? image}`);
      const build = await daytona.create(
        {
          name: `${template}-${randomBytes(3).toString("hex")}`,
          ...(options.snapshot ? { snapshot: options.snapshot } : { image, resources }),
          ...(options.region ? { region: options.region } : {}),
          envVars: { ...SANDBOX_AGENT_ENV },
          labels: { app: "b", eve: "template" },
          autoStopInterval: 15,
          autoDeleteInterval: 0,
          ephemeral: true,
        },
        { timeout: 900 },
      );
      try {
        await ensureSudo(build);
        await ensureWorkspace(build, root);
        // Seeding the workspace and skills, then the authored prepare, over one connection is what
        // makes the snapshot something a session can start from.
        await ctx.populate(connect(build, root));
        if (options.prepare) await options.prepare(shellOf(build, root));
        await build.createSnapshot(template, 1800);
        return { snapshotId: template };
      } finally {
        await build.delete(120, true).catch(() => undefined);
      }
    },

    async start(ctx: SandboxSessionContext, _open: undefined, artifact: Artifact) {
      const daytona = await client();
      const name = nameFor(ctx.session.id);
      // create-if-absent: two processes can race for one session, and the sandbox that exists wins.
      const existing = await find(daytona, name);
      if (existing) {
        await wake(existing);
        return { connection: connect(existing, root), state: { name } };
      }
      const snapshotId = artifact?.snapshotId;
      if (!snapshotId) {
        throw new Error("This deployment has no prepared Daytona template; run `eve build` with the Daytona provider selected.");
      }
      let sandbox: DaytonaSandboxHandle;
      try {
        sandbox = await daytona.create(
          {
            name,
            snapshot: snapshotId,
            envVars: { ...SANDBOX_AGENT_ENV },
            labels: { app: "b", eve: ctx.kind },
            autoStopInterval: AUTO_STOP_MINUTES,
            autoArchiveInterval: AUTO_ARCHIVE_MINUTES,
            // A stopped sandbox keeps its files: onSessionIdle stops the compute, and a negative
            // delete interval is what stops Daytona from throwing that disk away. The archive
            // interval above is what frees the disk of one nobody will come back to.
            autoDeleteInterval: -1,
          },
          { timeout: 300 },
        );
      } catch (error) {
        // A name conflict means another process created it first, which needs the same outcome.
        const raced = await find(daytona, name).catch(() => null);
        if (!raced) throw new Error(`Couldn't create Daytona sandbox ${name}: ${message(error)}`, { cause: error });
        sandbox = raced;
      }
      await ensureWorkspace(sandbox, root);
      return { connection: connect(sandbox, root), state: { name } };
    },

    async resume(_ctx: SandboxSessionContext, _artifact: Artifact, state: State): Promise<SandboxConnection> {
      const sandbox = await find(await client(), state.name);
      if (!sandbox) throw new SandboxSessionGoneError(`Daytona sandbox ${state.name} is gone.`);
      await wake(sandbox);
      await ensureWorkspace(sandbox, root);
      return connect(sandbox, root);
    },

    // Stop the compute, keep the disk. Never start or create anything here.
    async onSessionIdle(ctx: SandboxSessionContext, state: State | null): Promise<void> {
      const sandbox = await find(await client(), state?.name ?? nameFor(ctx.session.id));
      if (!sandbox || !running(await stateOf(sandbox))) return;
      await sandbox.stop(120).catch(() => undefined);
    },

    // Idempotent by contract: eve retries this, and the sandbox may never have existed.
    async onSessionEnd(ctx: SandboxSessionContext, state: State | null): Promise<void> {
      const sandbox = await find(await client(), state?.name ?? nameFor(ctx.session.id));
      if (!sandbox) return;
      await sandbox.delete(120, true).catch(() => undefined);
    },
  };
}

export const DaytonaSandbox = defineSandboxProvider<DaytonaSandboxOptions, undefined, Artifact, State>({
  name: "daytona",
  stateProtocolVersion: 1,
  environment: (options: DaytonaSandboxOptions = {}) => daytonaEnvironment(options),
});

/** What one session's commands and files go through. */
function connect(sandbox: DaytonaSandboxHandle, root: string): SandboxConnection {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  // A sandbox Daytona stopped on its own (its auto-stop backstop) is woken and the call retried once.
  const execute = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      if (!stopped(error)) throw error;
      await sandbox.start(180);
      return run();
    }
  };

  return {
    workspaceRoot: root,
    async spawn({ command, env, workingDirectory, signal, stdin }) {
      // Session commands take no environment of their own, so per-call values (a GitHub token, a model
      // key) go into a mode-600 file written over the filesystem API, are sourced, and are deleted by
      // the same shell before the command runs. They never appear in a command string or its logs.
      const prelude: string[] = [];
      const envFile = Object.keys(env).length > 0 ? `/tmp/eve-env-${randomBytes(6).toString("hex")}` : null;
      if (envFile) {
        await sandbox.fs.uploadFile(Buffer.from(exportsOf(env)), envFile);
        prelude.push(`chmod 600 ${q(envFile)}`, "set -a", `. ${q(envFile)}`, "set +a", `rm -f ${q(envFile)}`);
      }
      // Not `exec`: replacing the session's own shell ends the session before Daytona records an exit
      // code, so the log stream never closes and the call hangs.
      const script = [...prelude, `cd ${q(workingDirectory)} && bash -lc ${q(command)}`].join("\n");

      let aborted = false;
      signal?.addEventListener("abort", () => void (aborted = true), { once: true });
      const sessionId = `eve-${randomBytes(6).toString("hex")}`;
      const started = await execute(async () => {
        await sandbox.process.createSession(sessionId);
        // No timeout of its own: the command is bounded by the sandbox's life, not by this call.
        return sandbox.process.executeSessionCommand(sessionId, { command: script, runAsync: true, suppressInputEcho: true }, 0);
      });

      let out!: ReadableStreamDefaultController<Uint8Array>;
      let err!: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({ start: (c) => void (out = c) });
      const stderr = new ReadableStream<Uint8Array>({ start: (c) => void (err = c) });
      let printedOut = "";
      let printedErr = "";
      const emit = (text: string, stream: "stdout" | "stderr") => {
        if (!text) return;
        if (stream === "stdout") {
          printedOut += text;
          out.enqueue(encoder.encode(text));
        } else {
          printedErr += text;
          err.enqueue(encoder.encode(text));
        }
      };

      const exit = (async () => {
        let code = 1;
        // The stream carries output while the command runs, but Daytona holds it open about 1.4 s
        // past the end, so the exit code comes from polling and the stream is dropped once it lands.
        let streaming = true;
        void sandbox.process
          .getSessionCommandLogs(
            sessionId,
            started.cmdId,
            (chunk) => streaming && emit(chunk, "stdout"),
            (chunk) => streaming && emit(chunk, "stderr"),
          )
          .catch(() => undefined);
        try {
          // Daytona reports a running command's exit code as missing or null.
          let done = await sandbox.process.getSessionCommand(sessionId, started.cmdId);
          for (let delay = 100; done.exitCode == null; delay = Math.min(delay * 1.5, 1000)) {
            await new Promise((resolve) => setTimeout(resolve, delay));
            done = await sandbox.process.getSessionCommand(sessionId, started.cmdId);
          }
          // The full logs, then, carry whatever the stream hadn't delivered yet; what it did deliver is
          // a prefix of them, so nothing goes out twice or goes missing.
          const logs = await sandbox.process.getSessionCommandLogs(sessionId, started.cmdId);
          streaming = false;
          if (logs.stdout && logs.stdout.length > printedOut.length) emit(logs.stdout.slice(printedOut.length), "stdout");
          if (logs.stderr && logs.stderr.length > printedErr.length) emit(logs.stderr.slice(printedErr.length), "stderr");
          code = done.exitCode ?? 1;
        } catch (error) {
          if (!aborted) emit(`\n[daytona] ${message(error)}\n`, "stderr");
          code = aborted ? 137 : 1;
        } finally {
          streaming = false;
          out.close();
          err.close();
          // Deleting a session takes Daytona over a second, so the exit code doesn't wait for it.
          void sandbox.process.deleteSession(sessionId).catch(() => undefined);
        }
        return { exitCode: code };
      })();

      return {
        stdout,
        stderr,
        ...(stdin
          ? {
              stdin: new WritableStream<Uint8Array>({
                async write(chunk) {
                  await sandbox.process.sendSessionCommandInput(sessionId, started.cmdId, decoder.decode(chunk));
                },
              }),
            }
          : {}),
        wait: () => exit,
        // A session owns its command's process tree, so deleting it is what kills the command.
        kill: async () => {
          aborted = true;
          await sandbox.process.deleteSession(sessionId).catch(() => undefined);
        },
      };
    },
    async readFile({ path }) {
      try {
        return new Uint8Array(await sandbox.fs.downloadFile(path));
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
    async writeFiles({ files }) {
      if (files.length === 0) return;
      // uploadFile doesn't create directories, so every parent goes in first, in one call.
      const dirs = [...new Set(files.map((file) => posix.dirname(file.path)))];
      await sandbox.process.executeCommand(`mkdir -p ${dirs.map(q).join(" ")}`, undefined, undefined, 120);
      await Promise.all(files.map((file) => sandbox.fs.uploadFile(Buffer.from(file.content), file.path, 120)));
    },
    async removePath({ path, force, recursive }) {
      try {
        await sandbox.fs.deleteFile(path, recursive === true);
      } catch (error) {
        if (force && missing(error)) return;
        throw error;
      }
    },
    async stop() {
      // eve can call stop twice, and a stopped sandbox is already what this asks for.
      if (!running(await stateOf(sandbox))) return;
      await sandbox.stop(120).catch((error) => {
        if (!missing(error) && !stopped(error)) throw error;
      });
    },
  };
}

/** The sandbox with this name, or null: Daytona answers a lookup for a missing name with an error. */
async function find(daytona: DaytonaClient, name: string): Promise<DaytonaSandboxHandle | null> {
  try {
    const sandbox = await daytona.get(name);
    if (!sandbox || sandbox.state === "destroyed") return null;
    return sandbox;
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

async function snapshotNamed(daytona: DaytonaClient, name: string): Promise<unknown> {
  try {
    return await daytona.snapshot.get(name);
  } catch {
    return null;
  }
}

/** The sandbox's current state, refreshed when the client can. */
async function stateOf(sandbox: DaytonaSandboxHandle): Promise<string | undefined> {
  await sandbox.refreshData?.().catch(() => undefined);
  return sandbox.state;
}

const running = (state: string | undefined) => state === "started" || state === "starting";

/** Starts a stopped sandbox's compute; a running one is already awake. */
async function wake(sandbox: DaytonaSandboxHandle): Promise<void> {
  const state = await stateOf(sandbox);
  if (running(state)) return;
  if (state === "destroyed") throw new SandboxSessionGoneError(`Daytona sandbox ${sandbox.name ?? sandbox.id} is destroyed.`);
  await sandbox.start(180);
}

/**
 * A blocking shell for the prepare hook: `executeCommand` waits for the command and hands back the
 * combined output, which is all an install needs. Everything on the connection path streams instead.
 */
function shellOf(sandbox: DaytonaSandboxHandle, root: string): ShellRunner {
  return {
    async run({ command }) {
      const result = await sandbox.process.executeCommand(`cd ${q(root)}\nexec bash -lc ${q(command)} 2>&1`, undefined, undefined, 3600);
      return { exitCode: result.exitCode ?? 0, stdout: result.result ?? "", stderr: "" };
    },
  };
}

// Daytona runs plain images such as node:22-bookworm as root without sudo, and agent-browser's install
// (like b's own commands) starts with `sudo apt-get`, so the template gets the real thing.
async function ensureSudo(sandbox: DaytonaSandboxHandle): Promise<void> {
  const command = `command -v sudo >/dev/null || { [ "$(id -u)" = 0 ] && apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends sudo; } 2>&1`;
  const result = await sandbox.process.executeCommand(command, undefined, undefined, 600);
  if (result.exitCode !== 0)
    throw new Error(`Couldn't install sudo in Daytona sandbox ${sandbox.name ?? sandbox.id}: ${(result.result ?? "").slice(-500)}`);
}

// eve only runs a command once its workspace root exists and is writable, so every create path fixes
// both before handing the connection over.
async function ensureWorkspace(sandbox: DaytonaSandboxHandle, root: string): Promise<void> {
  const command = [
    `mkdir -p ${q(root)} 2>/dev/null`,
    `if [ ! -w ${q(root)} ]; then sudo -n chown "$(id -u):$(id -g)" ${q(root)} 2>/dev/null || true; fi`,
    `test -w ${q(root)}`,
  ].join("; ");
  const result = await sandbox.process.executeCommand(command, undefined, undefined, 120);
  if (result.exitCode !== 0) throw new Error(`Couldn't make ${root} writable in Daytona sandbox ${sandbox.name ?? sandbox.id}.`);
}

/** `export K='V'` lines for the per-call environment a session command can't take directly. */
function exportsOf(env: Readonly<Record<string, string>>): string {
  return Object.entries(env)
    .map(([key, value]) => `export ${key}=${q(value)}`)
    .join("\n");
}

const q = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

function message(error: unknown): string {
  return String((error as Error)?.message ?? error).slice(0, 500);
}

/** Daytona reports a missing sandbox, snapshot, or path as a 404 or a not-found message. */
function missing(error: unknown): boolean {
  const shaped = error as { status?: number; statusCode?: number; response?: { status?: number; statusCode?: number } };
  const code = shaped?.status ?? shaped?.statusCode ?? shaped?.response?.status ?? shaped?.response?.statusCode;
  if (code === 404) return true;
  return /not found|does not exist|no such (file|directory|sandbox)|no sandbox|404/i.test(message(error));
}

/** A command that lost its sandbox to the auto-stop backstop, which a wake and one retry fixes. */
function stopped(error: unknown): boolean {
  return /sandbox is (stopped|archived|paused)|sandbox (not started|is not running)|not started|session ended|sandbox is gone/i.test(
    message(error),
  );
}
