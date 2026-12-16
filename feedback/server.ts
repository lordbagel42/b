// Vercel feedback inbox. Agents file drafts over a token-protected API; raygen reviews them in a page
// behind Sign in with Amp and sends the good ones to Vercel's feedback leaderboard.
import { createHash, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { answer, fieldSchema, idSchema, reportFields, text, ToolError, type Tool } from "./mcp.ts";
import { authorizationURL, newTransaction, seal, signIn, unseal, type Config, type Transaction } from "./oauth.ts";
import {
  BUG_FIELDS,
  BUG_STATUSES,
  EDITABLE,
  STATUSES,
  copyText,
  openBugs,
  openDb,
  similar,
  words,
  validate,
  validateBug,
  type Bug,
  type Report,
} from "./reports.ts";
import { bugsPage, layout, listPage, loginPage, newPage, reportPage } from "./ui.ts";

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
openBugs(db);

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

function find(q: string, product: string, status = "") {
  const reports = all().filter((r) => (!product || r.product === product) && (!status || r.status === status));
  // A query with no searchable words, such as "the", lists everything like no query does.
  return words(q).size
    ? similar(reports, q, 20).map(({ report, score }) => ({ ...brief(report), score }))
    : reports.slice(0, 50).map(brief);
}

/** Validates and files a draft, or returns what to fix. */
function fileReport(input: Record<string, unknown>, source: string) {
  const checked = validate(input);
  if (!checked.ok) return { error: "Fix these and file again.", problems: checked.errors };
  const sourceRef = typeof input.source_ref === "string" ? input.source_ref.trim().slice(0, 500) : "";
  const others = all();
  const report = insert(checked.fields, source, sourceRef);
  const possibleDuplicates = similar(
    others.filter((r) => r.product === report.product),
    `${report.title} ${report.summary}`,
  )
    // Reworded copies of the same problem score 0.4 and up; different problems about the same feature stay under 0.3.
    .filter((m) => m.score >= 0.35)
    .map(({ report: r }) => brief(r));
  console.log(`report #${report.id} filed by ${source}: ${report.product} ${report.kind}`);
  return {
    ...brief(report),
    next: "Filed as a draft for raygen to review. It is not sent to Vercel until raygen sends it.",
    possibleDuplicates,
  };
}

// Review notes and the Vercel link stay between raygen, the review page, and reviewer tokens.
function shared(report: Report, reviewer: boolean) {
  const { review_note, vercel_url, ...rest } = report;
  return { ...rest, ...(reviewer && { review_note, vercel_url }), text: copyText(report) };
}

// Sources in FEEDBACK_REVIEWERS (such as "amp") can edit reports and record review decisions over MCP, like raygen's review page.
const REVIEWERS = (env.FEEDBACK_REVIEWERS ?? "")
  .split(",")
  .map((name) => name.trim().toLowerCase())
  .filter(Boolean);

function mustFind(args: Record<string, unknown>): Report {
  const report = Number.isInteger(args.id) ? byId(args.id as number) : undefined;
  if (!report) throw new ToolError(`No report #${String(args.id)}.`);
  return report;
}

const TOOLS: Tool[] = [
  {
    name: "search_reports",
    description:
      "Find reports by words in their title and summary, best match first, or list the newest 50 without a query. Search before filing.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        product: reportFields.product,
        status: { type: "string", enum: [...STATUSES] },
      },
      additionalProperties: false,
    },
    run: (args) => ({ reports: find(String(args.query ?? ""), String(args.product ?? ""), String(args.status ?? "")) }),
  },
  {
    name: "get_report",
    description: "Read one report in full, with `text`, the version to paste to Vercel.",
    inputSchema: idSchema(),
    run: (args, caller) => shared(mustFind(args), caller.reviewer),
  },
  {
    name: "file_report",
    description: "File a draft report for raygen to review. Only file what you reproduced, with exact commands, output, and versions.",
    inputSchema: {
      ...fieldSchema,
      properties: { ...reportFields, source_ref: text("Where this came from, such as an Amp thread URL.") },
      required: EDITABLE.filter((name) => name !== "steps" && name !== "evidence"),
    },
    run: (args, caller) => {
      const filed = fileReport(args, caller.source);
      if (filed.problems) throw new ToolError(`${filed.error}\n- ${filed.problems.join("\n- ")}`);
      return filed;
    },
  },
  {
    name: "edit_report",
    description: "Change some of a report's fields; the rest keep their values.",
    inputSchema: idSchema(reportFields),
    reviewer: true,
    run: (args) => {
      const report = mustFind(args);
      const checked = validate({ ...report, ...args });
      if (!checked.ok) throw new ToolError(`Fix these and edit again:\n- ${checked.errors.join("\n- ")}`);
      db.prepare(
        `update reports set ${EDITABLE.map((n) => `${n}=?`).join(",")}, updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') where id=?`,
      ).run(...EDITABLE.map((n) => checked.fields[n]!), report.id);
      return shared(byId(report.id)!, true);
    },
  },
  {
    name: "review_report",
    description:
      "Record a review decision: ready (approved to send), submitted (posted to Vercel; give vercel_url, the Slack or leaderboard link), verified, fixed, rejected, or duplicate. Omitted fields keep their values.",
    inputSchema: idSchema(
      {
        status: { type: "string", enum: [...STATUSES] },
        review_note: text("Raygen's private note. Not sent to Vercel."),
        vercel_url: text("Where it was posted, such as the Slack message link."),
      },
      ["status"],
    ),
    reviewer: true,
    run: (args) => {
      const report = mustFind(args);
      if (!STATUSES.includes(args.status as never)) throw new ToolError(`status must be one of ${STATUSES.join(", ")}.`);
      const note = typeof args.review_note === "string" ? args.review_note.slice(0, 2000) : report.review_note;
      const link = typeof args.vercel_url === "string" ? args.vercel_url.trim().slice(0, 500) : report.vercel_url;
      db.prepare(
        "update reports set status=?, review_note=?, vercel_url=?, updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') where id=?",
      ).run(args.status as string, note, link, report.id);
      console.log(`report #${report.id} marked ${String(args.status)} over MCP`);
      return shared(byId(report.id)!, true);
    },
  },
];

async function mcp(req: IncomingMessage, res: ServerResponse) {
  // Stateless: no sessions and no server-sent stream, so GET has nothing to offer.
  if (req.method !== "POST") return send(res, 405, "", { allow: "POST" });
  const source = apiSource(req);
  if (!source) return json(res, 401, { error: "Send Authorization: Bearer <feedback token>." });
  const message = await readJson(req);
  const reply = answer(message, TOOLS, { source, reviewer: REVIEWERS.includes(source) });
  if (!reply) return send(res, 202, "");
  return json(res, 200, reply);
}

async function api(req: IncomingMessage, res: ServerResponse, url: URL) {
  const source = apiSource(req);
  if (!source) return json(res, 401, { error: "Send Authorization: Bearer <feedback token>." });

  if (req.method === "GET" && url.pathname === "/api/reports")
    return json(res, 200, { reports: find(url.searchParams.get("q") ?? "", url.searchParams.get("product") ?? "") });

  if (req.method === "POST" && url.pathname === "/api/reports") {
    const filed = fileReport(await readJson(req), source);
    return filed.problems ? json(res, 422, filed) : json(res, 201, filed);
  }

  const one = /^\/api\/reports\/(\d+)$/.exec(url.pathname);
  if (req.method === "GET" && one) {
    const report = byId(Number(one[1]));
    if (!report) return json(res, 404, { error: "No such report." });
    return json(res, 200, shared(report, false));
  }
  if (req.method === "POST" && url.pathname === "/api/bugs") {
    const checked = validateBug(await readJson(req));
    if (!checked.ok) return json(res, 422, { error: "Fix these and report again.", problems: checked.errors });
    const bug = insertBug(checked.fields, source);
    return json(res, 201, {
      id: bug.id,
      url: `${BASE}/bugs#bug-${bug.id}`,
      next: "An Amp thread starts on this bug and fixes it; raygen approves the fix before it ships. Keep using the inbox as best you can.",
    });
  }

  // The fixing thread records itself and its progress here.
  const bugMatch = /^\/api\/bugs\/(\d+)$/.exec(url.pathname);
  const bug = bugMatch && bugById(Number(bugMatch[1]));
  if (bugMatch && !bug) return json(res, 404, { error: "No such bug." });
  if (bug && req.method === "GET") return json(res, 200, bug);
  if (bug && req.method === "POST") {
    const input = await readJson(req);
    const status = typeof input.status === "string" ? input.status : bug.status;
    const threadURL = typeof input.thread_url === "string" ? input.thread_url.trim() : bug.thread_url;
    if (!BUG_STATUSES.includes(status as never)) return json(res, 422, { error: `status must be one of ${BUG_STATUSES.join(", ")}` });
    if (threadURL && !/^https:\/\/ampcode\.com\/threads\/T-[\w-]+$/.test(threadURL))
      return json(res, 422, { error: "thread_url must be an https://ampcode.com/threads/T-... URL" });
    db.prepare("update bugs set status=?, thread_url=? where id=?").run(status, threadURL, bug.id);
    return json(res, 200, bugById(bug.id));
  }
  return json(res, 404, { error: "Unknown API route." });
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let input: unknown;
  try {
    input = JSON.parse(await readBody(req));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "Body must be JSON.");
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new HttpError(400, "Body must be a JSON object.");
  return input as Record<string, unknown>;
}

// Bugs go to an Amp plugin webhook (.amp/plugins/feedback-bugs.ts) that starts a thread to fix each one.
const BUG_HOOK = env.FEEDBACK_BUG_WEBHOOK_URL ?? "";
const bugById = (id: number) => db.prepare("select * from bugs where id = ?").get(id) as unknown as Bug | undefined;

function insertBug(fields: Record<string, string>, source: string): Bug {
  const bug = db
    .prepare(`insert into bugs (source, ${BUG_FIELDS.join(",")}) values (?, ${BUG_FIELDS.map(() => "?").join(",")}) returning *`)
    .get(source, ...BUG_FIELDS.map((n) => fields[n]!)) as unknown as Bug;
  console.log(`bug #${bug.id} reported by ${source}`);
  void forwardBug(bug);
  return bug;
}

async function forwardBug(bug: Bug) {
  if (!BUG_HOOK) return db.prepare("update bugs set forward_error=? where id=?").run("FEEDBACK_BUG_WEBHOOK_URL is not set", bug.id);
  try {
    const response = await fetch(BUG_HOOK, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": `vercel-feedback-bug-${bug.id}` },
      body: JSON.stringify({ ...bug, api: `${BASE}/api/bugs/${bug.id}` }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`webhook answered HTTP ${response.status}`);
    db.prepare("update bugs set forwarded_at=strftime('%Y-%m-%dT%H:%M:%SZ','now'), forward_error='' where id=?").run(bug.id);
  } catch (error) {
    db.prepare("update bugs set forward_error=? where id=?").run(error instanceof Error ? error.message : "unknown", bug.id);
  }
}

// Retry bugs that never reached the webhook, such as while the owning orb was asleep and the request failed.
setInterval(() => {
  for (const bug of db.prepare("select * from bugs where forwarded_at = '' and status = 'open'").all() as unknown as Bug[])
    void forwardBug(bug);
}, 5 * 60_000).unref();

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

  if (url.pathname === "/bugs") {
    const bugs = () => db.prepare("select * from bugs order by id desc").all() as unknown as Bug[];
    if (req.method === "GET") return page("Inbox bugs", bugsPage(bugs()));
    const body = await form(req);
    const checked = validateBug(body);
    if (!checked.ok) return page("Inbox bugs", bugsPage(bugs(), body, checked.errors), 422);
    return redirect(res, `/bugs#bug-${insertBug(checked.fields, "raygen").id}`);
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
    if (url.pathname === "/mcp") return await mcp(req, res);
    if (url.pathname.startsWith("/api/")) return await api(req, res, url);
    if (url.pathname.startsWith("/auth/")) return await auth(req, res, url);
    return await pages(req, res, url);
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    if (status === 500) console.error(error);
    const message = error instanceof HttpError ? error.message : "Something went wrong.";
    return url.pathname.startsWith("/api/") || url.pathname === "/mcp"
      ? json(res, status, { error: message })
      : send(res, status, layout("Error", `<p>${message}</p>`));
  }
}).listen(PORT, "0.0.0.0", () => console.log(`feedback listening on ${PORT} (${TOKENS.length} submitter tokens)`));
