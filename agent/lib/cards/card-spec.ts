// A card spec is a flat { root, elements } map: elements name their children by id, and only what
// is reachable from the root is drawn. The model building a card (agent/tools/show_card.ts) often
// lists every element but leaves the root Card with no children, so the card arrived in Slack with
// a title and a subtitle and nothing else (2026-12-13). Repairing the spec here, before anything
// renders it, is the fix: every element the model listed gets drawn, whether or not it named it as
// a child, and Table props are normalised to the shape Slack accepts (one uneven row makes Slack
// refuse the whole message, uneven_table_rows_not_allowed).
//
// This file is pure and builds nothing Slack-specific on purpose: the card still posts through
// toCard and the Chat SDK adapter, which turns a Table into a native data_table block and a Chart
// into a data_visualization block.

/** One element of a flat card spec, in the shape show_card builds and toCard takes. */
export type CardSpecElement = {
  type: string;
  props: Record<string, unknown>;
  children?: string[];
};

/** A flat card spec. Props stay loose here because repairSpec exists to tame malformed ones. */
export type CardSpec = {
  root: string;
  elements: Record<string, CardSpecElement>;
  state?: Record<string, unknown>;
};

/** Props a model uses for body text that toCard does not read on a Card or Section. */
const LOOSE_TEXT_PROPS = ["text", "content", "body", "description", "markdown"] as const;

const cellText = (value: unknown): string => {
  if (value === undefined || value === null) return "";
  return typeof value === "string" ? value : String(value);
};

/** A deep copy of plain spec data (objects, arrays, primitives), so the caller's spec is never mutated. */
function cloneValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, cloneValue(entry)]));
  }
  return value;
}

/**
 * Appends every element no other element references to the root's children, in declaration order.
 * A root with no children gains all of them; a partially filled root gains the rest after its own.
 * The root itself is never adopted: it is already the root.
 */
function adoptOrphans(spec: CardSpec): CardSpec {
  const elements = spec.elements;
  if (!Object.prototype.hasOwnProperty.call(elements, spec.root)) return spec;
  // Referenced is read from the already-cleaned children, so a dangling or self reference in some
  // element cannot hide an orphan or adopt the root into itself.
  const referenced = new Set<string>();
  for (const element of Object.values(elements)) {
    for (const child of element.children ?? []) referenced.add(child);
  }
  const orphans = Object.keys(elements).filter((id) => id !== spec.root && !referenced.has(id));
  if (orphans.length === 0) return spec;
  const root = elements[spec.root]!;
  return {
    ...spec,
    elements: {
      ...elements,
      [spec.root]: { ...root, children: [...(root.children ?? []), ...orphans] },
    },
  };
}

/**
 * Normalises one Table's props for Slack: headers become an array of strings, rows become an array
 * of arrays of strings with non-array rows dropped, and every row is padded with empty strings or
 * truncated to the header length. A Table with no usable headers keeps an empty rows array, since
 * a row of the wrong length is what Slack refuses.
 */
function normaliseTableProps(props: Record<string, unknown>): Record<string, unknown> {
  const headers = Array.isArray(props.headers) ? props.headers.map(cellText) : [];
  const rawRows = Array.isArray(props.rows) ? props.rows : [];
  const rows =
    headers.length === 0
      ? []
      : rawRows
          .filter((row): row is unknown[] => Array.isArray(row))
          .map((row) => {
            const cells = row.map(cellText);
            if (cells.length < headers.length) cells.push(...Array.from({ length: headers.length - cells.length }, () => ""));
            return cells.slice(0, headers.length);
          });
  return { ...props, headers, rows };
}

/**
 * Returns a copy of the spec with every picture removed: Image elements are dropped and the root
 * Card loses its `imageUrl`. Nothing else changes, and the input is not mutated.
 *
 * Slack fetches every image a block names, and one it cannot download makes it refuse the whole
 * message (`invalid_blocks`, "downloading image failed [json-pointer:/blocks/2/image_url]" for an
 * .svg banner, 2026-12-13). One unfetchable picture should cost the picture, not the card's
 * layout, so the caller posts again with this and repairSpec drops the children left dangling.
 */
export function withoutImages(spec: CardSpec): CardSpec {
  const source = (spec ?? {}) as CardSpec;
  const rawElements = (source.elements ?? {}) as Record<string, CardSpecElement>;
  const elements: Record<string, CardSpecElement> = {};
  for (const [id, element] of Object.entries(rawElements)) {
    if (element?.type === "Image") continue;
    elements[id] = element;
  }
  const root = elements[source.root];
  if (root) {
    const { imageUrl: _unfetchable, ...props } = root.props ?? {};
    elements[source.root] = { ...root, props };
  }
  return { ...source, elements };
}

/**
 * Returns a repaired copy of a card spec; the input is not mutated. Child ids that are not in
 * `elements` are dropped, the root is never its own child, orphan elements are adopted by the root
 * in declaration order, and every Table is normalised (see normaliseTableProps).
 */
export function repairSpec(spec: CardSpec): CardSpec {
  const source = (spec ?? {}) as { root?: unknown; elements?: unknown; state?: unknown };
  const rawElements = (source.elements ?? {}) as Record<string, Partial<CardSpecElement>>;
  const ids = new Set(Object.keys(rawElements));
  const rootId = typeof source.root === "string" ? source.root : "";

  const elements: Record<string, CardSpecElement> = {};
  for (const [id, raw] of Object.entries(rawElements)) {
    const props = cloneValue(raw?.props ?? {}) as Record<string, unknown>;
    const rawChildren = Array.isArray(raw?.children) ? raw.children : [];
    // Drop ids that name no element, the element listing itself, and repeats, keeping first order.
    const seen = new Set<string>();
    const children = rawChildren.filter((child): child is string => {
      if (typeof child !== "string" || !ids.has(child) || child === id || seen.has(child)) return false;
      seen.add(child);
      return true;
    });
    elements[id] = {
      type: typeof raw?.type === "string" ? raw.type : "",
      props: raw?.type === "Table" ? normaliseTableProps(props) : props,
      children,
    };
  }

  // Body text the model wrote as a prop on a container (Card { text } or Section { content }) is not
  // a prop toCard knows, so it was dropped without an error and Slack showed only the title
  // ("hi niko", 2026-12-13). Each such prop becomes a Text child placed first, and a Text written
  // with `text` instead of `content` gets its content.
  for (const [id, element] of Object.entries(elements)) {
    if (element.type === "Text" && typeof element.props.content !== "string") {
      const loose = LOOSE_TEXT_PROPS.map((key) => element.props[key]).find((value) => typeof value === "string" && value.trim());
      if (loose) element.props = { ...element.props, content: loose };
      continue;
    }
    if (element.type !== "Card" && element.type !== "Section") continue;
    const lifted: string[] = [];
    for (const key of LOOSE_TEXT_PROPS) {
      const value = element.props[key];
      if (typeof value !== "string" || !value.trim()) continue;
      let textId = `${id}-${key}`;
      while (Object.prototype.hasOwnProperty.call(elements, textId)) textId += "_";
      elements[textId] = { type: "Text", props: { content: value }, children: [] };
      lifted.push(textId);
      const { [key]: _dropped, ...rest } = element.props;
      element.props = rest;
    }
    if (lifted.length) element.children = [...lifted, ...(element.children ?? [])];
  }

  const repaired: CardSpec = {
    root: rootId,
    elements,
    ...(source.state !== undefined ? { state: cloneValue(source.state) as Record<string, unknown> } : {}),
  };
  return adoptOrphans(repaired);
}
