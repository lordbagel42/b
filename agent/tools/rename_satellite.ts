import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import { getSatellite, satellitesDb, slug } from "../lib/satellites/satellites.js";
import { isOwner } from "../lib/owner.js";

// Registry-only rename for a paired Satellite. Deliberately does NOT touch the Cloudflare
// tunnel, Access app, or DNS record (those were stamped at pairing time as
// sat-<original-name>.raygen.dev) — so a rename can never strand the machine. Re-pair if you
// want the tunnel hostname renamed too.

const rename_satellite = defineTool({
  description:
    "Rename one of your Satellites in the registry (the name used by on_satellite and the satellite list " +
    "in your instructions). Registry-only: the machine's tunnel hostname and Cloudflare config stay as " +
    "provisioned, so nothing disconnects or re-pairs. Only your owner can do this, and it's reversible.",
  inputSchema: z.object({
    satellite: z.string().min(1).max(64).describe("The Satellite's current name or id."),
    name: z.string().min(1).max(60).describe("New name; slugified to lowercase letters, digits and dashes."),
  }),
  async execute({ satellite, name }, ctx) {
    if (!isOwner(ctx.session.auth.current)) throw new Error("Only b's owner can rename Satellites.");
    const sat = await getSatellite(satellite.trim());
    if (!sat) throw new Error(`No paired Satellite named "${satellite}".`);
    const newName = slug(name.trim());
    if (!newName) throw new Error("That name slugifies to nothing. Use letters, digits and dashes.");
    if (newName === sat.name) {
      return { renamed: false, name: sat.name, hostname: sat.hostname, note: "already called that" };
    }
    const pool = await satellitesDb();
    const clash = await pool.query(
      `select id from satellite where name = $1 and status in ('pending', 'pairing', 'paired') and id <> $2 limit 1`,
      [newName, sat.id],
    );
    if (clash.rows.length) throw new Error(`"${newName}" is already taken by another live Satellite.`);
    await pool.query(`update satellite set name = $2 where id = $1`, [sat.id, newName]);
    return {
      renamed: true,
      from: sat.name,
      to: newName,
      hostname: sat.hostname,
      note: "tunnel hostname unchanged (sat-<original-name>.raygen.dev); re-pair to rename it",
    };
  },
});

// Like the other Satellite tools, only the owner's own turns see it.
export default defineDynamic((ctx) => (isOwner(ctx.session.auth.current) ? rename_satellite : null));
