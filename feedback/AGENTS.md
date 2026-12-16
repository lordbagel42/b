# Vercel feedback inbox

Feedback about Vercel's AI tools (fx, eve, AI SDK, AI Gateway, Token Pass, Vercel) that b and Amp threads file for raygen to review before it goes to Vercel's Hack Club feedback leaderboard. Deployed on the `raygen/toolbox` Box as `vercel-feedback`.

- Data: one SQLite table, `reports`, in `$AMP_DEPLOYMENT_DATA_DIRECTORY/feedback.sqlite`. Statuses run draft → ready → submitted → verified or fixed, or end at rejected or duplicate.
- Submitters authenticate with `FEEDBACK_TOKEN_<NAME>` deployment secrets; `<NAME>` becomes the report's `source`. The review pages use Sign in with Amp and admit only the Amp user IDs in `APP_ALLOWED_USER_IDS`.
- API: `POST /api/reports` (JSON with product, kind, title, summary, steps, expected, actual, environment, evidence, source_ref), `GET /api/reports?q=&product=` to look for duplicates, `GET /api/reports/:id`.
