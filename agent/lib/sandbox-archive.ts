// Vercel keeps a snapshot every time a session sandbox stops, often one every few minutes per busy
// conversation, and they fill the plan's snapshot storage within hours. Each sweep:
// - deletes a session's older snapshots outright: its newest one already holds that state;
// - copies a session's newest snapshot's /workspace to Blob (without node_modules) and deletes it once
//   it is 2 hours old, or once it falls outside the newest KEEP sessions, so live storage stays capped.
// A conversation that comes back after that starts on a fresh sandbox.
//
// Only snapshots Vercel took automatically when a session stopped are touched. The template every
// session starts from is taken by the build ("manual"), and production can't rebuild it.

const MAX_AGE_MS = 2 * 60 * 60 * 1000;
const KEEP = 6;

export async function archiveOldSnapshots(limit = 6, maxAgeMs = MAX_AGE_MS) {
  const { Sandbox, Snapshot } = await import("@vercel/sandbox");
  const { put } = await import("@vercel/blob");
  const { via, ...credentials } = await sandboxCredentials();

  const all = await (await Snapshot.list({ ...credentials })).toArray();
  const live = all.filter((s) => s.status === "created" && s.creationMethod === "automatic").sort((a, b) => b.createdAt - a.createdAt);
  const newest = new Map<string, (typeof live)[number]>();
  const superseded: typeof live = [];
  for (const s of live) {
    if (newest.has(s.sourceSessionId)) superseded.push(s);
    else newest.set(s.sourceSessionId, s);
  }
  const due = [...newest.values()]
    .filter((s, i) => i >= KEEP || Date.now() - s.createdAt > maxAgeMs)
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(0, limit);

  const remove = (id: string) => Snapshot.get({ ...credentials, snapshotId: id }).then((s) => s.delete());
  const pruned = (await Promise.allSettled(superseded.map((s) => remove(s.id)))).filter((r) => r.status === "fulfilled").length;

  const done = await Promise.all(due.map(async (s) => {
    const result: { snapshotId: string; blob?: string; error?: string } = { snapshotId: s.id };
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
    await remove(s.id).catch((error) => {
      result.error = `${result.error ? `${result.error}; ` : ""}delete failed: ${String(error).slice(0, 200)}`;
    });
    return result;
  }));
  const liveBytes = [...newest.values()].reduce((sum, s) => sum + (s.sizeBytes ?? 0), 0);
  return { auth: via, checked: all.length, superseded: superseded.length, pruned, liveMB: Math.round(liveBytes / 1e6), archived: done };
}

// On Vercel the OIDC token arrives per request (the x-vercel-oidc-token header, which
// getVercelOidcToken reads), not as the VERCEL_OIDC_TOKEN env var, so the SDK's own fallback never
// finds it. Its claims name the team and project the Sandbox API needs.
export async function sandboxCredentials() {
  const { VERCEL_TOKEN, VERCEL_TEAM_ID, VERCEL_PROJECT_ID } = process.env;
  if (VERCEL_TOKEN && VERCEL_TEAM_ID && VERCEL_PROJECT_ID) return { via: "token", token: VERCEL_TOKEN, teamId: VERCEL_TEAM_ID, projectId: VERCEL_PROJECT_ID };
  const { getVercelOidcToken } = await import("@vercel/oidc");
  const token = await getVercelOidcToken();
  const claims = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString());
  return { via: "oidc", token, teamId: claims.owner_id as string, projectId: claims.project_id as string };
}
