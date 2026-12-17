import { defineAgent, defineDynamic } from "eve";

import { isOwner } from "../../lib/owner.js";
import { DEEPSEEK_MODEL_ID } from "../../lib/models/models.js";

// Web research on DeepSeek V4.1 Flash, which the owner's Token Pass covers, so it costs no AI
// Gateway credit. Owner-only, since it fetches pages from b's servers on their behalf.
const web = defineAgent({
  description:
    "Fast web researcher: searches the web, reads and scrapes pages, and comes back with a short sourced answer. " +
    'Hand it any public-web lookup or research question (docs, news, prices, comparisons, "find out X"). Several ' +
    "can run at once on separate questions.",
  model: DEEPSEEK_MODEL_ID,
});

export default defineDynamic((ctx) => (isOwner(ctx.session.auth.current) ? web : null));
