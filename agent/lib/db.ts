// One small Postgres pool on b's Neon database, shared by Satellites and the atlas.
import pg from "pg";

let pool: pg.Pool | undefined;
const ready = new Map<string, Promise<unknown>>();

/** Returns the pool after running `schema` once per process, keyed by `name`. */
export async function db(name: string, schema: string) {
  pool ??= new pg.Pool({ connectionString: process.env.POSTGRES_URL, max: 3 });
  if (!ready.has(name)) ready.set(name, pool.query(schema).catch((e) => (ready.delete(name), Promise.reject(e))));
  await ready.get(name);
  return pool;
}
