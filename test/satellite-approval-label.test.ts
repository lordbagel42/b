// Approval-card display for the Satellite tools: the card must name the machine making the
// request, and an empty satellite must never show as a literal "".
import assert from "node:assert/strict";
import { test } from "node:test";

// owner.ts reads the owner's IDs when it loads.
process.env.B_OWNER_SLACK_ID = "U1";
const { default: credentialFetch } = await import("../agent/tools/credential_fetch.ts");
const { default: satelliteFetch } = await import("../agent/tools/satellite_fetch.ts");
const { default: satelliteExec } = await import("../agent/tools/satellite_exec.ts");
const { default: satelliteJob } = await import("../agent/tools/satellite_job.ts");
const { nameSatelliteField } = await import("../agent/lib/cards/approval-card.ts");
const { machineName } = await import("../agent/lib/satellites/satellite-name.ts");

type Auth = { authenticator: string; principalId: string; attributes: Record<string, unknown> };
const owner: Auth = { authenticator: "slack", principalId: "U1", attributes: { role: "owner" } };

// The tool each file installs for this caller, or null.
async function resolve(dynamic: object, auth: Auth = owner): Promise<any> {
  const fn = (dynamic as any)[Object.getOwnPropertySymbols(dynamic)[0]!];
  return fn({ session: { auth: { current: auth } }, abortSignal: new AbortController().signal });
}

const HA_URL = "https://homeassistant.bagelindustries.com/api/services/light/turn_on";
const haInput = (satellite: string) => ({ satellite, method: "POST", url: HA_URL, headers: {}, body: "{}" });

test("Home Assistant writes skip credential approval for the owner, including on voice", async () => {
  const tool = await resolve(credentialFetch);
  const request = (current: Auth) => tool.approval.request({ session: { auth: { current } }, toolInput: haInput("nest") });
  assert.equal(await request(owner), "not-applicable");
  assert.equal(await request({ ...owner, attributes: { via: "voice" } }), "not-applicable");
  assert.equal((await request({ ...owner, principalId: "U2" })).type, "denied");
  assert.equal((await request({ ...owner, attributes: { via: "mcp" } })).type, "denied");
});

test("credential_fetch label and prompt name the Satellite", async () => {
  const tool = await resolve(credentialFetch);
  const label = tool.label.start(haInput("nest"));
  assert.match(label, /nest/);
  assert.equal(label.includes('""'), false);
  assert.equal(tool.approval.prompt({ input: haInput("nest") }), "Approve from nest: homeassistant.bagelindustries.com?");
});

test('credential_fetch label and prompt say "from b" for "" (b itself)', async () => {
  const tool = await resolve(credentialFetch);
  const label = tool.label.start(haInput(""));
  assert.equal(label, "Reaching homeassistant.bagelindustries.com from b");
  assert.equal(label.includes('""'), false);
  const prompt = tool.approval.prompt({ input: haInput("") });
  assert.equal(prompt, "Approve from b: homeassistant.bagelindustries.com?");
  assert.equal(prompt.includes('""'), false);
  // "" is the sentinel for b itself, not the letter: a Satellite may itself be named "b", and
  // that name must be left alone (routing treats it as that Satellite).
  assert.equal(machineName("b"), "b");
});

test("credential_fetch prompt with no url still returns a string", async () => {
  const tool = await resolve(credentialFetch);
  const prompt = tool.approval.prompt({ input: { satellite: "nest", method: "POST", headers: {}, body: "{}" } });
  assert.equal(typeof prompt, "string");
  assert.match(prompt, /nest/);
});

test("satellite_fetch label names the Satellite", async () => {
  const tool = await resolve(satelliteFetch);
  const label = tool.label.start({ satellite: "nest", url: HA_URL });
  assert.match(label, /nest/);
  assert.equal(label.includes('""'), false);
});

test("satellite_exec prompt handles missing and named credentials", async () => {
  const tool = await resolve(satelliteExec);
  const noCredentials = tool.approval.prompt({ input: { satellite: "nest", command: "ls", credentials: [] } });
  assert.equal(noCredentials.includes("with ?"), false);
  assert.match(noCredentials, /Run on nest\?/);

  const missing = tool.approval.prompt({ input: { satellite: "nest", command: "ls" } });
  assert.equal(missing.includes("with ?"), false);
  assert.match(missing, /Run on nest\?/);

  const withToken = tool.approval.prompt({ input: { satellite: "nest", command: "gh api user", credentials: ["GH_TOKEN"] } });
  assert.match(withToken, /with GH_TOKEN/);
  assert.match(withToken, /Run on nest/);

  assert.equal(tool.label.start({ satellite: "nest" }), "Running a command on nest");
});

test("satellite_job label names the Satellite and the command's first line", async () => {
  const tool = await resolve(satelliteJob);
  const label = tool.label.start({ satellite: "nest", command: "make build\nmake test" });
  assert.match(label, /Job on nest: make build$/);
});

// One field row inside a rich_text section: the bold key, two spaces, then the value, as eve
// renders a call's raw input. A non-empty string value is plain; anything else is JSON in code style.
function fieldRow(value: unknown) {
  return {
    type: "rich_text_section",
    elements: [{ type: "text", text: "satellite", style: { bold: true } }, { type: "text", text: "  " }, value],
  };
}

function cardWith(rows: unknown[]) {
  return [
    {
      type: "container",
      title: { type: "plain_text", text: "Approve from b: homeassistant.bagelindustries.com?" },
      child_blocks: [
        { type: "rich_text", elements: rows },
        { type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "Approve" }, action_id: "approve" }] },
      ],
    },
  ];
}

function previewValue(blocks: any, row = 0) {
  return blocks[0].child_blocks[0].elements[row].elements[2];
}

test('nameSatelliteField names an empty satellite row "b" and leaves the card otherwise intact', () => {
  const blocks = cardWith([fieldRow({ type: "text", text: '""', style: { code: true } })]);
  const named = nameSatelliteField(blocks) as any[];

  assert.deepEqual(previewValue(named), { type: "text", text: "b" });
  // Block order, title, and actions are preserved.
  assert.deepEqual(
    named[0].child_blocks.map((block: any) => block.type),
    ["rich_text", "actions"],
  );
  assert.deepEqual(named[0].title, blocks[0].title);
  assert.deepEqual(named[0].child_blocks[1], blocks[0].child_blocks[1]);
  // The input block was not mutated.
  assert.deepEqual(previewValue(blocks), { type: "text", text: '""', style: { code: true } });
});

test("nameSatelliteField leaves a named satellite row untouched", () => {
  const row = fieldRow({ type: "text", text: "nest" });
  const blocks = cardWith([row]);
  const named = nameSatelliteField(blocks) as any[];
  assert.deepEqual(previewValue(named), { type: "text", text: "nest" });
  assert.deepEqual(named[0].child_blocks[0].elements[0], row);
});

test("nameSatelliteField leaves a JSON body row untouched", () => {
  const row = {
    type: "rich_text_section",
    elements: [
      { type: "text", text: "body", style: { bold: true } },
      { type: "text", text: "  " },
      { type: "text", text: "{}", style: { code: true } },
    ],
  };
  const blocks = cardWith([row]);
  const named = nameSatelliteField(blocks) as any[];
  assert.deepEqual(previewValue(named), { type: "text", text: "{}", style: { code: true } });
  assert.deepEqual(named[0].child_blocks[0].elements[0], row);
});
