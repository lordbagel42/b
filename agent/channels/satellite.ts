import { Actions, Button, Card, CardText, Field, Fields } from "chat";
import { defineChannel, GET, POST } from "eve/channels";
import { z } from "zod";
import { checkSecret, getSatellite, requestPairing, setStatus, tunnelToken } from "../lib/satellites.js";

const INSTALL_SCRIPT = "https://raw.githubusercontent.com/lordbagel42/b/main/satellite/install.sh";

const pairRequest = z.object({
  name: z.string().min(1).max(60),
  secret: z.string().regex(/^[0-9a-f]{64}$/),
  info: z.object({
    labels: z.array(z.string().max(40)).max(20),
    hostname: z.string().max(255),
    arch: z.string().max(20),
    subnets: z.array(z.string().max(50)).max(20),
    docker: z.boolean(),
  }),
});

// Pairing for Satellites: a new machine asks to pair, the owner taps Pair in Slack, and the
// machine picks up its tunnel token by polling with the secret it registered.
export default defineChannel({
  routes: [
    GET("/eve/v1/satellite/install.sh", async () => Response.redirect(INSTALL_SCRIPT, 302)),

    POST("/eve/v1/satellite/pair", async (request) => {
      const parsed = pairRequest.safeParse(await request.json().catch(() => null));
      if (!parsed.success) return Response.json({ error: "invalid pairing request" }, { status: 400 });
      const { name, secret, info } = parsed.data;
      const sat = await requestPairing({ name, secret, info: { name, ...info } }).catch((error) => {
        // The unique index rejects a second live Satellite with the same name.
        if (String(error).includes("satellite_live_name")) return "taken" as const;
        throw error;
      });
      if (sat === "taken") return Response.json({ error: `a Satellite named ${name} already exists` }, { status: 409 });
      if (!sat) return Response.json({ error: "too many pairing requests; try again later" }, { status: 429 });

      const { slackBot } = await import("../lib/slack-bot.js");
      const bot = await slackBot();
      const dm = await bot.openDM(process.env.B_OWNER_SLACK_ID!);
      const sent = await dm.post(
        Card({
          title: `Pair Satellite ${sat.name}?`,
          subtitle: "A machine wants to become one of mine. I'll get full control of it.",
          children: [
            Fields([
              Field({ label: "Code", value: sat.code }),
              Field({ label: "Host", value: `${info.hostname} (${info.arch})` }),
              Field({ label: "Networks", value: info.subnets.join(", ") || "none" }),
              Field({ label: "Labels", value: info.labels.join(", ") || "none" }),
            ]),
            CardText("Only pair it if the machine shows the same code.", { style: "muted" }),
            Actions([
              Button({ id: "sat_pair", label: "Pair", style: "primary", value: sat.id }),
              Button({ id: "sat_decline", label: "Decline", style: "danger", value: sat.id }),
            ]),
          ],
        }),
      );
      // The pairing card is a message b's account posts into the owner's DM, and the owner answers it
      // by tapping or by talking to b, so its words go into that conversation's own record
      // (lib/slack-outbound.ts).
      const { rememberPost } = await import("../lib/slack-outbound.js");
      await rememberPost({
        threadId: dm.id,
        ts: sent.id,
        text:
          `Pair Satellite ${sat.name}? A machine wants to become one of mine. Code ${sat.code}, host ${info.hostname} (${info.arch}), ` +
          `networks ${info.subnets.join(", ") || "none"}, labels ${info.labels.join(", ") || "none"}. Buttons: Pair, Decline.`,
        source: "the Satellite pairing card",
      });
      return Response.json({ id: sat.id, code: sat.code });
    }),

    GET("/eve/v1/satellite/pair/:id", async (request, { params }) => {
      const sat = await getSatellite(params.id!);
      const secret = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
      if (!sat || !(await checkSecret(sat, secret))) return Response.json({ error: "not found" }, { status: 404 });
      if (sat.status === "pending" && Date.now() - sat.createdAt.getTime() > 15 * 60_000) {
        await setStatus(sat.id, "declined");
        return Response.json({ status: "expired" });
      }
      if (sat.status !== "paired") return Response.json({ status: sat.status });
      return Response.json({ status: "paired", hostname: sat.hostname, tunnelToken: await tunnelToken(sat) });
    }),
  ],
});
