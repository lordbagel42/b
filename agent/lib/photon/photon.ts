// Photon 2.0's REST API for what the chat adapter doesn't cover: typing, read receipts, email, and
// attachments, which the adapter gives up on wherever the platform refuses a file.

export type PhotonOptions = { signal?: AbortSignal };

type Request = {
  method: "GET" | "POST";
  // A JSON body is the norm; an upload passes its own bytes and the multipart type it was built for.
  body?: BodyInit;
  json?: object;
  contentType?: string;
  signal?: AbortSignal;
};

// Every call to this project's Photon API, one place for its base URL, key and version.
function photonRequest(path: string, request: Request): Promise<Response> {
  return fetch(`${process.env.PHOTON_API_URL ?? "https://api.photon.codes"}/v1/projects/${process.env.PHOTON_PROJECT_ID}${path}`, {
    method: request.method,
    signal: request.signal,
    headers: {
      authorization: `Bearer ${process.env.PHOTON_API_KEY}`,
      "content-type": request.contentType ?? "application/json",
      "photon-version": "2026-07-01",
      ...(request.method === "POST" && { "idempotency-key": crypto.randomUUID() }),
    },
    ...(request.body !== undefined ? { body: request.body } : request.json ? { body: JSON.stringify(request.json) } : {}),
  });
}

export function photon(method: "GET" | "POST", path: string, body?: object, options?: PhotonOptions): Promise<Response> {
  return photonRequest(path, { method, json: body, signal: options?.signal });
}

// Throws with Photon's error body, so b sees why a send failed.
export async function photonJson<T>(method: "GET" | "POST", path: string, body?: object, options?: PhotonOptions): Promise<T> {
  const response = await photon(method, path, body, options);
  if (!response.ok) throw new Error(`Photon ${method} ${path.split("?")[0]} failed (${response.status}): ${await response.text()}`);
  return (await response.json()) as T;
}

/**
 * Uploads one file and returns its attachment id, ready to send as a message. Photon takes exactly
 * two parts: a JSON description of the file, then the file's own bytes, as multipart/related.
 */
export async function uploadAttachment(bytes: Uint8Array, filename: string, type: string, options?: PhotonOptions): Promise<string> {
  const boundary = `photon-${crypto.randomUUID()}`;
  const meta = JSON.stringify({ contentType: type, sizeBytes: bytes.byteLength, filename });
  const body = new Blob([
    `--${boundary}\r\nContent-Type: application/json\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${type}\r\n\r\n`,
    new Uint8Array(bytes),
    `\r\n--${boundary}--\r\n`,
  ]);
  const response = await photonRequest("/attachments", {
    method: "POST",
    body,
    contentType: `multipart/related; boundary=${boundary}`,
    signal: options?.signal,
  });
  if (!response.ok) throw new Error(`Photon POST /attachments failed (${response.status}): ${await response.text()}`);
  return ((await response.json()) as { id: string }).id;
}

/** Sends one message carrying uploaded files: the file itself, or a group when there are several. */
export async function sendAttachments(
  spaceId: string,
  senderId: string,
  attachmentIds: string[],
  options?: PhotonOptions,
): Promise<string> {
  const content =
    attachmentIds.length === 1
      ? { type: "attachment", attachmentId: attachmentIds[0] }
      : { type: "group", parts: attachmentIds.map((attachmentId) => ({ type: "attachment", attachmentId })) };
  const sent = await photonJson<{ id: string }>("POST", "/messages", { spaceId, senderId, content }, options);
  return sent.id;
}

/** Stops the typing bubble, which stays up until something stops it. Never worth failing a turn over. */
export async function stopTyping(spaceId: string, senderId: string) {
  await photon("POST", "/messages", { spaceId, senderId, content: { type: "typing", active: false } }).catch(() => undefined);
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
