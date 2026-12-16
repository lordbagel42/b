# b's software factory

Ask b for a change with an example and an expected result. `report_issue` files a durable report. Direct owner requests and app-authenticated bug reports enter the production queue. Other callers get triage only. Reacting 🐛 to someone else's words asks for your own reproduction; the quoted text cannot authorize a patch. `my_reports` shows status and the latest note. One owner DM card updates in place.

## fx does the work in its own workspace

Each job gets a persistent Daytona workspace, like an Amp orb: a clone of b on branch `factory/<report ID>` with dependencies installed and [fx](https://github.com/vercel-labs/fx) pinned to a checksummed release. fx reads the code, reproduces the problem, writes the fix and a regression test, runs `pnpm verify`, and commits, with full access to its workspace. Every follow-up, whether a review finding, a failed check, a rebase or your reply, resumes the same fx session in the same workspace, so it keeps its context and files. The workspace stops when idle, archives after an hour, wakes on the next tick, and is deleted once the change ships.

`workspace.ts` owns the workspace. It gets only the Token Pass key, read from a file the run deletes, and fx routes every model call through Token Pass alone (`--provider-strict`); set `B_REPAIR_TOKEN_PASS_KEY` to a key the gateway restricts to Token Pass, because fx and the commands it runs can read it. It never sees GitHub, database or deployment credentials, so it can't push or ship. Each fx run is capped at three hours, and the next run first stops everything the last one started. `B_REPAIR_CODE_MODEL` overrides fx's model (default Kimi K3.1 Pro). After twelve attempts without a passing change, the job stops for your reply.

## The factory checks fx's work before it ships

The existing b project runs `agent/schedules/factory.ts` every minute. Each tick leases one stage in Postgres. While fx is running, the job yields for two minutes so other jobs go first.

When fx writes its result, the factory reads every changed file from git in the workspace, as regular UTF-8 blobs. fx can change anything, including the factory, CI and dependencies. Anything that looks like a pasted credential goes back to fx, because candidate commits are public. A fresh DeepSeek call that never saw fx's reasoning reviews a diff the factory builds itself from main and the exact contents that ship. Rejections go back to fx.

An ephemeral Daytona sandbox then verifies the exact reviewed change set from the pinned main archive. Dependency manifests apply before install, with npm registry access only. It blocks all networking, and proves the registry is unreachable, before receiving the rest of the change. fx's regression tests must fail by assertion on main and pass on the candidate, followed by typecheck, the full suite and a local Eve build. Failures, with their output, go back to fx. If main moved, fx rebases first.

## Release

Direct owner requests ship automatically when verification passes and the reviewer recommends release. Reactions and app reports ship on their own only when `policy.mjs` classifies them as bounded presentation changes with a proving regression. Everything else, and anything the reviewer holds, waits for you: review the commit link and DM b `release <report ID>`. The `release_patch` approval names the exact commit, and the queue rechecks main and production before publishing it.

When fx asks a question or a job needs attention, reply with `answer_report`; it continues the same fx session. Ask for changes to a patch awaiting approval the same way.

The GitHub connection needs repository contents write and commit status read. Only a non-force update from the tested parent is allowed. Production runs its own build and checks. A watch saved before the ref update checks the production revision and `/eve/v1/routines/health` for two minutes. Two consecutive deployment failures or unhealthy samples permit one inverse commit restoring the parent tree. An uncertain release, moved main during observation, or failed recovery halts subsequent jobs. Check `b_repair.phase`, `evidence` and `b_report.note`. After reconciling production and main, an operator can move the affected `halt` row to `needs-info`. A broken scheduler requires Vercel rollback or Amp intervention.

The factory is off unless `B_REPAIR_INTAKE=on`; reports otherwise go to the owner's Amp thread through `B_ISSUE_WEBHOOK_URL`. Turning it off pauses unstarted work; it does not cancel a running tick or stop deployment watches. Test offline with `pnpm exec tsx --test test/repair-*.test.ts`.
