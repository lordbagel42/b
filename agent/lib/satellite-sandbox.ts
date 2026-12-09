// An eve sandbox provider that runs a session's commands and file operations on a Satellite.
import { createHash } from "node:crypto";
import { defineSandboxProvider, SandboxSessionGoneError, type SandboxConnection } from "eve/sandbox/provider";
import { callSatellite, getSatellite, logCommandEnd, logCommandStart, type Satellite } from "./satellites.js";

const WORKSPACES = "/var/lib/b-satellite/workspaces";

export const SatelliteSandbox = defineSandboxProvider({
  name: "satellite",
  environment() {
    return {
      // Satellites are long-lived machines b owns, so there is no template to build.
      async prepare() {
        return {};
      },
      async start(ctx, open: { readonly satelliteId: string; readonly callId?: string }) {
        const sat = await paired(open.satelliteId);
        // Each helper session gets its own working directory, so parallel helpers don't collide.
        const workspace = `${WORKSPACES}/${createHash("sha256").update(ctx.session.id).digest("hex").slice(0, 24)}`;
        const res = await ok(await callSatellite(sat, "/v1/exec", { body: { command: `mkdir -p ${workspace}` } }));
        const exit = (await res.text()).trim().split("\n").map((l) => JSON.parse(l) as { x?: number }).find((e) => e.x !== undefined);
        if (exit?.x !== 0) throw new Error(`Couldn't create a workspace on Satellite ${sat.name}; is the Satellite running as root?`);
        return { connection: connect(sat, workspace, open.callId), state: { satelliteId: sat.id, workspace, callId: open.callId ?? null } };
      },
      async resume(_ctx, _artifact, saved) {
        const state = saved as { satelliteId: string; workspace: string; callId?: string | null };
        return connect(await paired(state.satelliteId), state.workspace, state.callId ?? undefined);
      },
      // Workspaces stay on the Satellite after a session ends; the machine is b's to manage.
      async onSessionEnd() {},
    };
  },
});

async function paired(id: string) {
  const sat = await getSatellite(id);
  if (!sat || sat.status !== "paired") throw new SandboxSessionGoneError(`Satellite ${id} is no longer paired.`);
  return sat;
}

async function ok(res: Response) {
  if (res.ok) return res;
  const body = await res.text();
  throw new Error(`Satellite request failed (${res.status}): ${body.slice(0, 500)}`);
}

// Every command is also logged, so the conversation can see what a helper is doing while it works.
function connect(sat: Satellite, workspace: string, callId?: string): SandboxConnection {
  return {
    workspaceRoot: workspace,
    async spawn({ command, env, workingDirectory, signal, stdin }) {
      if (stdin) throw new Error("Satellites don't support stdin yet.");
      const abort = new AbortController();
      signal?.addEventListener("abort", () => abort.abort());
      const logId = await logCommandStart(sat.id, callId, command);
      let tail = "";
      const res = await ok(
        await callSatellite(sat, "/v1/exec", {
          body: { command, cwd: workingDirectory, env },
          signal: abort.signal,
        }),
      );
      let out!: ReadableStreamDefaultController<Uint8Array>;
      let err!: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({ start: (c) => void (out = c) });
      const stderr = new ReadableStream<Uint8Array>({ start: (c) => void (err = c) });
      const exit = (async () => {
        const decoder = new TextDecoder();
        let buffered = "";
        let code = 1;
        try {
          for await (const chunk of res.body!) {
            buffered += decoder.decode(chunk, { stream: true });
            const lines = buffered.split("\n");
            buffered = lines.pop()!;
            for (const line of lines) {
              if (!line) continue;
              const event = JSON.parse(line) as { o?: string; e?: string; x?: number };
              if (event.o) {
                const bytes = Buffer.from(event.o, "base64");
                out.enqueue(bytes);
                tail = (tail + bytes.toString()).slice(-1000);
              }
              if (event.e) {
                const bytes = Buffer.from(event.e, "base64");
                err.enqueue(bytes);
                tail = (tail + bytes.toString()).slice(-1000);
              }
              if (event.x !== undefined) code = event.x;
            }
          }
        } catch (error) {
          if (!abort.signal.aborted) throw error;
          code = 137;
        } finally {
          out.close();
          err.close();
          await logCommandEnd(logId, code, tail);
        }
        return { exitCode: code };
      })();
      return {
        stdout,
        stderr,
        wait: () => exit,
        kill: async () => abort.abort(),
      };
    },
    async readFile({ path, signal }) {
      const res = await callSatellite(sat, "/v1/files/read", { body: { path }, signal });
      if (res.status === 404) return null;
      return new Uint8Array(await (await ok(res)).arrayBuffer());
    },
    async writeFiles({ files, signal }) {
      const body = { files: files.map((f) => ({ path: f.path, content: Buffer.from(f.content).toString("base64") })) };
      await (await ok(await callSatellite(sat, "/v1/files/write", { body, signal }))).text();
    },
    async removePath({ path, force, recursive, signal }) {
      await (await ok(await callSatellite(sat, "/v1/files/remove", { body: { path, force, recursive }, signal }))).text();
    },
    async stop() {},
  };
}
