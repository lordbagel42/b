// Photon 2.0's REST API for what the chat adapter doesn't cover: typing, read receipts, and email.

export type PhotonOptions = { signal?: AbortSignal };

export async function photon(method: "GET" | "POST", path: string, body?: object, options?: PhotonOptions): Promise<Response> {
  return fetch(`${process.env.PHOTON_API_URL ?? "https://api.photon.codes"}/v1/projects/${process.env.PHOTON_PROJECT_ID}${path}`, {
    method,
    signal: options?.signal,
    headers: {
      authorization: `Bearer ${process.env.PHOTON_API_KEY}`,
      "content-type": "application/json",
      "photon-version": "2026-07-01",
      ...(method === "POST" && { "idempotency-key": crypto.randomUUID() }),
    },
    ...(body && { body: JSON.stringify(body) }),
  });
}

// Throws with Photon's error body, so b sees why a send failed.
export async function photonJson<T>(method: "GET" | "POST", path: string, body?: object, options?: PhotonOptions): Promise<T> {
  const response = await photon(method, path, body, options);
  if (!response.ok) throw new Error(`Photon ${method} ${path.split("?")[0]} failed (${response.status}): ${await response.text()}`);
  return (await response.json()) as T;
}

// Each Photon thread belongs to one agent User (b's WhatsApp line, iMessage line, or an email
// address), and a User never changes platform, so each instance asks once per line.
const platforms = new Map<string, Promise<string>>();

export function platformOfAgent(agentUserId: string): Promise<string> {
  let platform = platforms.get(agentUserId);
  if (!platform) {
    platform = photonJson<{ platform: string }>("GET", `/users/${agentUserId}`).then((user) => user.platform);
    platforms.set(agentUserId, platform);
    platform.catch(() => platforms.delete(agentUserId));
  }
  return platform;
}

export function rememberPlatform(agentUserId: string, platform: string) {
  platforms.set(agentUserId, Promise.resolve(platform));
}
