import { createHash } from "node:crypto";
import type { ScheduleClient, ScheduleRecord } from "eve/schedules";
import { claimAction, overview, paused, retryDelivery } from "./routines.js";
import { nextLocal } from "./routine-time.js";

type Client = Pick<ScheduleClient<unknown>, "list" | "enable" | "disable" | "invoke">;
export type Routine = Awaited<ReturnType<typeof listRoutines>>[number];

export async function listRoutines(client: Client, filter: string) {
  const records: ScheduleRecord[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.list({ cursor, limit: 100 });
    records.push(...page.data);
    cursor = page.cursor ?? undefined;
  } while (cursor);
  const stored = await overview();
  return records
    .filter((r) => !filter || r.name === filter || r.displayName === filter)
    .map((record) => {
      const { name, state, expression } = record;
      const display = record.displayName ?? name;
      const saved = stored.find((s) => s.display === name) ?? stored.find((s) => s.display === display);
      const runs = saved?.runs.filter((r) => r.routine === name) ?? [];
      const last = runs[0];
      const revision = createHash("sha256")
        .update(JSON.stringify([name, record.updatedAt, state, last]))
        .digest("hex")
        .slice(0, 24);
      return {
        ...saved,
        name,
        display,
        revision,
        state,
        expression,
        runs,
        updatedAt: new Date(record.updatedAt).toISOString(),
        nextRunLocal: state === "active" ? nextLocal(expression) : null,
        pauseReason: state === "inactive" ? saved?.pauseReason || last?.pauseReason || "Paused outside the routine manager" : null,
      };
    });
}

export async function control(client: Client, routine: Routine, action: "pause" | "resume" | "run" | "retry", revision?: string) {
  const { name, state, runs } = routine;
  const last = runs[0];
  if (!revision || revision !== routine.revision) return { error: "Refresh routine_history first. Use the current revision." };
  if (action === "retry") {
    if (!last || last.ok !== false) return { error: "The latest run didn't fail." };
    if (last.execution === "completed") return retryDelivery(name, last.executionId);
  }
  if (state === "completed") return { error: "A completed one-time schedule cannot run again." };
  if (action === "pause" || action === "resume") {
    if ((action === "pause") !== (state === "active")) return { state };
    const result = action === "pause" ? await client.disable(name) : await client.enable(name);
    if (action === "pause") await paused(name, `owner:${revision}`, null);
    return { state: result.state, nextRunLocal: result.state === "active" ? nextLocal(result.expression) : null };
  }
  if (last?.execution === "running") return { error: "Already running." };
  // Run and retry on the same result share a durable claim, including across cards and turns.
  if (!(await claimAction(JSON.stringify([name, last?.executionId ?? null])))) return { duplicate: true };
  try {
    await client.invoke(name);
  } catch {
    return {
      error:
        "Could not confirm the request. Check history before taking further action; duplicate requests are blocked until another run starts.",
    };
  }
  return { requested: name, state, execution: "requested, not yet verified" };
}
