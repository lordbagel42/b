import type { Found } from "../atlas.js";

// The owner's most recently updated Amp threads. Metadata only: titles, labels, repos, and counts,
// never message text. b reads a thread's messages from the Amp API on demand instead.
const MAX_THREADS = 1000;

export async function collect(): Promise<Found[]> {
  const found: Found[] = [];
  let cursor: string | undefined;
  while (found.length < MAX_THREADS) {
    const url = `https://ampcode.com/api/v2/user/threads?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const res = await fetch(url, { headers: { authorization: `Bearer ${process.env.AMP_ATLAS_TOKEN}` } });
    if (!res.ok) throw new Error(`Amp threads: ${res.status} ${(await res.text()).slice(0, 200)}`);
    const page = (await res.json()) as { threads?: any[]; nextCursor?: string };
    for (const t of page.threads ?? []) {
      if (t.mainThreadID) continue; // sub-threads show up under their main thread
      const stable = {
        title: t.title,
        labels: t.labels?.length ? t.labels : undefined,
        repositories: t.repositories?.map((r: { url: string; dir?: string }) => (r.dir ? `${r.url} (${r.dir})` : r.url)),
        projectID: t.projectID,
        archived: t.archived || undefined,
      };
      found.push({
        key: t.id,
        kind: "amp-thread",
        name: t.title ?? t.id,
        locator: `https://ampcode.com/threads/${t.id}`,
        data: {
          ...stable,
          createdAt: t.createdAt,
          updatedAt: t.updatedAt,
          hostname: t.hostname,
          parentThreadID: t.parentThreadID,
          messages: t.stats?.messageCount,
          state: t.agentState?.state,
        },
        stable,
      });
    }
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  return found;
}
