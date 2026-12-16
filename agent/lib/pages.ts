// Mini pages: small hosted forms b publishes for channels without buttons, such as WhatsApp.
// A page belongs to the session that made it; a tap sends that session a message as its creator.
import { randomBytes } from "node:crypto";
import { db as open } from "./db.js";

import {
  hasOption,
  select,
  type Display,
  type DisplayDetail,
  type DisplayElement,
  type DisplayStep,
  type Selection,
} from "./live-display.js";

export type PageApp = {
  type: "app";
  html: string;
  actions: { id: string; request: string }[];
  preview?: { description: string; image?: string };
};

export type PageElement =
  | PageApp
  | DisplayElement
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
  display?: Display;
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
    alter table b_page add column if not exists notice jsonb;
    alter table b_page add column if not exists call_revision integer;
    alter table b_page add column if not exists call_steps jsonb;
    alter table b_page add column if not exists call_detail jsonb;
    alter table b_page add column if not exists call_focus jsonb;
    alter table b_page add column if not exists call_taps jsonb;
    create unique index if not exists b_page_call on b_page(session_id) where call_revision is not null;
    create table if not exists b_page_request (
      page_id text references b_page(id) on delete cascade,
      action text not null,
      ticket text unique not null,
      started_at timestamptz not null default now(),
      result text,
      primary key (page_id, action)
    );`,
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
  display: r.call_revision
    ? { title: r.title, elements: r.elements, revision: r.call_revision, steps: r.call_steps ?? [], detail: r.call_detail ?? undefined }
    : undefined,
});

// The browser and the phone socket can land on different servers. Keep one link per
// call, with a short lease renewed by the socket in case the bridge disappears.
export async function publishDisplay(sessionId: string, title: string, elements: DisplayElement[], steps: DisplayStep[] = []) {
  const id = randomBytes(12).toString("base64url");
  const result = await (
    await db()
  ).query(
    `insert into b_page (id, session_id, title, elements, call_steps, call_revision, expires_at)
     values ($1, $2, $3, $4, $5, 1, now() + interval '30 seconds')
     on conflict (session_id) where call_revision is not null do update set
       title = excluded.title, elements = excluded.elements, call_revision = b_page.call_revision + 1,
       call_steps = excluded.call_steps, call_detail = null, call_focus = null, tapped_label = null, tapped_at = null
     where b_page.closed_at is null and b_page.expires_at > now() and b_page.call_taps is null
     returning id`,
    [id, sessionId, title, JSON.stringify(elements), JSON.stringify(steps)],
  );
  const current = result.rows[0]?.id as string | undefined;
  return current ? { id: current, created: current === id } : null;
}

export async function showDisplayDetail(sessionId: string, detail: DisplayDetail) {
  const result = await (
    await db()
  ).query(
    `update b_page set call_detail = $2 where session_id = $1 and call_revision is not null
       and closed_at is null and expires_at > now()`,
    [sessionId, JSON.stringify({ ...detail, version: randomBytes(8).toString("hex") })],
  );
  return result.rowCount === 1;
}

/** Adapters receive only the current display and send selections back against that revision. */
export async function readDisplay(id: string) {
  const page = await getPage(id);
  return page && isOpen(page) ? page.display : undefined;
}

// Browsing gives context to “does this one have a door?” without starting a turn.
// Only existing option labels can be previewed. Typed drafts stay on the device.
export async function focusDisplay(id: string, revision: number, choice: string, option: string) {
  const display = await readDisplay(id);
  if (display?.revision !== revision || !display.elements.some((e) => e.type === "choice" && e.id === choice && hasOption(e, option)))
    return false;
  const result = await (
    await db()
  ).query(`update b_page set call_focus = $3 where id = $1 and call_revision = $2 and closed_at is null and expires_at > now()`, [
    id,
    revision,
    JSON.stringify({ choice, option }),
  ]);
  return result.rowCount === 1;
}

export async function displayContext(sessionId: string) {
  const result = await (
    await db()
  ).query(
    `select title, call_focus from b_page where session_id = $1 and call_revision is not null and closed_at is null and expires_at > now()`,
    [sessionId],
  );
  const current = result.rows[0];
  return current ? JSON.stringify({ screen: current.title, browsing: current.call_focus }) : undefined;
}

export async function submitDisplay(id: string, input: Selection) {
  const display = await readDisplay(id);
  if (!display) return { error: "closed" } as const;
  const selection = select(display, input);
  if (selection.error) return { error: selection.error } as const;
  const { event, next } = selection;
  const result = await (
    await db()
  ).query(
    `update b_page set call_taps = coalesce(call_taps, '[]'::jsonb) || jsonb_build_array($3::text),
       tapped_label = $4, tapped_at = case when $5::text is null then now() end,
       title = coalesce($5, title), elements = coalesce($6, elements),
       call_steps = case when $5 is null then call_steps end, call_detail = case when $5 is null then call_detail end, call_focus = null,
       call_revision = call_revision + 1
     where id = $1 and call_revision = $2 and closed_at is null and expires_at > now()
       and (call_taps is null or jsonb_array_length(call_taps) < 4)`,
    [
      id,
      display.revision,
      JSON.stringify(event),
      next ? null : event.button,
      next?.title ?? null,
      next ? JSON.stringify(next.elements) : null,
    ],
  );
  if (result.rowCount !== 1) return { error: "stale" } as const;
  return {
    display: next
      ? { title: next.title, elements: next.elements, steps: [], revision: display.revision + 1 }
      : { ...display, revision: display.revision + 1 },
    advanced: !!next,
  };
}

export async function pollCallPage(sessionId: string): Promise<string | undefined> {
  const result = await (
    await db()
  ).query(
    `with live as (
       select id, call_taps from b_page where session_id = $1 and call_revision is not null
         and closed_at is null and expires_at > now()
         and (call_taps is not null or expires_at < now() + interval '15 seconds') for update
     ) update b_page p set call_taps = nullif(live.call_taps - 0, '[]'::jsonb), expires_at = now() + interval '30 seconds'
       from live where p.id = live.id returning live.call_taps ->> 0 as call_tap`,
    [sessionId],
  );
  return result.rows[0]?.call_tap ?? undefined;
}

export async function endCallPage(sessionId: string) {
  await (
    await db()
  ).query(
    `update b_page set closed_at = now(), call_taps = null where session_id = $1 and call_revision is not null and closed_at is null`,
    [sessionId],
  );
}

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
  await (
    await db()
  ).query(`insert into b_page (id, session_id, auth, title, elements, once, expires_at) values ($1, $2, $3, $4, $5, $6, $7)`, [
    id,
    p.sessionId,
    JSON.stringify(p.auth ?? null),
    p.title,
    JSON.stringify(p.elements),
    p.once,
    expiresAt,
  ]);
  return id;
}

export async function publishApp(sessionId: string, auth: unknown, title: string, app: PageApp, hours: number) {
  const id = await createPage({ sessionId, auth, title, elements: [app], once: false, hours });
  return { id, url: `${process.env.B_PUBLIC_URL ?? "https://b.raygen.dev"}/eve/v1/p/${id}` };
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

// Everyone opening the same link shares a lookup. A late answer cannot overwrite a newer one.
export async function startLookup(id: string, action: string) {
  const ticket = randomBytes(12).toString("base64url");
  const r = await (
    await db()
  ).query(
    `insert into b_page_request (page_id, action, ticket)
     select id, $2, $3 from b_page where id = $1 and closed_at is null and expires_at > now()
     on conflict (page_id, action) do update set ticket = excluded.ticket, started_at = now(), result = null
     where b_page_request.started_at < now() - interval '5 minutes' returning ticket`,
    [id, action, ticket],
  );
  return r.rows.length ? ticket : null;
}

export async function lookupResult(id: string, action: string) {
  const r = await (
    await db()
  ).query(
    `select result from b_page_request join b_page on page_id = id
     where id = $1 and action = $2 and closed_at is null and expires_at > now()`,
    [id, action],
  );
  return r.rows[0] as { result: string | null } | undefined;
}

export async function finishLookup(ticket: string, result: string) {
  const r = await (
    await db()
  ).query(
    `update b_page_request set result = $2 from b_page where page_id = id and ticket = $1
     and result is null and closed_at is null and expires_at > now()`,
    [ticket, result],
  );
  return r.rowCount === 1;
}

/** Closes a page if it's still open. Returns false when someone else closed it first. */
export async function closePage(id: string, sessionId?: string) {
  const r = await (
    await db()
  ).query(
    `update b_page set closed_at = now() where id = $1 and closed_at is null ${sessionId ? "and session_id = $2" : ""}`,
    sessionId ? [id, sessionId] : [id],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Takes a page a tap just closed back to open, when that tap never reached its conversation. */
export async function reopenPage(id: string) {
  await (await db()).query(`update b_page set closed_at = null where id = $1 and expires_at > now()`, [id]);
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
  const r = await (
    await db()
  ).query(
    `update b_page set notice = notice || '{"done":true}' where id = $1 and notice is not null and not coalesce((notice->>'done')::boolean, false)`,
    [id],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Open pages asking for this credential, to close when a newer request replaces them. */
export async function openCredentialPages(name: string) {
  const r = await (
    await db()
  ).query(`select * from b_page where closed_at is null and expires_at > now() and elements @> $1::jsonb`, [
    JSON.stringify([{ type: "secret", credential: name }]),
  ]);
  return r.rows.map((x: any) => ({ ...row(x), notice: x.notice as Notice | null }));
}

/** Expired, unsaved pages whose posted notice still says pending. */
export async function expiredNotices() {
  const r = await (
    await db()
  ).query(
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
