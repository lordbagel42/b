// GitHub REST calls the GitHub MCP server has no tool for, as b-the-agent, with the same token as the
// GitHub connection.
export async function github(path: string, method = "GET", body?: object, redirect?: RequestRedirect) {
  const { getToken } = await import("@vercel/connect");
  const t = await getToken("github/cyclamen-island", { subject: { type: "app" } });
  const token = typeof t === "string" ? t : (t as { token: string }).token;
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
