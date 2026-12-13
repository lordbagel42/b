import { sandboxCredentials } from "../agent/lib/sandbox-archive.js";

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

export async function verify(archive: Buffer, edits: Record<string, string>, testPath: string, test: string): Promise<boolean> {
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
    const { Sandbox } = await import("@vercel/sandbox");
    const { token, teamId, projectId } = await sandboxCredentials();
    const sandbox = await Sandbox.create({
      token,
      teamId,
      projectId,
      image: "vercel/sandbox/node:26",
      persistent: false,
      timeout: 10 * 60_000,
      networkPolicy: { allow: ["registry.npmjs.org"] },
      env: { PHOTON_PROJECT_ID: "ci-placeholder", PHOTON_API_KEY: "ci-placeholder", POSTGRES_URL: "postgres://ci:ci@127.0.0.1:5432/ci" },
    });
    try {
      const check = async (cmd: string, ...args: string[]) => {
        if ((await sandbox.runCommand(cmd, args)).exitCode !== 0) throw Error();
      };
      await sandbox.writeFiles([{ path: "/tmp/main.tar.gz", content: archive }]);
      await check("tar", "-xzf", "/tmp/main.tar.gz", "--strip-components=1");
      stage = "install";
      const pnpm = "/tmp/tools/node_modules/.bin/pnpm";
      await check("npm", "install", "--prefix", "/tmp/tools", "--no-audit", "--no-fund", "pnpm@12.0.0");
      await check(pnpm, "install", "--frozen-lockfile");
      stage = "isolation";
      if ((await sandbox.updateNetworkPolicy("deny-all")) !== "deny-all") throw Error();

      stage = "policy";
      await sandbox.writeFiles([{ path: "/tmp/factory-edits.json", content: JSON.stringify(edits) }]);
      const policy = await sandbox.runCommand("node", ["repair/policy.mjs"]);
      if (policy.exitCode !== 0) throw Error();
      const automatic = (await policy.stdout()).trim() === "automatic";

      stage = "base regression";
      await check("test", "!", "-e", testPath);
      const frozen = { path: testPath, content: test };
      const regression = () =>
        sandbox.runCommand(
          "node",
          ["--import", "tsx", "--test", `--test-reporter=data:text/javascript,${encodeURIComponent(reporter)}`, testPath],
          { timeoutMs: 60_000 },
        );
      await sandbox.writeFiles([frozen]);
      const base = await regression();
      const results = await base.stdout();
      if (base.exitCode !== 1 || results !== "ap") throw Error();

      stage = "candidate regression";
      await sandbox.writeFiles([...files, frozen]);
      const candidate = await regression();
      if (candidate.exitCode !== 0 || (await candidate.stdout()) !== "p".repeat(results.length)) throw Error();
      stage = "typecheck";
      await check(pnpm, "typecheck");
      stage = "tests";
      await check(pnpm, "test");
      stage = "cleanup";
      return automatic;
    } finally {
      await sandbox.stop();
    }
  } catch {
    throw Error(`repair sandbox failed: ${stage}`);
  }
}
