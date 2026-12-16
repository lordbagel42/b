import { defineSandbox } from "eve/sandbox";
import { SatelliteSandbox } from "../../lib/satellites/satellite-sandbox.js";
import { boundSatellite } from "../../lib/satellites/satellites.js";

export const environment = SatelliteSandbox.environment();

// on_satellite binds its call ID to a Satellite before starting this helper, so the helper's
// parent call ID says which machine to open.
export default defineSandbox(async ({ session }) => {
  const callId = session.parent?.callId;
  const sat = callId ? await boundSatellite(callId) : null;
  if (!sat) throw new Error("This helper was started without a Satellite.");
  return environment.open({ satelliteId: sat.id, callId });
});
