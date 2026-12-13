// eve builds an approval card's input preview itself: one field per line, the key bold and the value
// in code style unless it is a non-empty string. So an empty `satellite` reaches the card as a
// literal "", which says nothing about which machine makes the request. Name it b instead, and leave
// every other field exactly as eve rendered it. Blocks are plain JSON, so this only has to copy them.
export function nameSatelliteField<T>(blocks: readonly T[]): T[] {
  return blocks.map(walk) as T[];
}

function walk<T>(node: T): T {
  if (Array.isArray(node)) return (namedRow(node) ?? node.map(walk)) as T;
  if (!isRecord(node)) return node;
  return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, walk(value)])) as T;
}

// One field row inside a rich_text section: the bold key, two spaces, then the value. A value the
// model sent as "" is eve's code-styled `""`.
function namedRow(elements: readonly unknown[]): unknown[] | null {
  const key = elements.findIndex(
    (element) =>
      isRecord(element) && element.type === "text" && element.text === "satellite" && isRecord(element.style) && element.style.bold === true,
  );
  if (key === -1) return null;
  const gap = elements[key + 1];
  const value = elements[key + 2];
  if (!isRecord(gap) || gap.text !== "  " || !isRecord(value) || value.text !== '""') return null;
  const named = [...elements];
  named[key + 2] = { type: "text", text: "b" };
  return named;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
