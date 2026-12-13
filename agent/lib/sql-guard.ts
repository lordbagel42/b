// a cheap pre-filter for owner SQL, because the real defence is the wrapping below plus a read-only transaction that is always rolled back.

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
