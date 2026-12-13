// Cards go to Slack as Block Kit, and one block type in that payload is not drawn for us: the
// `data_table` block the Slack adapter builds for a card Table. Slack accepts the message (no
// invalid_blocks, the fallback text is stored) and then renders the header and the subtitle and
// nothing else, so a table card arrives looking like a title with no body (2026-12-13, raygen:
// "it didn't even include a table", bug report r_fe6ed27517). Rows therefore go out as ordinary
// mrkdwn section text, which always draws: one line per row, the first cell bold, the other cells
// labelled with their column header so a row still reads without the header row above it.
//
// This lives here, not in the tool, so a test can hold the payload to it.

/** A card child as json-render builds it: a type, and children for the containers. */
export type CardNode = { type: string; content?: unknown; children?: CardNode[] } & { [key: string]: unknown };

const cell = (value: unknown): string => {
  if (value === undefined || value === null) return "";
  return String(value).replace(/\s+/g, " ").trim();
};

/** One card Table as Slack mrkdwn: a line per row, so the rows survive any client. */
export function tableRowsText(table: CardNode): string {
  const headers = Array.isArray(table.headers) ? table.headers.map(cell) : [];
  const rows = Array.isArray(table.rows) ? (table.rows as unknown[][]).filter((row) => Array.isArray(row)) : [];
  const caption = cell(table.caption);
  const lines = rows
    .map((row) => {
      const cells = row.map(cell);
      const [first = "", ...rest] = cells;
      const labelled = rest
        .map((value, index) => {
          if (!value) return "";
          const header = headers[index + 1] ?? "";
          return header ? `${header}: ${value}` : value;
        })
        .filter(Boolean);
      return [first ? `*${first}*` : "", ...labelled].filter(Boolean).join(" \u00b7 ");
    })
    .filter(Boolean);
  // "Table" is the caption the adapter invents when a card gives none, so it is not a title.
  const title = caption && caption.toLowerCase() !== "table" ? `*${caption}*` : "";
  return [title, ...lines].filter(Boolean).join("\n");
}

/**
 * Replaces every Table anywhere in the card with the same rows as text. Other children keep their
 * place. Generic over the card's own node type so it fits whatever the renderer hands back.
 */
export function tablesAsText<T>(children: readonly T[]): T[] {
  return children.map((child) => {
    const node = child as CardNode;
    if (node?.type === "table") return { type: "text", content: tableRowsText(node) } as unknown as T;
    if (!Array.isArray(node?.children)) return child;
    return { ...node, children: tablesAsText(node.children) } as unknown as T;
  });
}
