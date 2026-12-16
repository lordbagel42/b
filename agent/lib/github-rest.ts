// GitHub outside the GitHub MCP connection, as b-the-agent, with the same token that connection uses.

/** b-the-agent's GitHub token, from the Vercel Connect connector attached to this project. */
export async function githubToken(): Promise<string> {
  const { getToken } = await import("@vercel/connect");
  const t = await getToken("github/cyclamen-island", { subject: { type: "app" } });
  return typeof t === "string" ? t : (t as { token: string }).token;
}

/** One REST call the GitHub MCP server has no tool for. */
export async function github(path: string, method = "GET", body?: object, redirect?: RequestRedirect) {
  const token = await githubToken();
  return fetch(`https://api.github.com${path}`, {
    method,
    redirect,
    body: JSON.stringify(body),
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "user-agent": "b",
      "x-github-api-version": "2022-11-28",
      ...(body && { "content-type": "application/json" }),
    },
  });
}
