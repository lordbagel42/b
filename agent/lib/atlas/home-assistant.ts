// b's own client for the owner's Home Assistant: REST and the WebSocket API. Same host and long-lived
// token as the home-assistant MCP connection (HOME_ASSISTANT_TOKEN in b's credential store).
import { HOME_ASSISTANT_MCP } from "../mcp-servers.js";

export const HOME_ASSISTANT_URL = new URL(HOME_ASSISTANT_MCP).origin;

async function token() {
  const { connectionToken } = await import("./credentials.js");
  return (await connectionToken("HOME_ASSISTANT_TOKEN", HOME_ASSISTANT_MCP)).token;
}

/** Calls the REST API. JSON in and out; a text body (like a rendered template) comes back as a string. */
export async function rest<T = unknown>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const res = await fetch(`${HOME_ASSISTANT_URL}${path}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: { authorization: `Bearer ${await token()}`, "content-type": "application/json" },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: init.signal ?? AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Home Assistant ${path}: ${res.status} ${text.slice(0, 300)}`);
  try {
    return JSON.parse(text) as T;
  } catch {
    return text as T;
  }
}

type Ws = { send(data: string): void; close(): void };
export type WsCall = (msg: Record<string, unknown>) => Promise<unknown>;

/** Opens one WebSocket session for `use`. Registries, traces, the system log and repairs live only here. */
export async function withWs<T>(use: (call: WsCall) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const access = await token();
  const url = new URL("/api/websocket", HOME_ASSISTANT_URL);
  url.protocol = "wss:";
  const ws = new WebSocket(url) as unknown as Ws & EventTarget;
  const pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  let nextId = 1;
  const ready = new Promise<void>((resolve, reject) => {
    ws.addEventListener("error", () => reject(new Error("Couldn't reach Home Assistant's WebSocket API.")));
    ws.addEventListener("close", () => {
      reject(new Error("Home Assistant closed the WebSocket."));
      for (const p of pending.values()) p.reject(new Error("Home Assistant closed the WebSocket."));
      pending.clear();
    });
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String((event as MessageEvent).data)) as {
        type: string;
        id?: number;
        success?: boolean;
        result?: unknown;
        error?: { message?: string };
      };
      if (msg.type === "auth_required") ws.send(JSON.stringify({ type: "auth", access_token: access }));
      else if (msg.type === "auth_ok") resolve();
      else if (msg.type === "auth_invalid") reject(new Error("Home Assistant rejected HOME_ASSISTANT_TOKEN."));
      else if (msg.type === "result" && msg.id !== undefined) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.success) p?.resolve(msg.result);
        else p?.reject(new Error(msg.error?.message ?? "Home Assistant refused the request."));
      }
    });
  });
  const timeout = setTimeout(() => ws.close(), 30_000);
  signal?.addEventListener("abort", () => ws.close());
  try {
    await ready;
    const call: WsCall = (msg) =>
      new Promise<unknown>((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ ...msg, id }));
      });
    return await use(call);
  } finally {
    clearTimeout(timeout);
    ws.close();
  }
}
