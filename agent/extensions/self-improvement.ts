import selfImprovement from "@eve/self-improvement";
import { DEEPSEEK_MODEL_ID } from "../lib/models/models.js";

// b's one loop that turns what went wrong into code. Every morning its own app schedule reads Agent
// Runs, its minimized tool observations and every open report_issue record (lib/reports.ts), reproduces
// one finding in Vercel Sandbox, and opens a tested draft PR on lordbagel42/b. Proposal mode: the owner
// merges. The owner can also ask b for a run, its status, or its doctor.
//
// Pinned to 0.3.0, the newest release built with b's eve 1.10. Later releases need eve 1.12 or newer,
// which means re-porting patches/eve.patch first.
export default selfImprovement({
  instance: "b",
  project: {
    teamId: "team_sQqIIVtfELXBYG1ZY4aHqpDb",
    projectId: "prj_hryHLzSn6mRbsQVKPFrPHR51G0Fc",
    productionUrl: "https://b.raygen.dev",
  },
  repository: { owner: "lordbagel42", name: "b", branch: "main" },
  // Models b already uses, through its AI Gateway credential: DeepSeek V4.1 Flash for chat and Kimi K3.1
  // Pro (1M tokens) for the dream.
  models: {
    analyst: DEEPSEEK_MODEL_ID,
    maintainer: { model: "moonshotai/kimi-k3.1-pro", modelContextWindowTokens: 1_000_000 },
  },
  // After the optimizer (05:45) has filed its finding for the day.
  cron: "30 6 * * *",
  timezone: "America/Boise",
  // Besides the extension's own schedule: the owner typing to b themselves, on any channel. Delegates
  // acting for them (events, MCP, voice, evals, routines) and SMS, whose sender can be forged, can't
  // start maintenance. eve verifies the identity; message text never decides.
  authorize: async ({ auth }) => {
    const caller = auth.current;
    const { isOwner } = await import("../lib/owner.js");
    return caller?.attributes?.role === "owner" && !caller.attributes.via && caller.authenticator !== "sms" && isOwner(caller);
  },
  // The hosted verifier runs these on each published head. `pnpm verify` without the BGE download:
  // the build needs placeholders and can't prewarm sandboxes inside a sandbox.
  verification: {
    commands: [
      "pnpm typecheck",
      "pnpm test",
      "PHOTON_PROJECT_ID=ci-placeholder PHOTON_API_KEY=ci-placeholder POSTGRES_URL=postgres://ci:ci@127.0.0.1:5432/ci pnpm exec eve build --skip-sandbox-prewarm",
    ],
  },
  // Content-free trace aggregates (statuses, error codes, step counts) for the newest runs.
  telemetry: { traces: { maxRuns: 200, concurrency: 6 } },
  signals: async () => (await import("../lib/reports.js")).reportSignals(),
  report: async (report) => (await import("../lib/reports.js")).deliverCycleReport(report),
});
