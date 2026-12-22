# Vercel feedback inbox

Feedback about Vercel's AI tools (fx, eve, AI SDK, AI Gateway, Token Pass, Vercel) that b and Amp threads file for raygen to review before it goes to Vercel's Hack Club feedback leaderboard. It runs at https://vercel-feedback.raygen.dev in the homelab toolbox LXC; deploy it with `node lxcs/toolbox/deploy.mjs vercel-feedback` from pulumi-homelab.

- Data: one SQLite table, `reports`, in `$AMP_DEPLOYMENT_DATA_DIRECTORY/feedback.sqlite`. Statuses run draft → ready → submitted → verified or fixed, or end at rejected or duplicate.
- Submitters authenticate with `FEEDBACK_TOKEN_<NAME>` secrets (Infisical, pulumi-homelab `/toolbox`); `<NAME>` becomes the report's `source`. The review pages use Sign in with Amp and admit only the Amp user IDs in `APP_ALLOWED_USER_IDS`.
- API: `POST /api/reports` (JSON with product, kind, title, summary, steps, expected, actual, environment, evidence, source_ref), `GET /api/reports?q=&product=` to look for duplicates, `GET /api/reports/:id`.
- MCP: `POST /mcp` (stateless Streamable HTTP, same bearer tokens) offers `search_reports`, `get_report`, and `file_report` to every token. Sources listed in `FEEDBACK_REVIEWERS` (comma-separated, such as `amp`) also get `edit_report` and `review_report` and see review notes and Vercel links.
- Bugs in the inbox itself: `POST /api/bugs` (title, summary, steps, expected, actual, evidence) or the `/bugs` page store a row in `bugs` and forward it to `FEEDBACK_BUG_WEBHOOK_URL`, an Amp plugin webhook (`.amp/plugins/feedback-bugs.ts`, owned by thread T-01a27c62-98f1-74c5-a648-6b4cf87d4c01) that starts an orb thread to fix each one. That thread records itself with `POST /api/bugs/:id` (`status`, `thread_url`). Unsent bugs retry every 5 minutes.
