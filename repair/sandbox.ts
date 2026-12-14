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

export async function verify(
  archive: Buffer,
  edits: Record<string, string>,
  testPath: string,
  test: string,
  client: () => Promise<RepairDaytona> = daytona,
): Promise<boolean> {
  const files = Object.entries(edits).map(([path, content]) => ({ path, content }));
  if (
    !/^test\/[\w.-]+\.test\.ts$/.test(testPath) ||
    !files.length ||
    files.some(
      ({ path }) => path.startsWith("test/") || path.split("/").some((part) => !/^[\w-][\w.-]*$/.test(part) || part === "node_modules"),
    )
  )
    throw Error("invalid repair paths");

  let stage = "setup";
  try {
    const sandbox = await (
      await client()
    ).create(
      {
        image: "node:26-bookworm",
        resources: { cpu: 2, memory: 4, disk: 10 },
        ephemeral: true,
        autoStopInterval: 15,
        domainAllowList: "registry.npmjs.org",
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
        const paths = batch.map((file) => (file.path.startsWith("/") ? file.path : `${ROOT}/${file.path}`));
        await check(`mkdir -p ${[...new Set(paths.map((path) => path.slice(0, path.lastIndexOf("/"))))].map(q).join(" ")}`);
        await Promise.all(batch.map((file, i) => sandbox.fs.uploadFile(Buffer.from(file.content), paths[i]!)));
      };
      // Commands run in ROOT, and Daytona can't start one in a directory that doesn't exist yet.
      if ((await sandbox.process.executeCommand(`mkdir -p ${ROOT}`)).exitCode !== 0) throw Error();
      await write([{ path: "/tmp/main.tar.gz", content: archive }]);
      await check("tar -xzf /tmp/main.tar.gz --strip-components=1");
      stage = "install";
      const pnpm = "/tmp/tools/node_modules/.bin/pnpm";
      await check("npm install --prefix /tmp/tools --no-audit --no-fund pnpm@12.0.0");
      await check(`${pnpm} install --frozen-lockfile`);
      stage = "isolation";
      await sandbox.updateNetworkSettings({ networkBlockAll: true });
      // Proof, not trust: the registry install just reached must now be unreachable.
      const probe = await run(
        `timeout 20 node -e "fetch('https://registry.npmjs.org/').then(() => process.exit(0), () => process.exit(1))"`,
        60,
      );
      if (probe.exitCode === 0) throw Error();

      stage = "policy";
      await write([{ path: "/tmp/factory-edits.json", content: JSON.stringify(edits) }]);
      const policy = await run("node repair/policy.mjs");
      if (policy.exitCode !== 0) throw Error();
      const automatic = (policy.result ?? "").trim() === "automatic";

      stage = "base regression";
      await check(`test ! -e ${q(testPath)}`);
      const frozen = { path: testPath, content: test };
      const regression = () =>
        run(
          `node --import tsx --test ${q(`--test-reporter=data:text/javascript,${encodeURIComponent(reporter).replaceAll("'", "%27")}`)} ${q(testPath)}`,
          60,
        );
      await write([frozen]);
      const base = await regression();
      const results = base.result ?? "";
      if (base.exitCode !== 1 || results !== "ap") throw Error();

      stage = "candidate regression";
      await write([...files, frozen]);
      const candidate = await regression();
      if (candidate.exitCode !== 0 || candidate.result !== "p".repeat(results.length)) throw Error();
      stage = "typecheck";
      await check(`${pnpm} typecheck`);
      stage = "tests";
      await check(`${pnpm} test`);
      stage = "build";
      await check(`${pnpm} build`);
      stage = "cleanup";
      return automatic;
    } finally {
      await sandbox.delete(120, false).catch(() => undefined);
    }
  } catch {
    throw Error(`repair sandbox failed: ${stage}`);
  }
}
