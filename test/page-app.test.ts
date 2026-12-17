import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";

import channel from "../agent/channels/pages.ts";
import { detail, screenError, select, type Display } from "../agent/lib/pages/live-display.ts";
import { readDisplay } from "../agent/lib/pages/pages.ts";
import { appResponse } from "../agent/lib/pages/page-app.ts";
import { shortlist } from "../agent/lib/pages/shortlist.ts";
import answer from "../agent/tools/answer_page.ts";
import publish from "../agent/tools/publish_app.ts";
import guide from "../agent/tools/publish_shortlist.ts";

test("a display adapter can resolve a prepared branch without HTML or a model turn", () => {
  const display: Display = {
    revision: 5,
    title: "Printers",
    elements: [
      { type: "choice", id: "printer", label: "Device", options: ["Desk", "Garage"] },
      { type: "button", id: "jobs", label: "Jobs" },
    ],
    steps: ["Desk", "Garage"].map((option) => ({
      button: "jobs",
      choice: "printer",
      option,
      title: option + " queue",
      elements: [{ type: "button", id: "show", label: "Show job" }],
    })),
  };
  const input = { revision: 5, button: "jobs", values: { printer: "Garage", ignored: "other" } };
  assert.equal(screenError(display.elements, display.steps), undefined);
  assert.ok(screenError(display.elements, [...display.steps, display.steps[0]]));
  const result = select(display, input);
  assert.equal(result.next?.title, "Garage queue");
  assert.equal(result.event?.displayed, "Garage queue");
  assert.equal(result.event?.values.ignored, undefined);
  assert.equal(select(display, { ...input, values: {} }).error, "choice");
  assert.equal(select(display, { ...input, revision: 4 }).error, "stale");
});

test("a highlight must fit its image and have a text equivalent", () => {
  const region = { x: 75, y: 10, width: 25, height: 40, label: "Port" };
  const input = {
    title: "Rear panel",
    text: "Connect here.",
    image: "https://example.org/back.jpg",
    alt: "Rear view",
    highlights: [region],
  };
  assert.deepEqual(detail.parse(input), input);
  assert.equal(detail.safeParse({ ...input, highlights: [{ ...region, width: 26 }] }).success, false);
  assert.equal(detail.safeParse({ ...input, alt: undefined }).success, false);
  assert.equal(detail.safeParse({ ...input, image: undefined }).success, false);
});

test("call pages reject stale and forged choices and send valid taps only to the phone bridge", async (t) => {
  const page = {
    id: "call",
    title: "Stay",
    call_revision: 3,
    auth: { principalId: "private" },
    call_steps: [
      { button: "pick", choice: "room", option: "King", title: "King room", elements: [{ type: "button", id: "review", label: "Review" }] },
    ],
    call_detail: { title: "Plan", text: "Two windows", version: "a", highlights: [] },
    expires_at: new Date(Date.now() + 30000),
    elements: [
      { type: "choice", id: "room", label: "Room", options: ["Queen", "King"] },
      { type: "button", id: "pick", label: "Pick" },
    ],
  };
  const taps: string[] = [];
  t.mock.method(pg.Pool.prototype, "query", async (sql: string, args: string[]) => {
    if (sql.includes("create table")) return { rows: [] };
    if (sql.includes("select * from b_page")) return { rows: [page] };
    assert.match(sql, /set call_tap/);
    assert.deepEqual(args.slice(0, 2), [page.id, 3]);
    taps.push(args[2]);
    return { rowCount: 1 };
  });
  const route = channel.routes.find((r) => r.method === "POST" && r.path === "/eve/v1/p/:id")!.handler;
  const get = channel.routes.find((r) => r.method === "GET" && r.path === "/eve/v1/p/:id")!.handler;
  const poll = (version: string) => get(new Request("https://example.org/?screen=3&detail=" + version), { params: { id: page.id } });
  assert.equal((await poll("a")).status, 204);
  assert.deepEqual(await (await poll("old")).json(), page.call_detail);
  const display = await readDisplay(page.id);
  assert.ok(display && !("auth" in display) && !("sessionId" in display));
  assert.equal(display.steps[0].title, "King room");
  const submit = (revision: string, room: string) => {
    const body = new URLSearchParams({ action: "pick", revision, f_room: room });
    return route(new Request("https://example.org", { method: "POST", body }), { params: { id: page.id } });
  };
  assert.equal((await submit("2", "Queen")).status, 409);
  assert.equal((await submit("3", "Suite")).status, 400);
  const result = await submit("3", "King");
  assert.equal(result.status, 200);
  assert.match(await result.text(), /<h1>King room<\/h1>/);
  assert.equal(taps.length, 1);
  assert.deepEqual(JSON.parse(taps[0]).values, { room: "King" });
  page.expires_at = new Date(0);
  assert.equal(await readDisplay(page.id), undefined);
  assert.equal((await submit("3", "Queen")).status, 410);
});

test("shortlists attribute ratings, distinguish missing evidence and keep lookups specific to the pick", async () => {
  const pick = {
    brand: "Acme",
    name: "Over-ear",
    photos: ["https://example.org/photo.jpg"],
    fit: "Lightest",
    features: ["200 g"],
    offers: [{ url: "https://shop.example.org", price: "£120" }],
    sentiment: "Positive",
    summary: "Light and comfortable.",
    praise: "Long flights",
    caveat: "No case",
    reviews: [{ url: "https://reviews.example.org", finding: "Fit < 10 cm", rating: "8/10" }],
  };
  const input = guide.inputSchema.parse({
    title: "Travel audio",
    brief: "Two picks",
    market: "UK",
    kind: "products",
    hours: 24,
    items: [pick, { ...pick, name: "In-ear", reviews: [], offers: [{ url: "https://shop.example.org/2", price: "" }] }],
  });
  const app = shortlist(input);
  assert.match(app.html, /8\/10 · reviews.example.org/);
  assert.match(app.html, /Fit &(?:lt|#60); 10 cm/);
  assert.match(app.html, /Limited evidence/);
  assert.match(app.html, /See price/);
  assert.match(app.actions[0].request, /Over-ear in UK than £120/);
  assert.match(app.actions[1].request, /In-ear in UK/);
  assert.match(shortlist({ ...input, kind: "places" }).actions[0].request, /hours and availability/);
  const html = await appResponse(input.title, app).text();
  assert.ok(html.includes('property="og:image" content="https://example.org/photo.jpg"'));
});

test("an app runs in its own frame and keeps markup in the intended document", async () => {
  const markup = "<script>document.title = 'Café'</script>";
  const res = appResponse("Dinner & dessert", { type: "app", html: markup, actions: [{ id: "hours", request: "Check </script> hours" }] });
  const html = await res.text();
  assert.match(html, /<title>Dinner &(?:amp|#38); dessert<\/title>/);
  assert.match(html, /sandbox="allow-scripts"/);
  assert.equal(html.match(/<\/script>/g)?.length, 1);
  const document = Buffer.from(html.match(/base64,([^"]+)/)![1], "base64").toString();
  assert.ok(document.includes(markup));
  assert.ok(document.slice(0, document.indexOf(markup)).includes("window.b ="));
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
});

test("only declared lookups start a guest turn, and its answer goes back to the app", async (t) => {
  let page: any;
  let ticket: string | undefined;
  let result: string | null = null;
  t.mock.method(pg.Pool.prototype, "query", async (sql: string, args: string[]) => {
    if (sql.includes("create table")) return { rows: [] };
    if (sql.includes("insert into b_page (")) {
      page = { id: args[0], elements: JSON.parse(args[4]), auth: JSON.parse(args[2]), expires_at: new Date(Date.now() + 60000) };
      return { rows: [] };
    }
    if (sql.includes("select * from b_page")) return { rows: [page] };
    if (sql.includes("insert into b_page_request")) {
      if (ticket) return { rows: [] };
      ticket = args[2];
      return { rows: [{ ticket }] };
    }
    if (sql.includes("update b_page_request")) {
      assert.equal(args[0], ticket);
      result = args[1];
      return { rowCount: 1 };
    }
    if (sql.includes("select result")) return { rows: [{ result }] };
    assert.fail(sql);
  });
  const owner = { session: { id: "chat", auth: { current: { authenticator: "slack", attributes: { role: "owner" } } } } };
  const args = { title: "Dinner", hours: 2, html: "<p>Menu</p>", actions: [{ id: "menu", request: "Find the lunch menu" }] };
  const { id } = await publish.execute(args, owner);
  const route = (method: string) => channel.routes.find((r) => r.method === method && r.path.endsWith("/lookup/:action"))!.handler;
  const request = new Request("https://example.org", { method: "POST", headers: { "X-Page-App": "1" }, body: "different request" });
  const send = t.mock.fn();
  const ctx = { params: { id, action: "other" }, from: () => ({ send }) };
  assert.equal((await route("POST")(request, ctx)).status, 404);
  assert.equal(send.mock.callCount(), 0);
  ctx.params.action = "menu";
  assert.deepEqual(await (await route("POST")(request, ctx)).json(), { result: null });
  await route("POST")(request, ctx);
  assert.equal(send.mock.callCount(), 1);
  const [message, { auth }] = send.mock.calls[0].arguments;
  assert.match(message, /Find the lunch menu/);
  assert.doesNotMatch(message, /different request/);
  assert.equal(auth.attributes.role, "guest");
  const resolve = answer[Symbol.for("eve.dynamic")];
  assert.equal(await resolve(owner), null);
  const guest = { session: { auth: { current: auth } } };
  await (await resolve(guest)).execute({ result: "Noodles" }, guest);
  assert.deepEqual(await (await route("GET")(request, ctx)).json(), { result: "Noodles" });
  page.closed_at = new Date();
  assert.equal((await route("POST")(request, ctx)).status, 410);
});
