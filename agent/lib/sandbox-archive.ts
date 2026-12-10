// Vercel keeps a snapshot every time a session sandbox stops, and they fill the plan's snapshot
// storage within a day. So once a session snapshot is 2 hours old, its /workspace is copied to Blob
// (without node_modules) and the snapshot is deleted. A conversation that comes back after that
// starts on a fresh sandbox.
//
// Only snapshots Vercel took automatically when a session stopped are touched. The template every
// session starts from is taken by the build ("manual"), and production can't rebuild it.

const MAX_AGE_MS = 2 * 60 * 60 * 1000;

export async function archiveOldSnapshots(limit = 4, maxAgeMs = MAX_AGE_MS) {
  const { Sandbox, Snapshot } = await import("@vercel/sandbox");
  const { put } = await import("@vercel/blob");
  const credentials = await sandboxCredentials();

  const all = await (await Snapshot.list({ ...credentials })).toArray();
  const due = all
    .filter((s) => s.status === "created" && s.creationMethod === "automatic" && Date.now() - s.createdAt > maxAgeMs)
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(0, limit);

  const done: { snapshotId: string; blob?: string; error?: string }[] = [];
  for (const s of due) {
    const result: (typeof done)[number] = { snapshotId: s.id };
    try {
      const sandbox = await Sandbox.create({ ...credentials, source: { type: "snapshot", snapshotId: s.id }, persistent: false, timeout: 5 * 60_000 });
      try {
        const tar = await sandbox.runCommand("bash", ["-c", "cd /workspace 2>/dev/null || cd /; tar czf /tmp/workspace.tgz --exclude=node_modules --warning=no-file-changed . || [ $? -eq 1 ]"]);
        if (tar.exitCode !== 0) throw new Error(`tar failed: ${(await tar.stderr()).slice(-300)}`);
        const stream = await sandbox.readFile({ path: "/tmp/workspace.tgz" });
        if (!stream) throw new Error("the archive wasn't written");
        const name = `sandbox-archives/${new Date(s.createdAt).toISOString().replaceAll(":", "-")}-${s.sourceSessionId}.tgz`;
        result.blob = (await put(name, stream as never, { access: "private", contentType: "application/gzip", multipart: true, allowOverwrite: true })).pathname;
      } finally {
        await sandbox.stop().catch(() => undefined);
      }
    } catch (error) {
      // The owner would rather lose an old sandbox than run out of snapshot storage.
      result.error = String((error as Error)?.message ?? error).slice(0, 300);
    }
    await (await Snapshot.get({ ...credentials, snapshotId: s.id })).delete().catch((error) => {
      result.error = `${result.error ? `${result.error}; ` : ""}delete failed: ${String(error).slice(0, 200)}`;
    });
    done.push(result);
  }
  return { checked: all.length, archived: done };
}

// On Vercel the OIDC token arrives per request (the x-vercel-oidc-token header, read by
// getVercelOidcToken), not as the VERCEL_OIDC_TOKEN env var, so it's read here while the cron
// request is still in context. Its claims name the team and project the Sandbox API needs.
async function sandboxCredentials() {
  const { VERCEL_TOKEN, VERCEL_TEAM_ID, VERCEL_PROJECT_ID } = process.env;
  if (VERCEL_TOKEN && VERCEL_TEAM_ID && VERCEL_PROJECT_ID) return { token: VERCEL_TOKEN, teamId: VERCEL_TEAM_ID, projectId: VERCEL_PROJECT_ID };
  const { getVercelOidcToken } = await import("@vercel/oidc");
  const token = await getVercelOidcToken();
  const claims = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString());
  return { token, teamId: claims.owner_id as string, projectId: claims.project_id as string };
}
