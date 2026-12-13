// Read-only SQL over the transcript log, for the owner's own turns only (memory.ts gates the tools).
// Layers, each covering what the one before can't:
// - guardSql: one SELECT/WITH, no write keywords, no functions that reach past the query (other
//   tables via query_to_xml, other connections, advisory locks, files, sleeps). Checked on the text
//   with string literals and comments removed, so a search for '%call%' is not a "call".
// - runReadOnly: Postgres plans the query first (EXPLAIN, never executed) and refuses any table but
//   the log's, so "SQL over the log" holds whatever the text looks like; then it runs in a read-only
//   transaction with a 5s timeout that is always rolled back, builds the JSON inside Postgres capped
//   at MAX_CHARS, and destroys the connection afterwards so nothing it set survives into the pool.

export const LOG_TABLES = ["b_transcript", "b_recall_use"];
export const MAX_CHARS = 20_000;

const FORBIDDEN =
  /\b(insert|update|delete|drop|alter|create|grant|revoke|truncate|copy|vacuum|call|do|merge|comment|refresh|reindex|attach|set|reset|begin|commit|rollback|listen|notify|lock|prepare|execute|explain)\b/i;

// Functions that read or act outside the query's own tables, or hold the connection.
const DENIED_FUNCTIONS =
  /\b(\w*_to_xml\w*|query_to_\w+|dblink\w*|pg_read_\w+|pg_ls_\w+|pg_stat_file|lo_\w+|pg_terminate_backend|pg_cancel_backend|pg_(?:try_)?advisory\w*|pg_sleep\w*|set_config|pg_notify|pg_reload_conf|pg_rotate_logfile|nextval|setval|currval|txid_\w+|pg_export_snapshot|pg_switch_wal|pg_create_\w+|pg_drop_\w+|pg_logical_\w+|pg_replication_\w+)\s*\(/i;

/** The query as Postgres would read its structure: literals, comments, and identifier quotes gone. */
function skeleton(sql: string) {
  return sql
    .replace(/\$(\w*)\$[\s\S]*?\$\1\$/g, "''")
    .replace(/[eE]?'(?:[^']|'')*'/g, "''")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--.*$/gm, " ")
    .replace(/"((?:[^"]|"")*)"/g, (_, name: string) => name.replace(/""/g, '"'))
    .trim();
}

export function guardSql(sql: string): { ok: true; sql: string } | { ok: false; error: string } {
  try {
    if (typeof sql !== "string") return { ok: false, error: "sql must be a string" };
    const scan = skeleton(sql).replace(/;\s*$/, "");
    if (!scan) return { ok: false, error: "sql is empty" };
    if (!/^(select|with)\b/i.test(scan)) return { ok: false, error: "only a single SELECT or WITH query is allowed" };
    if (scan.includes(";")) return { ok: false, error: "only a single statement is allowed" };
    const forbidden = scan.match(FORBIDDEN);
    if (forbidden) return { ok: false, error: `query contains forbidden keyword: ${forbidden[1].toLowerCase()}` };
    const denied = scan.match(DENIED_FUNCTIONS);
    if (denied) return { ok: false, error: `query calls a function that isn't allowed: ${denied[1].toLowerCase()}` };
    // The original text runs, so a literal keeps its exact contents; only a trailing semicolon goes.
    return { ok: true, sql: sql.trim().replace(/\s*;\s*$/, "") };
  } catch {
    return { ok: false, error: "sql could not be checked" };
  }
}

// A trailing `--` comment can't swallow the wrapper: the query sits on its own lines.
export const wrappedSql = (sql: string) => `SELECT * FROM (\n${sql}\n) AS t LIMIT $1`;
export const jsonSql = (sql: string) =>
  `SELECT left(coalesce(json_agg(r)::text, '[]'), ${MAX_CHARS + 1}) AS json FROM (${wrappedSql(sql)}) AS r`;

export type Connector = {
  connect(): Promise<{ query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>; release(destroy?: boolean): void }>;
};

/**
 * What a plan reads that isn't the log, from EXPLAIN (FORMAT JSON): any other table, and any
 * catalog function scanned as a table (a view like pg_stat_activity plans as one).
 */
export function outsideLog(plan: unknown): string[] {
  const found = new Set<string>();
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "Relation Name" && typeof value === "string" && !LOG_TABLES.includes(value)) found.add(value);
      else if (key === "Function Name" && typeof value === "string" && value.startsWith("pg_")) found.add(`${value}()`);
      else walk(value);
    }
  };
  walk(plan);
  return [...found];
}

/** Runs a guarded query read-only and returns its rows as JSON text, at most MAX_CHARS + 1 long. */
export async function runReadOnly(pool: Connector, sql: string, limit: number): Promise<string> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN TRANSACTION READ ONLY");
    await client.query("SET LOCAL statement_timeout = '5s'");
    const { rows: plan } = await client.query(`EXPLAIN (FORMAT JSON) ${jsonSql(sql)}`, [limit]);
    const outside = outsideLog(plan.map((row) => row["QUERY PLAN"]));
    if (outside.length) throw new Error(`only ${LOG_TABLES.join(" and ")} can be queried, not ${outside.join(", ")}`);
    const { rows } = await client.query(jsonSql(sql), [limit]);
    return String(rows[0]?.json ?? "[]");
  } finally {
    // Rolled back even on success, and the connection is destroyed rather than reused.
    await client.query("ROLLBACK").catch(() => {});
    client.release(true);
  }
}
