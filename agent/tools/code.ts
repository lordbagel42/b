import { isScheduleAuth } from "eve/schedules";
import { createWebhook, sleep } from "eve/workflow";
import { defineDynamic, defineWorkflowTool, type WorkflowStepToolContext } from "eve/tools";
import { z } from "zod";

// fx (github.com/vercel-labs/fx) codes better than b does in its own turns, so workers hand it the
// coding. Each run is `fx ask` started detached in the worker's sandbox, as a task, so b steering
// the worker never interrupts it. The task waits on a webhook fx's wrapper calls when it exits,
// checking every few minutes in case the call never comes; each check is also a sandbox
// operation, which keeps the sandbox from timing out. A cancelled task kills its fx run (see
// channels/workers.ts).

const FX_VERSION = "v0.0.20";
const MODEL = process.env.B_CODE_MODEL ?? "moonshotai/kimi-k3.1-pro";
const CHECK_EVERY = "5m";
const MAX_SECONDS = 4 * 60 * 60;
const MAX_CHECKS = 50;
const MAX_SUMMARY = 20_000;

const input = z.object({
  task: z.string().min(1).describe("The full coding job: goal, context, constraints, and how to check it works."),
  repo: z
    .string()
    .describe('GitHub repo as "owner/name", cloned (or updated) for the job. Pass "" to work in a scratch folder.'),
  resume: z.string().describe("A session id from an earlier code result, to continue that conversation. Pass \"\" for a new one."),
});
type Input = z.infer<typeof input>;

// Also the Satellite helper's `code` tool (subagents/satellite/tools/code.ts), where the sandbox is
// the Satellite, so fx runs on that machine.
export const code = defineWorkflowTool({
  description: `Hand a coding job to fx, a dedicated coding agent that writes, edits, runs, and tests code much better than you do yourself. It works on the machine you're working on, in a fresh clone of a GitHub repo, as your GitHub account b-the-agent, for as long as the job takes. Give it the whole job, like a brief for a strong engineer who has never seen this conversation. It commits its work on a new branch and pushes it; open the pull request yourself afterwards if one is wanted.

It runs in the background: wait for its result with eve__task_wait. The result has fx's own account of what it did, the branch, and its commits. Its account is a claim: look at the diff and the checks before you report it as done. To ask for changes, call again with the same repo and the result's sessionId as resume.`,
  inputSchema: input,
  label: { start: ({ repo, task }) => `Coding${repo ? ` in ${repo}` : ""}: ${task.trim().split(/(?<=[.!?])\s|\n/)[0]!.slice(0, 100)}` },
  async task(job, ctx) {
    "use workflow";
    const done = createWebhook();
    const run = await start(ctx, job, done.url);
    if ("error" in run) return run;
    for (let i = 0; i < MAX_CHECKS; i++) {
      // The callback normally ends the wait; the timer covers one that never arrives.
      await Promise.race([done, sleep(CHECK_EVERY)]);
      const result = await check(ctx, run);
      if (result) return result;
    }
    return { error: "fx ran out of time without reporting back. Its work so far is in the folder.", ...run };
  },
});

type Run = { dir: string; workdir: string };

async function githubToken() {
  const { getToken } = await import("@vercel/connect");
  const t = await getToken("github/cyclamen-island", { subject: { type: "app" } });
  return typeof t === "string" ? t : (t as { token: string }).token;
}

// What fx's processes see. The GitHub token reaches git through a credential helper that reads it
// from the environment, so it's never written to the sandbox's disk. fx runs repo code with full
// access, so it gets an AI Gateway key, never the deployment's OIDC token, which can do far more.
async function fxEnv(): Promise<Record<string, string> | null> {
  const key = process.env.AI_GATEWAY_API_KEY;
  if (!key) return null;
  return { AI_GATEWAY_API_KEY: key, GH_TOKEN: await githubToken(), FX_PROVIDER: "gateway", FX_AUTO_UPGRADE: "0", NO_COLOR: "1" };
}


// The folder for one call: fx's prompt, output, exit status, and process group. channels/workers.ts
// finds it the same way to stop a cancelled run.
const runDir = (root: string, callId: string) => `${root}/.runs/${callId.replace(/[^\w-]/g, "")}`;

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

async function start(ctx: WorkflowStepToolContext, job: Input, callback: string): Promise<Run | { error: string }> {
  "use step";
  const repo = job.repo.trim();
  if (repo && !/^[\w.-]+\/[\w.-]+$/.test(repo)) return { error: `repo must look like owner/name, not ${repo}.` };
  const fxVars = await fxEnv();
  if (!fxVars) return { error: "Coding is off: AI_GATEWAY_API_KEY isn't set for b." };
  const sandbox = await ctx.getSandbox();
  const root = sandbox.resolvePath("code");
  // fx's git identity and credential helper go in a config of its own, so on a Satellite they
  // don't change root's git for everything else on the machine.
  const env = { ...fxVars, GIT_CONFIG_GLOBAL: `${root}/.gitconfig` };
  const workdir = `${root}/${repo ? repo.replace("/", "__") : "scratch"}`;
  const dir = runDir(root, ctx.callId);
  const fresh = !job.resume.trim();
  const setup = [
    "set -eo pipefail",
    `[ -x ~/.local/bin/fx ] || curl -fsSL https://fx.sh/setup.sh | bash -s -- ${FX_VERSION} >/dev/null`,
    `mkdir -p ${quote(root)}; touch "$GIT_CONFIG_GLOBAL"`,
    `git config --global credential.https://github.com.helper '!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f'`,
    'git config --global user.name b-the-agent',
    'git config --global user.email b-the-agent@users.noreply.github.com',
    `mkdir -p ${quote(dir)} ${quote(workdir)}`,
    repo
      ? `cd ${quote(workdir)}; if [ ! -d .git ]; then git clone -q https://github.com/${repo}.git .; else git fetch -q origin;${
          // A new job starts from the latest default branch, not the last job's branch.
          fresh ? " git checkout -qf --detach origin/HEAD; git clean -fdq;" : ""
        } fi`
      : `cd ${quote(workdir)}; [ -d .git ] || git init -q`,
  ].join("\n");
  const prepared = await sandbox.run({ command: setup, env });
  if (prepared.exitCode !== 0) return { error: `Couldn't prepare the workspace: ${(prepared.stderr || prepared.stdout).slice(-1500)}` };

  const brief = [
    "You're working for b, an AI assistant, as its GitHub account b-the-agent. Nobody can answer questions while you work, so make reasonable choices and say what you assumed.",
    repo
      ? `This folder is a clone of ${repo}. Do the work on a new branch (never the default branch), commit it, and push the branch to origin. Don't open a pull request.`
      : "This is a scratch folder with nothing in it yet.",
    "Check your work as you go: build it, run the tests, try it. End with what you changed, the branch, how you checked it, and anything unfinished or unverified. Never claim something works unless you saw it work.",
    "",
    job.task,
  ].join("\n");
  await sandbox.writeTextFile({ path: `${dir}/prompt.md`, content: brief });
  // The prompt goes in on stdin, so its size isn't limited to one command-line argument.
  const fx = [
    `timeout --foreground ${MAX_SECONDS} ~/.local/bin/fx ask --json --full-access`,
    `--model ${quote(MODEL)}`,
    fresh ? "" : `--resume ${quote(job.resume.trim())}`,
    `< ${quote(`${dir}/prompt.md`)}`,
  ].join(" ");
  const d = quote(dir);
  // setsid puts fx in its own process group, which outlives this command and can be killed as one.
  // `launched` makes a retried step start fx once, and `stop` is a cancel that came in first.
  const launched = await sandbox.run({
    command: [
      `mkdir ${d}/launched 2>/dev/null || { echo started; exit 0; }`,
      `[ -f ${d}/stop ] && { echo stopped; exit 0; }`,
      `cd ${quote(workdir)}`,
      `setsid nohup bash -c ${quote(`echo $$ > ${d}/pid; ${fx} > ${d}/result.json 2> ${d}/stderr.log; echo $? > ${d}/exit; curl -fsS -X POST ${quote(callback)} >/dev/null 2>&1 || true`)} >/dev/null 2>&1 &`,
      "echo started",
    ].join("\n"),
    env,
  });
  if (launched.exitCode !== 0) return { error: `Couldn't start fx: ${(launched.stderr || launched.stdout).slice(-1500)}` };
  return { dir, workdir };
}

async function check(ctx: WorkflowStepToolContext, run: Run) {
  "use step";
  const sandbox = await ctx.getSandbox();
  const exit = await sandbox.readTextFile({ path: `${run.dir}/exit` });
  if (exit === null) {
    // No exit status and no process: fx died without one, such as when the sandbox stopped.
    const alive = await sandbox.run({ command: `kill -0 -- -"$(cat ${quote(`${run.dir}/pid`)})" 2>/dev/null` });
    if (alive.exitCode === 0) return null;
    const stderr = ((await sandbox.readTextFile({ path: `${run.dir}/stderr.log` })) ?? "").slice(-2000);
    return { error: "fx stopped without finishing. Its work so far is in the folder.", folder: run.workdir, stderr };
  }
  const raw = (await sandbox.readTextFile({ path: `${run.dir}/result.json` })) ?? "";
  let result: Record<string, unknown> = {};
  try {
    result = JSON.parse(raw);
  } catch {}
  const git = await sandbox.run({
    // The branch, anything left uncommitted, and the commits it adds to the default branch.
    command: "git branch --show-current; git status --short | head -20; git log --oneline -n 15 origin/HEAD..HEAD 2>/dev/null || git log --oneline -n 5",
    workingDirectory: run.workdir,
  });
  const summary = String(result.final_output || result.output || "");
  const stderr = Number(exit.trim()) === 0 ? "" : ((await sandbox.readTextFile({ path: `${run.dir}/stderr.log` })) ?? "").slice(-2000);
  return {
    exitCode: Number(exit.trim()),
    sessionId: result.session_id ?? null,
    model: result.model ?? MODEL,
    folder: run.workdir,
    git: git.stdout.trim(),
    summary: summary.length > MAX_SUMMARY ? `${summary.slice(0, MAX_SUMMARY)}\n[cut at 20 KB]` : summary,
    ...(result.error ? { error: result.error } : {}),
    ...(stderr ? { stderr } : {}),
  };
}

// Workers and scheduled runs only: a coding job runs for minutes or hours, and b's own
// conversations stay free by handing coding to a worker, which waits for fx and checks its work.
// A scheduled turn (the optimizer) is background work too, and fixing what it measures is the
// whole point of it, so it gets the same door.
export default defineDynamic((ctx) =>
  ctx.session.auth.current?.attributes.via === "worker" || isScheduleAuth(ctx.session.auth.current) ? code : null,
);
