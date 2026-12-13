// Mini pages: small hosted forms b publishes for channels without buttons, such as WhatsApp.
// A page belongs to the session that made it; a tap sends that session a message as its creator.
import { randomBytes } from "node:crypto";
import { db as open } from "./db.js";

/** A choice shown as a card with a photo, such as a restaurant; picking it sends its label. */
export type PictureOption = { label: string; image: string; description: string };

export type PageElement =
  | { type: "text"; text: string; style?: "plain" | "bold" | "muted" }
  | { type: "field"; label: string; value: string }
  | { type: "input"; id: string; label: string; placeholder?: string; multiline?: boolean }
  | { type: "choice"; id: string; label: string; options: (string | PictureOption)[] }
  | { type: "button"; id: string; label: string; style?: "default" | "primary" | "danger" }
  | { type: "link"; label: string; url: string }
  | { type: "divider" }
  // Only the credentials tool adds this: its value is encrypted into the credential store and never sent to the conversation.
  | { type: "secret"; id: string; label: string; credential: string; description: string; hosts: string[] }
  // Only a call handoff adds this: the page's buttons answer that open approval or question directly.
  | { type: "answer"; interactionId: string };

export interface Page {
  id: string;
  sessionId: string;
  auth: unknown;
  title: string;
  elements: PageElement[];
  once: boolean;
  expiresAt: Date;
  closedAt: Date | null;
  /** The last button tapped, so a revisited page says what already went through. */
  tappedLabel: string | null;
  tappedAt: Date | null;
}

const db = () =>
  open(
    "pages",
    `create table if not exists b_page (
      id text primary key,
      session_id text not null,
      auth jsonb,
      title text not null,
      elements jsonb not null,
      once boolean not null default false,
      created_at timestamptz not null default now(),
      expires_at timestamptz not null,
      closed_at timestamptz
    );
    create index if not exists b_page_session on b_page (session_id);
    alter table b_page add column if not exists tapped_label text;
    alter table b_page add column if not exists tapped_at timestamptz;
    alter table b_page add column if not exists notice jsonb;`,
  );

const row = (r: any): Page => ({
  id: r.id,
  sessionId: r.session_id,
  auth: r.auth,
  title: r.title,
  elements: r.elements,
  once: r.once,
  expiresAt: r.expires_at,
  closedAt: r.closed_at,
  tappedLabel: r.tapped_label,
  tappedAt: r.tapped_at,
});

/**
 * How long a page takes taps unless publish_page asks for longer. A page whose answer is already in
 * the conversation is worse than useless: a tap days later starts a turn about a question nobody
 * remembers asking, so the default is half an hour.
 */
export const DEFAULT_PAGE_HOURS = 0.5;

export async function createPage(p: {
  sessionId: string;
  auth: unknown;
  title: string;
  elements: PageElement[];
  once: boolean;
  hours?: number;
}) {
  // The id is the page's only secret: whoever has the link can tap its buttons.
  const id = randomBytes(12).toString("base64url");
  // The deadline is computed here rather than in SQL so a fractional default (0.5) is exact:
  // make_interval's hours field is whole hours, which would round half an hour down to none.
  const expiresAt = new Date(Date.now() + Math.round((p.hours ?? DEFAULT_PAGE_HOURS) * 3600_000));
  await (await db()).query(
    `insert into b_page (id, session_id, auth, title, elements, once, expires_at) values ($1, $2, $3, $4, $5, $6, $7)`,
    [id, p.sessionId, JSON.stringify(p.auth ?? null), p.title, JSON.stringify(p.elements), p.once, expiresAt],
  );
  return id;
}

export async function getPage(id: string) {
  const r = await (await db()).query(`select * from b_page where id = $1`, [id]);
  return r.rows[0] ? row(r.rows[0]) : null;
}

/** A page's deadline and whether something closed it: all a tap decision needs from a row. */
type Deadline = Pick<Page, "expiresAt" | "closedAt">;

/** Past its deadline: the page takes no more taps, whether or not anything closed it. */
export const isExpired = (page: Pick<Page, "expiresAt">, now = Date.now()) => page.expiresAt.getTime() <= now;

/** What the tap route gates on: open means a click still becomes a message to the conversation. */
export const isOpen = (page: Deadline, now = Date.now()) => !page.closedAt && !isExpired(page, now);

/** Closes a page if it's still open. Returns false when someone else closed it first. */
export async function closePage(id: string, sessionId?: string) {
  const r = await (await db()).query(
    `update b_page set closed_at = now() where id = $1 and closed_at is null ${sessionId ? "and session_id = $2" : ""}`,
    sessionId ? [id, sessionId] : [id],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Stamps closed_at on pages past their deadline, so a stale row says why it stopped taking taps. */
export async function closeExpiredPages() {
  const r = await (await db()).query(`update b_page set closed_at = expires_at where closed_at is null and expires_at <= now()`);
  return r.rowCount ?? 0;
}

export async function recordTap(id: string, label: string) {
  await (await db()).query(`update b_page set tapped_label = $2, tapped_at = now() where id = $1`, [id, label]);
}

// The chat message b posted with a credential page's link, edited when the page is saved, replaced,
// or expires (see lib/credential-notice.ts). `done` once its final state is shown.
export type Notice = { app: string; threadId: string; messageId: string; name: string; done?: boolean };

export async function setNotice(id: string, notice: Notice) {
  await (await db()).query(`update b_page set notice = $2 where id = $1`, [id, JSON.stringify(notice)]);
}

/** Marks a page's notice done; false when it already was, so each end state is shown once. */
export async function finishNotice(id: string) {
  const r = await (await db()).query(
    `update b_page set notice = notice || '{"done":true}' where id = $1 and notice is not null and not coalesce((notice->>'done')::boolean, false)`,
    [id],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Open pages asking for this credential, to close when a newer request replaces them. */
export async function openCredentialPages(name: string) {
  const r = await (await db()).query(
    `select * from b_page where closed_at is null and expires_at > now() and elements @> $1::jsonb`,
    [JSON.stringify([{ type: "secret", credential: name }])],
  );
  return r.rows.map((x: any) => ({ ...row(x), notice: x.notice as Notice | null }));
}

/** Expired, unsaved pages whose posted notice still says pending. */
export async function expiredNotices() {
  const r = await (await db()).query(
    `select id, notice from b_page where expires_at <= now() and notice is not null and not coalesce((notice->>'done')::boolean, false) limit 50`,
  );
  return r.rows.map((x: any) => ({ id: x.id as string, notice: x.notice as Notice }));
}

export async function getNotice(id: string) {
  const r = await (await db()).query(`select notice from b_page where id = $1`, [id]);
  return (r.rows[0]?.notice ?? null) as Notice | null;
}

export async function listPages(sessionId: string) {
  const r = await (await db()).query(`select * from b_page where session_id = $1 order by created_at desc limit 20`, [sessionId]);
  return r.rows.map(row);
}
