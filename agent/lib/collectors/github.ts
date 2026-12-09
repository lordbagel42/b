import type { Found } from "../atlas.js";

const OWNER = "lordbagel42";

/** The owner's repos, as b-the-agent sees them. */
export async function collect(): Promise<Found[]> {
  const { getToken } = await import("@vercel/connect");
  const token = await getToken("github/cyclamen-island", { subject: { type: "app" } });
  const headers = { authorization: `Bearer ${typeof token === "string" ? token : (token as any).token}`, "user-agent": "b" };
  const found: Found[] = [];
  for (let page = 1; ; page++) {
    const res = await fetch(`https://api.github.com/users/${OWNER}/repos?per_page=100&page=${page}&type=owner`, { headers });
    if (!res.ok) throw new Error(`GitHub repos: ${res.status} ${(await res.text()).slice(0, 200)}`);
    const repos = (await res.json()) as any[];
    for (const r of repos) {
      const stable = {
        description: r.description,
        archived: r.archived,
        fork: r.fork,
        language: r.language,
        homepage: r.homepage || undefined,
        topics: r.topics,
        defaultBranch: r.default_branch,
      };
      found.push({
        key: String(r.id),
        kind: "repo",
        name: r.full_name,
        locator: r.html_url,
        data: { ...stable, pushedAt: r.pushed_at, stars: r.stargazers_count, openIssues: r.open_issues_count },
        stable,
      });
    }
    if (repos.length < 100) return found;
  }
}
