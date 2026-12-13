// the keyword check in guardSql is a cheap pre-filter only, because a regex cannot stop a write-capable function slipping into a SELECT.
// the read-only transaction in runReadOnly is the enforcement, so it must not be "simplified" to a plain BEGIN later.

const FORBIDDEN =
  /\b(insert|update|delete|drop|alter|create|grant|revoke|truncate|copy|vacuum|call|do|merge|comment|refresh|reindex|attach|set|reset|begin|commit|rollback)\b/i;

export function guardSql(sql: string): { ok: true; sql: string } | { ok: false; error: string } {
  try {
    if (typeof sql !== "string") return { ok: false, error: "sql must be a string" };
    // comments go first so a forbidden word mentioned in one never decides the outcome.
    const stripped = sql
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/--.*$/gm, " ")
      .trim();
    if (!stripped) return { ok: false, error: "sql is empty" };
    if (!/^(select|with)\b/i.test(stripped)) return { ok: false, error: "only a single SELECT or WITH query is allowed" };
    const forbidden = stripped.match(FORBIDDEN);
    if (forbidden) return { ok: false, error: `query contains forbidden keyword: ${forbidden[1].toLowerCase()}` };
    let cleaned = stripped;
    if (cleaned.endsWith(";")) cleaned = cleaned.slice(0, -1).trimEnd();
    if (cleaned.includes(";")) return { ok: false, error: "only a single statement is allowed" };
    if (!cleaned) return { ok: false, error: "sql is empty" };
    return { ok: true, sql: cleaned };
  } catch {
    return { ok: false, error: "sql could not be checked" };
  }
}

export const wrappedSql = (sql: string) => `SELECT * FROM (\n${sql}\n) AS t LIMIT $1`;

export type Connector = {
  connect(): Promise<{ query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>; release(): void }>;
};

// BEGIN TRANSACTION READ ONLY is accepted on Postgres 17 with SET LOCAL after it, whereas SET TRANSACTION READ ONLY would be the alternative after a plain BEGIN.
export async function runReadOnly(pool: Connector, sql: string, limit: number): Promise<Record<string, unknown>[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN TRANSACTION READ ONLY");
    await client.query("SET LOCAL statement_timeout = '5s'");
    const { rows } = await client.query(wrappedSql(sql), [limit]);
    return rows;
  } finally {
    // rollback is the point: even a successful read must never commit, and a failing rollback must not mask the result.
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}
