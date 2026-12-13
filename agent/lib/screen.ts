// The Inspiron wall-display canvas ("screen"), reached through the pi Satellite.
// b cannot reach the LAN directly, so the JSON spec is written to the Satellite with
// /v1/files/write and posted to the canvas server on the Inspiron box with /v1/exec
// + curl, exactly like satellite_exec / satellite-sandbox. The box token lives only
// on the Satellite at /root/.b-canvas/token: it is read by the remote shell at call
// time, never hardcoded here and never returned to the model.

export const SCREEN_SATELLITE = process.env.B_SCREEN_SATELLITE ?? "pi";
export const SCREEN_BOX = process.env.B_SCREEN_BOX ?? "http://192.168.0.8:8787";

const PUSH_FILE = "/tmp/b-canvas-push.json";
const BOX_TOKEN_FILE = "/root/.b-canvas/token";
const EXEC_TIMEOUT_MS = 35_000;

export interface ScreenResult {
  ok: boolean;
  view?: string;
  expires_at?: string;
  ttl_minutes?: number;
  warnings?: string[];
  screenshot?: string;
  error?: string;
}

const ELEMENT_TYPES = new Set([
  "column", "row", "grid", "stack", "pages",
  "text", "icon", "image", "stat", "badge", "divider", "spacer",
  "progress", "gauge", "sparkline", "chart", "table", "fields",
]);
const ICON_NAMES = new Set([
  "thermometer", "droplet", "humidity", "wind", "sun", "moon", "cloud",
  "rain", "snow", "zap", "clock", "activity", "gauge", "check", "alert",
  "info", "star", "heart", "bot", "message", "battery",
]);
const KEY_RE = /^[A-Za-z0-9_.:-]{1,48}$/;

/** The same cheap structural checks the canvas server runs, so a bad spec can be
 * reported to the model before it is sent. Pure, no I/O. */
export function specWarnings(spec: unknown): string[] {
  const warnings: string[] = [];
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    return ["spec must be an object"];
  }
  const s = spec as { root?: unknown; elements?: unknown };
  let size = 0;
  try {
    size = new TextEncoder().encode(JSON.stringify(spec)).byteLength;
  } catch {
    warnings.push("spec is not JSON-serializable");
  }
  if (size > 64 * 1024) warnings.push(`spec is ${size} bytes, over the 64 KB limit`);
  else if (size > 32 * 1024) warnings.push(`spec is ${size} bytes, over the 32 KB soft limit`);

  if (typeof s.root !== "string" || !s.root) {
    warnings.push("spec.root must be a non-empty string");
  }
  if (!s.elements || typeof s.elements !== "object" || Array.isArray(s.elements)) {
    warnings.push("spec.elements must be an object");
    return warnings;
  }
  const elements = s.elements as Record<string, unknown>;
  const keys = Object.keys(elements);
  if (keys.length > 200) warnings.push(`spec has ${keys.length} elements, over the 200 soft limit`);
  for (const key of keys) {
    if (!KEY_RE.test(key)) warnings.push(`invalid element key: ${key}`);
  }
  if (typeof s.root === "string" && s.root && !(s.root in elements)) {
    warnings.push(`root '${s.root}' is not in elements`);
  }
  for (const [key, el] of Object.entries(elements)) {
    if (!el || typeof el !== "object" || Array.isArray(el)) {
      warnings.push(`element '${key}' is not an object`);
      continue;
    }
    const e = el as { type?: unknown; props?: any; children?: unknown };
    if (typeof e.type !== "string" || !e.type) {
      warnings.push(`element '${key}' has no type`);
    } else if (!ELEMENT_TYPES.has(e.type)) {
      warnings.push(`unknown element type '${e.type}' in '${key}'`);
    }
    if (e.children != null && !Array.isArray(e.children)) {
      warnings.push(`element '${key}' children must be a list`);
    } else if (Array.isArray(e.children)) {
      for (const child of e.children) {
        if (!(String(child) in elements)) warnings.push(`element '${key}' references missing child '${String(child)}'`);
      }
    }
    if (e.type === "icon") {
      const name = e.props && typeof e.props === "object" ? e.props.name : undefined;
      if (!ICON_NAMES.has(String(name))) warnings.push(`unknown icon '${String(name)}' in '${key}'`);
    }
  }
  return warnings;
}

function trim400(text: string): string {
  return text.trim().slice(0, 400);
}

function boxBase(): string | null {
  try {
    // Validate before interpolating into a shell command; only this URL is interpolated.
    new URL(SCREEN_BOX);
  } catch {
    return null;
  }
  return SCREEN_BOX.replace(/\/+$/, "");
}

function failure(error: string, extra: Partial<ScreenResult> = {}): ScreenResult {
  return { ok: false, ...extra, error: trim400(error) || "the screen request failed" };
}

async function pairedSatellite() {
  const { getSatellite } = await import("./satellites.js");
  const sat = await getSatellite(SCREEN_SATELLITE);
  if (!sat || sat.status !== "paired") {
    throw new Error(`There's no paired Satellite named ${SCREEN_SATELLITE}.`);
  }
  return sat;
}

/** Runs one bash command on the Satellite via /v1/exec and collects its output.
 * Throws an Error carrying the trimmed stderr on a non-zero exit or timeout. */
async function execOnSatellite(command: string, timeoutMs = EXEC_TIMEOUT_MS): Promise<string> {
  const { callSatellite } = await import("./satellites.js");
  const sat = await pairedSatellite();
  const signal = AbortSignal.timeout(timeoutMs);
  let stdout = "";
  let stderr = "";
  let exitCode: number | null = null;
  const res = await callSatellite(sat, "/v1/exec", { body: { command }, signal });
  if (!res.ok) throw new Error(`Satellite ${SCREEN_SATELLITE} answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const decoder = new TextDecoder();
  let buffered = "";
  const handleLine = (line: string) => {
    if (!line) return;
    let event: { o?: string; e?: string; x?: number };
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (event.o) stdout += Buffer.from(event.o, "base64").toString();
    if (event.e) stderr += Buffer.from(event.e, "base64").toString();
    if (event.x !== undefined) exitCode = event.x;
  };
  for await (const chunk of res.body!) {
    buffered += decoder.decode(chunk, { stream: true });
    const lines = buffered.split("\n");
    buffered = lines.pop()!;
    for (const line of lines) handleLine(line);
  }
  handleLine(buffered);
  if (exitCode === null) throw new Error(trim400(stderr) || `command on ${SCREEN_SATELLITE} timed out`);
  if (exitCode !== 0) throw new Error(trim400(stderr) || trim400(stdout) || `command on ${SCREEN_SATELLITE} exited ${exitCode}`);
  return stdout;
}

async function writeSatelliteFile(path: string, content: string) {
  const { callSatellite } = await import("./satellites.js");
  const sat = await pairedSatellite();
  const res = await callSatellite(sat, "/v1/files/write", {
    body: { files: [{ path, content: Buffer.from(content, "utf8").toString("base64") }] },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Satellite ${SCREEN_SATELLITE} answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
  await res.text();
}

function parseReply(stdout: string): Record<string, any> {
  const text = stdout.trim();
  const parsed = JSON.parse(text) as Record<string, any>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("unparseable reply from the canvas server");
  return parsed;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function pushScreen(input: {
  spec: Record<string, unknown>;
  ttlMinutes?: number;
  title?: string;
  screenshot?: boolean;
  wake?: boolean;
}): Promise<ScreenResult> {
  const base = boxBase();
  if (!base) return failure(`SCREEN_BOX is not a valid URL: ${SCREEN_BOX}`);
  const localWarnings = specWarnings(input.spec);
  try {
    const payload: Record<string, unknown> = { spec: input.spec };
    if (input.ttlMinutes != null && input.ttlMinutes !== 0) payload.ttl_minutes = input.ttlMinutes;
    if (input.title) payload.title = input.title;
    await writeSatelliteFile(PUSH_FILE, JSON.stringify(payload));

    const stdout = await execOnSatellite(
      `curl -sS -m 20 -X POST -H "X-B-Token: $(cat ${BOX_TOKEN_FILE})" -H "content-type: application/json" --data-binary @${PUSH_FILE} ${base}/show`,
    );
    let parsed: Record<string, any>;
    try {
      parsed = parseReply(stdout);
    } catch {
      return failure(trim400(stdout) || "unparseable reply from the canvas server", { warnings: localWarnings });
    }
    const warnings = [...new Set([...(Array.isArray(parsed.warnings) ? parsed.warnings.map(String) : []), ...localWarnings])];
    if (parsed.error) return failure(String(parsed.error), { view: parsed.view, warnings });
    if (parsed.ok !== true) return failure(trim400(stdout) || "the canvas server did not accept the spec", { warnings });

    const result: ScreenResult = {
      ok: true,
      view: typeof parsed.view === "string" ? parsed.view : "canvas",
      expires_at: parsed.expires_at,
      ttl_minutes: parsed.ttl_minutes,
      warnings,
    };

    if (input.screenshot) {
      await sleep(4000);
      if (input.wake) {
        await execOnSatellite(
          `ssh -i /tmp/inspiron_key -o StrictHostKeyChecking=no -o BatchMode=yes root@192.168.0.8 'DISPLAY=:0 xset dpms force on'`,
          20_000,
        ).catch(() => {});
      }
      const shotPath = `/tmp/b-canvas-${Math.floor(Date.now() / 1000)}.png`;
      await execOnSatellite(
        `ssh -i /tmp/inspiron_key -o StrictHostKeyChecking=no -o BatchMode=yes root@192.168.0.8 'DISPLAY=:0 import -window root png:-' > ${shotPath}`,
        25_000,
      );
      result.screenshot = shotPath;
    }
    return result;
  } catch (error) {
    return failure(error instanceof Error ? error.message : String(error), { warnings: localWarnings });
  }
}

export async function resetScreen(): Promise<ScreenResult> {
  const base = boxBase();
  if (!base) return failure(`SCREEN_BOX is not a valid URL: ${SCREEN_BOX}`);
  try {
    const stdout = await execOnSatellite(
      `curl -sS -m 20 -X POST -H "X-B-Token: $(cat ${BOX_TOKEN_FILE})" ${base}/reset`,
    );
    let parsed: Record<string, any>;
    try {
      parsed = parseReply(stdout);
    } catch {
      return failure(trim400(stdout) || "unparseable reply from the canvas server");
    }
    if (parsed.error) return failure(String(parsed.error), { view: parsed.view });
    if (parsed.ok !== true) return failure(trim400(stdout) || "the canvas server did not reset the screen");
    return { ok: true, view: typeof parsed.view === "string" ? parsed.view : "missioncontrol" };
  } catch (error) {
    return failure(error instanceof Error ? error.message : String(error));
  }
}
