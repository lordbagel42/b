// b's one Postgres pool on its Neon database. Every module opens it through here with its own
// schema, which runs once per process.
import pg from "pg";

let pool: pg.Pool | undefined;
const ready = new Map<string, Promise<unknown>>();

/** Returns the pool after running `schema` once per process, keyed by `name`. One name, one schema: a second schema under a name already run is skipped. */
export async function db(name: string, schema: string) {
  if (!pool) {
    if (!process.env.POSTGRES_URL) throw new Error("Postgres isn't configured (POSTGRES_URL is missing).");
    pool = new pg.Pool({ connectionString: process.env.POSTGRES_URL, max: 8 });
    // Neon closes idle connections; without a listener that error would crash the function.
    pool.on("error", (error) => console.error("postgres pool error", error));
  }
  if (!ready.has(name))
    ready.set(
      name,
      pool.query(schema).catch((e) => (ready.delete(name), Promise.reject(e))),
    );
  await ready.get(name);
  return pool;
}
