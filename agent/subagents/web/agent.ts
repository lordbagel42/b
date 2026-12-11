import { defineAgent, defineDynamic } from "eve";

import { isOwner } from "../../lib/owner.js";

// Fast web research on Fireworks Nexus "auto" (the AI Gateway virtual model "fireworks", which falls
// back to DeepSeek V4.1 Flash). Owner-only, like the ultrafast switch, since every turn bills their
// Nexus account. The virtual model isn't in the gateway catalog, so eve needs its window; every
// model Nexus routes to has at least 1M tokens.
const web = defineAgent({
  description:
    "Fast web researcher: searches the web, reads and scrapes pages, and comes back with a short sourced answer. " +
    "Hand it any public-web lookup or research question (docs, news, prices, comparisons, \"find out X\"). Several " +
    "can run at once on separate questions.",
  model: "vmc/fireworks",
  modelContextWindowTokens: 1_000_000,
});

export default defineDynamic((ctx) => (isOwner(ctx.session.auth.current) ? web : null));
