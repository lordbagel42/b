// Vercel Connect tokens shared across instances. Connect bills every token request, and its SDK caches
// tokens only in one process's memory, so each fresh instance used to pay again for tokens another
// instance already held (about 520 a day, 2026-12-16). patches/@vercel__connect@2.9.2.patch checks this
// store before requesting a token and writes each new one here, sealed like b_credential.
// Database and crypto imports stay inside the functions: instrumentation loads this module at startup.
const SCHEMA = `create table if not exists b_connect_token (
  key text primary key,
  response bytea not null,
  expires_at timestamptz not null,
  updated_at timestamptz not null default now()
)`;

interface TokenResponse {
  token: string;
  expiresAt: number;
}

async function deps(key: string) {
  const [{ createHash }, { db }, { seal, unseal }] = await Promise.all([
    import("node:crypto"),
    import("./db.js"),
    import("./atlas/credentials.js"),
  ]);
  // The SDK's cache key names the connector and subject; hashing keeps owner IDs out of the table.
  const id = createHash("sha256").update(key).digest("hex");
  return { pool: await db("connect-tokens", SCHEMA), id, seal, unseal };
}

function logged<A extends unknown[], R>(name: string, fn: (...args: A) => Promise<R>) {
  return async (...args: A) => {
    try {
      return await fn(...args);
    } catch (error) {
      console.error(`connect token cache: ${name} failed:`, error);
      throw error;
    }
  };
}

export const connectTokenStore = {
  get: logged("get", async (key: string): Promise<TokenResponse | undefined> => {
    const { pool, id, unseal } = await deps(key);
    const r = await pool.query(`select response from b_connect_token where key = $1 and expires_at > now()`, [id]);
    return r.rows[0] ? JSON.parse(unseal(id, r.rows[0].response)) : undefined;
  }),
  set: logged("set", async (key: string, response: TokenResponse) => {
    if (!Number.isFinite(response.expiresAt)) return;
    const { pool, id, seal } = await deps(key);
    await pool.query(
      `insert into b_connect_token (key, response, expires_at) values ($1, $2, to_timestamp($3 / 1000.0))
       on conflict (key) do update set response = $2, expires_at = to_timestamp($3 / 1000.0), updated_at = now()`,
      [id, seal(id, JSON.stringify(response)), response.expiresAt],
    );
  }),
  delete: logged("delete", async (key: string) => {
    const { pool, id } = await deps(key);
    await pool.query(`delete from b_connect_token where key = $1`, [id]);
  }),
  clear: logged("clear", async () => {
    const { pool } = await deps("");
    await pool.query(`delete from b_connect_token`);
  }),
};
