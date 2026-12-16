// Vercel feedback inbox. Agents file drafts over a token-protected API; raygen reviews them in a page
// behind Sign in with Amp and sends the good ones to Vercel's feedback leaderboard.
import { createHash, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { authorizationURL, newTransaction, seal, signIn, unseal, type Config, type Transaction } from "./oauth.ts";
import { EDITABLE, STATUSES, copyText, openDb, similar, validate, type Report } from "./reports.ts";
import { layout, listPage, loginPage, newPage, reportPage } from "./ui.ts";

const env = process.env;
const PORT = Number(env.PORT ?? 3000);
const BASE = (env.AMP_DEPLOYMENT_URL ?? `http://localhost:${PORT}`).replace(/\/$/, "");
const ORIGIN = new URL(BASE).origin;
const SECURE = BASE.startsWith("https://");
const SESSION_SECRET = env.APP_SESSION_SECRET ?? "";
const ALLOWED = (env.APP_ALLOWED_USER_IDS ?? "")
  .split(",")
  .map((id) => id.trim())
  .filter(Boolean);
const SESSION_DAYS = 30;

const dataDir = env.AMP_DEPLOYMENT_DATA_DIRECTORY ?? join(import.meta.dirname, ".data");
mkdirSync(dataDir, { recursive: true });
const db = openDb(join(dataDir, "feedback.sqlite"));

// Each FEEDBACK_TOKEN_<NAME> admits one submitter, recorded as the report's source: FEEDBACK_TOKEN_B files as "b".
const digest = (value: string) => createHash("sha256").update(value).digest();
const TOKENS = Object.entries(env)
  .filter(([name, value]) => name.startsWith("FEEDBACK_TOKEN_") && value && value.length >= 24)
  .map(([name, value]) => ({ source: name.slice("FEEDBACK_TOKEN_".length).toLowerCase(), hash: digest(value!) }));

function apiSource(req: IncomingMessage): string | null {
  const token = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "")?.[1]?.trim();
  if (!token) return null;
  const hash = digest(token);
  return TOKENS.find((t) => timingSafeEqual(t.hash, hash))?.source ?? null;
}

function oauthConfig(): Config | null {
  const clientID = env.AMP_OAUTH_CLIENT_ID?.trim();
  const clientSecret = env.AMP_OAUTH_CLIENT_SECRET?.trim();
  if (!clientID || !clientSecret || SESSION_SECRET.length < 32) return null;
  return { clientID, clientSecret, redirectURI: `${BASE}/auth/callback` };
}

type Session = { sub: string; name: string; expiresAt: number };

function cookies(req: IncomingMessage): Record<string, string> {
  return Object.fromEntries(
    (req.headers.cookie ?? "").split(";").flatMap((part) => {
      const i = part.indexOf("=");
      if (i <= 0) return [];
      try {
        return [[part.slice(0, i).trim(), decodeURIComponent(part.slice(i + 1).trim())]];
      } catch {
        return [];
      }
    }),
  );
}

const cookie = (name: string, value: string, maxAge: number) =>
  `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${SECURE ? "; Secure" : ""}`;

function send(res: ServerResponse, status: number, body: string, headers: Record<string, string | string[]> = {}) {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store", ...headers });
  res.end(body);
}
const json = (res: ServerResponse, status: number, body: unknown) =>
  send(res, status, JSON.stringify(body, null, 2), { "content-type": "application/json" });
const redirect = (res: ServerResponse, location: string, headers: Record<string, string | string[]> = {}) =>
  send(res, 303, "", { location, ...headers });

async function readBody(req: IncomingMessage): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) throw new HttpError(413, "Body is larger than 64 KB");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const all = () => db.prepare("select * from reports order by id desc").all() as unknown as Report[];
const byId = (id: number) => db.prepare("select * from reports where id = ?").get(id) as unknown as Report | undefined;
const brief = (r: Report) => ({ id: r.id, title: r.title, product: r.product, kind: r.kind, status: r.status, url: `${BASE}/r/${r.id}` });

function insert(fields: Record<string, string>, source: string, sourceRef: string): Report {
  const names = [...EDITABLE, "source", "source_ref"];
  const row = db
    .prepare(`insert into reports (${names.join(",")}) values (${names.map(() => "?").join(",")}) returning *`)
    .get(...EDITABLE.map((n) => fields[n]!), source, sourceRef) as unknown as Report;
  return row;
}

async function api(req: IncomingMessage, res: ServerResponse, url: URL) {
  const source = apiSource(req);
  if (!source) return json(res, 401, { error: "Send Authorization: Bearer <feedback token>." });

  if (req.method === "GET" && url.pathname === "/api/reports") {
    const product = url.searchParams.get("product") ?? "";
    const q = url.searchParams.get("q") ?? "";
    const reports = all().filter((r) => !product || r.product === product);
    const found = q ? similar(reports, q, 20).map(({ report, score }) => ({ ...brief(report), score })) : reports.slice(0, 50).map(brief);
    return json(res, 200, { reports: found });
  }

  if (req.method === "POST" && url.pathname === "/api/reports") {
    let input: Record<string, unknown>;
    try {
      input = JSON.parse(await readBody(req));
    } catch (error) {
      if (error instanceof HttpError) throw error;
      return json(res, 400, { error: "Body must be JSON." });
    }
    if (!input || typeof input !== "object" || Array.isArray(input)) return json(res, 400, { error: "Body must be a JSON object." });
    const checked = validate(input);
    if (!checked.ok) return json(res, 422, { error: "Fix these and file again.", problems: checked.errors });
    const sourceRef = typeof input.source_ref === "string" ? input.source_ref.trim().slice(0, 500) : "";
    const others = all();
    const report = insert(checked.fields, source, sourceRef);
    const possibleDuplicates = similar(
      others.filter((r) => r.product === report.product),
      `${report.title} ${report.summary}`,
    )
      .filter((m) => m.score >= 3)
      .map(({ report: r }) => brief(r));
    console.log(`report #${report.id} filed by ${source}: ${report.product} ${report.kind}`);
    return json(res, 201, {
      ...brief(report),
      next: "Filed as a draft for raygen to review. It is not sent to Vercel until raygen sends it.",
      possibleDuplicates,
    });
  }

  const one = /^\/api\/reports\/(\d+)$/.exec(url.pathname);
  if (req.method === "GET" && one) {
    const report = byId(Number(one[1]));
    if (!report) return json(res, 404, { error: "No such report." });
    // Review notes stay between raygen and the review page.
    const { review_note: _note, vercel_url: _link, ...shared } = report;
    return json(res, 200, { ...shared, text: copyText(report) });
  }
  return json(res, 404, { error: "Unknown API route." });
}

async function auth(req: IncomingMessage, res: ServerResponse, url: URL) {
  const config = oauthConfig();
  if (url.pathname === "/auth/signout") return redirect(res, "/login", { "set-cookie": cookie("session", "", 0) });
  if (!config) return send(res, 503, layout("Not configured", loginPage("Sign in with Amp is not configured on this deployment yet.")));

  if (url.pathname === "/auth/signin") {
    // Resolve like a browser would, so "/\evil.com" and friends land on "/" instead of another site.
    const next = new URL(url.searchParams.get("next") ?? "/", BASE);
    const tx = newTransaction(next.origin === ORIGIN ? next.pathname + next.search : "/");
    return send(res, 302, "", { location: authorizationURL(config, tx), "set-cookie": cookie("oauth", seal(tx, SESSION_SECRET), 600) });
  }

  // /auth/callback
  const tx = unseal<Transaction>(cookies(req).oauth, SESSION_SECRET);
  const clear = cookie("oauth", "", 0);
  const code = url.searchParams.get("code");
  if (!tx || tx.expiresAt < Date.now() || url.searchParams.get("state") !== tx.state || !code)
    return redirect(res, "/login?error=signin", { "set-cookie": clear });
  try {
    const user = await signIn(config, code, tx);
    const session: Session = { ...user, expiresAt: Date.now() + SESSION_DAYS * 86_400_000 };
    return redirect(res, tx.returnTo, { "set-cookie": [clear, cookie("session", seal(session, SESSION_SECRET), SESSION_DAYS * 86_400)] });
  } catch (error) {
    console.error("Sign in with Amp failed:", error instanceof Error ? error.message : "unknown");
    return redirect(res, "/login?error=signin", { "set-cookie": clear });
  }
}

function currentUser(req: IncomingMessage): Session | null {
  if (SESSION_SECRET.length < 32) return null;
  const session = unseal<Session>(cookies(req).session, SESSION_SECRET);
  return session && session.expiresAt > Date.now() ? session : null;
}

async function form(req: IncomingMessage): Promise<Record<string, string>> {
  // Browsers send Origin on form posts; anything else is a cross-site request.
  if (req.headers.origin !== ORIGIN) throw new HttpError(403, "Cross-origin form post refused.");
  return Object.fromEntries(new URLSearchParams(await readBody(req)));
}

async function pages(req: IncomingMessage, res: ServerResponse, url: URL) {
  if (url.pathname === "/login") {
    const error = url.searchParams.get("error") ? "Sign-in did not finish. Try again." : "";
    return send(res, 200, layout("Sign in", loginPage(error)));
  }
  const user = currentUser(req);
  if (!user) return redirect(res, `/auth/signin?next=${encodeURIComponent(url.pathname + url.search)}`);
  if (!ALLOWED.includes(user.sub))
    return send(res, 403, layout("Not allowed", loginPage(`${user.name} is not allowed to review these reports.`)));
  const page = (title: string, body: string, status = 200) => send(res, status, layout(title, body, user.name));

  if (url.pathname === "/" && req.method === "GET") {
    const filter = { status: url.searchParams.get("status") ?? "", product: url.searchParams.get("product") ?? "" };
    return page("Vercel feedback", listPage(all(), filter));
  }

  if (url.pathname === "/new") {
    if (req.method === "GET") return page("New report", newPage());
    const body = await form(req);
    const checked = validate(body);
    if (!checked.ok) return page("New report", newPage(Object.fromEntries(EDITABLE.map((n) => [n, body[n] ?? ""])), checked.errors), 422);
    return redirect(res, `/r/${insert(checked.fields, "raygen", "").id}`);
  }

  const match = /^\/r\/(\d+)(\/review)?$/.exec(url.pathname);
  const report = match && byId(Number(match[1]));
  if (!match || !report) return page("Not found", `<p class="hint">No such report. <a href="/">All reports</a></p>`, 404);
  if (req.method === "GET" && !match[2]) return page(report.title, reportPage(report));
  if (req.method !== "POST") return page("Not found", "", 404);

  const body = await form(req);
  if (match[2]) {
    if (!STATUSES.includes(body.status as never)) throw new HttpError(400, "Unknown status.");
    db.prepare("update reports set status=?, review_note=?, vercel_url=?, updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') where id=?").run(
      body.status!,
      (body.review_note ?? "").slice(0, 2000),
      (body.vercel_url ?? "").trim().slice(0, 500),
      report.id,
    );
    return redirect(res, `/r/${report.id}`);
  }
  const checked = validate(body);
  if (!checked.ok) {
    const edited = Object.fromEntries(EDITABLE.map((n) => [n, body[n] ?? ""]));
    return page(report.title, reportPage({ ...report, ...edited }, checked.errors), 422);
  }
  db.prepare(
    `update reports set ${EDITABLE.map((n) => `${n}=?`).join(",")}, updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') where id=?`,
  ).run(...EDITABLE.map((n) => checked.fields[n]!), report.id);
  return redirect(res, `/r/${report.id}`);
}

createServer(async (req, res) => {
  let url = new URL(BASE);
  try {
    url = new URL(req.url ?? "/", BASE);
    if (url.pathname === "/health") return json(res, 200, { ok: true });
    if (url.pathname.startsWith("/api/")) return await api(req, res, url);
    if (url.pathname.startsWith("/auth/")) return await auth(req, res, url);
    return await pages(req, res, url);
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    if (status === 500) console.error(error);
    const message = error instanceof HttpError ? error.message : "Something went wrong.";
    return url.pathname.startsWith("/api/")
      ? json(res, status, { error: message })
      : send(res, status, layout("Error", `<p>${message}</p>`));
  }
}).listen(PORT, "0.0.0.0", () => console.log(`feedback listening on ${PORT} (${TOKENS.length} submitter tokens)`));
