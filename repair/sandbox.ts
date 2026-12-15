// Read structured node:test events, not text printed by the candidate. A loader
// error, timeout, skipped test or empty suite is not evidence of a regression.
const reporter = `export default async function* (events) {
  for await (const { type, data } of events) {
    if (type !== 'test:fail' && type !== 'test:pass') continue;
    if (data.details.type === 'suite') continue;
    const error = data.details.error;
    if (data.skip || data.todo) yield 'x';
    else if (type === 'test:pass') yield 'p';
    else if (error?.failureType === 'testCodeFailure' && error.cause?.code === 'ERR_ASSERTION') yield 'a';
    else yield 'x';
  }
}`;

const ROOT = "/work";

// Only failed checks are actionable by the coder. Keep diagnostics out of public status messages.
export class CheckFailure extends Error {
  constructor(
    readonly stage: string,
    readonly diagnostics = "",
  ) {
    super(`repair sandbox failed: ${stage}`);
  }
}

/** The slice of a Daytona sandbox the verifier uses, so a test can hand it a fake. */
export interface RepairSandbox {
  readonly process: {
    executeCommand(
      command: string,
      cwd?: string,
      env?: Record<string, string>,
      timeout?: number,
    ): Promise<{ exitCode?: number; result?: string }>;
  };
  readonly fs: { uploadFile(file: Buffer, remotePath: string, timeout?: number): Promise<void> };
  updateNetworkSettings(settings: { networkBlockAll: boolean }): Promise<void>;
  delete(timeout?: number, wait?: boolean): Promise<void>;
}
export interface RepairDaytona {
  create(params: Record<string, unknown>, options?: { timeout?: number }): Promise<RepairSandbox>;
}

async function daytona(): Promise<RepairDaytona> {
  const { Daytona } = await import("@daytona/sdk");
  return new Daytona().v0 as unknown as RepairDaytona;
}

const q = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const manifests = new Set(["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]);

export async function verify(
  archive: Buffer,
  changes: Record<string, string | null>,
  tests: string[],
  client: () => Promise<RepairDaytona> = daytona,
): Promise<boolean> {
  const paths = Object.keys(changes);
  if (
    !paths.length ||
    paths.some((path) => path.split("/").some((part) => !/^[\w.-]+$/.test(part) || /^\.\.?$|^\.git$|^node_modules$/.test(part))) ||
    tests.some((path) => !/^test\/[\w./-]+\.test\.ts$/.test(path) || typeof changes[path] !== "string")
  )
    throw Error("invalid repair paths");
  const upload = (only: (path: string) => boolean) =>
    paths.filter(only).flatMap((path) => (changes[path] === null ? [] : [{ path, content: changes[path]! }]));
  const removed = paths.filter((path) => changes[path] === null);

  let stage = "setup";
  try {
    const sandbox = await (
      await client()
    ).create(
      {
        image: "node:26-bookworm",
        resources: { cpu: 4, memory: 8, disk: 10 },
        ephemeral: true,
        autoStopInterval: 15,
        domainAllowList: "registry.npmjs.org,ai-gateway.vercel.sh",
        labels: { app: "b", eve: "repair" },
        envVars: {
          PHOTON_PROJECT_ID: "ci-placeholder",
          PHOTON_API_KEY: "ci-placeholder",
          POSTGRES_URL: "postgres://ci:ci@127.0.0.1:5432/ci",
        },
      },
      { timeout: 600 },
    );
    try {
      // stdout only: the candidate can print to stderr, but only the reporter and policy speak on stdout.
      const run = (command: string, timeout = 600) => sandbox.process.executeCommand(`${command} 2>/dev/null`, ROOT, undefined, timeout);
      const check = async (command: string) => {
        if ((await run(command)).exitCode !== 0) throw Error();
      };
      // uploadFile doesn't create directories, so every parent goes in first.
      const write = async (batch: { path: string; content: string | Buffer }[]) => {
        if (!batch.length) return;
        const targets = batch.map((file) => (file.path.startsWith("/") ? file.path : `${ROOT}/${file.path}`));
        await check(`mkdir -p ${[...new Set(targets.map((path) => path.slice(0, path.lastIndexOf("/"))))].map(q).join(" ")}`);
        await Promise.all(batch.map((file, i) => sandbox.fs.uploadFile(Buffer.from(file.content), targets[i]!)));
      };
      // Commands run in ROOT, and Daytona can't start one in a directory that doesn't exist yet.
      if ((await sandbox.process.executeCommand(`mkdir -p ${ROOT}`)).exitCode !== 0) throw Error();
      await write([{ path: "/tmp/main.tar.gz", content: archive }]);
      await check("tar -xzf /tmp/main.tar.gz --strip-components=1");
      stage = "install";
      const pnpm = "/tmp/tools/node_modules/.bin/pnpm";
      await check("npm install --prefix /tmp/tools --no-audit --no-fund pnpm@12.0.0");
      // Dependency changes install while the registry is reachable; the rest of the change arrives offline.
      await write(upload((path) => manifests.has(path)));
      const install = await sandbox.process.executeCommand(`${pnpm} install --frozen-lockfile`, ROOT, undefined, 600);
      if (install.exitCode !== 0) throw new CheckFailure(stage, install.result?.slice(-4000));
      // eve build looks up model context windows in the AI Gateway's public catalog. Cache it while the
      // network is up; eve falls back to the cache when the fetch fails offline.
      await check(
        `node -e ${q(
          `fetch("https://ai-gateway.vercel.sh/v1/models/catalog").then(r=>{if(!r.ok)throw new Error(r.status);return r.json()}).then(c=>{const fs=require("fs");fs.mkdirSync(".eve/cache",{recursive:true});fs.writeFileSync(".eve/cache/model-catalog.json",JSON.stringify({fetchedAt:new Date().toISOString(),kind:"eve-model-catalog-cache",models:c.models,providerAliases:c.providerAliases,version:2}))})`,
        )}`,
      );
      stage = "isolation";
      await sandbox.updateNetworkSettings({ networkBlockAll: true });
      // Proof, not trust: the registry install just reached must now be unreachable.
      const probe = await run(
        `timeout 20 node -e "fetch('https://registry.npmjs.org/').then(() => process.exit(0), () => process.exit(1))"`,
        60,
      );
      if (probe.exitCode !== 1) throw Error();

      stage = "policy";
      // Policy classifies the application change; the regression tests that prove it don't count against it.
      const edits = Object.fromEntries(upload((path) => !path.startsWith("test/")).map((file) => [file.path, file.content]));
      await write([{ path: "/tmp/factory-edits.json", content: JSON.stringify(edits) }]);
      const policy = await run("node repair/policy.mjs");
      if (policy.exitCode !== 0) throw Error();
      const automatic = !removed.length && Object.keys(edits).length > 0 && (policy.result ?? "").trim() === "automatic";

      // The regression tests must fail by assertion on main and fully pass on the candidate.
      const regression = () =>
        run(
          `node --import tsx --test ${q(`--test-reporter=data:text/javascript,${encodeURIComponent(reporter).replaceAll("'", "%27")}`)} ${tests.map(q).join(" ")}`,
          300,
        );
      if (tests.length) {
        stage = "base regression";
        // Main plus fx's new test files, including fixtures and helpers under test/, so a failure here is the bug, not a missing import.
        await write(upload((path) => path.startsWith("test/")));
        const base = await regression();
        const results = base.result ?? "";
        if (base.exitCode !== 1 || !results.includes("a") || /[^ap]/.test(results))
          throw new CheckFailure(
            stage,
            results && !/[^p]/.test(results)
              ? "The regression tests already pass on main, so they don't show the change."
              : "The regression tests must fail by assertion on main, without loader errors or skips.",
          );
      }
      stage = "candidate regression";
      await write(upload(() => true));
      if (removed.length) await check(`rm -f -- ${removed.map(q).join(" ")}`);
      if (tests.length) {
        const candidate = await regression();
        if (candidate.exitCode !== 0 || !candidate.result || /[^p]/.test(candidate.result))
          throw new CheckFailure(stage, "The regression tests don't all pass with the change.");
      }
      for (const script of ["typecheck", "test", "build"]) {
        stage = script === "test" ? "tests" : script;
        const result = await sandbox.process.executeCommand(`${pnpm} ${script}`, ROOT, undefined, 600);
        if (result.exitCode !== 0) throw new CheckFailure(stage, result.result?.slice(-4000));
      }
      stage = "cleanup";
      return automatic;
    } finally {
      await sandbox.delete(120, false).catch(() => undefined);
    }
  } catch (error) {
    if (error instanceof CheckFailure) throw error;
    throw Error(`repair sandbox failed: ${stage}`);
  }
}
