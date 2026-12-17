import { deploymentBase } from "../public-url.js";

// A preview or simulator must never wake the production queue by default.
export async function wakeWorkers() {
  const base = deploymentBase();
  if (!base) return;
  const response = await fetch(new URL("/eve/v1/workers/deliver", base), { method: "POST" });
  if (!response.ok) throw Error(`Worker delivery returned ${response.status}`);
}
