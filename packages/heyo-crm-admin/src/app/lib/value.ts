/**
 * "Is this still the value the server gave us?"
 *
 * The panel decides what is unsaved by comparing a control's output with
 * the record it was loaded from, and the naive form of that comparison —
 * `JSON.stringify(a) === JSON.stringify(b)` — answers no to pairs that are
 * the same value:
 *
 * - **Key order.** A JSON column can come back with its keys in another
 *   order than the one the control wrote them in.
 * - **`undefined` against `null`.** A field absent from the record and a
 *   field explicitly cleared are the same emptiness to every control in the
 *   panel, and `stringify` drops the first and keeps the second.
 *
 * So: compare canonically — keys sorted at every depth, `undefined` read as
 * `null` — and nothing else. This is a value comparison, not a diff; it
 * says equal or not equal and has no opinion about what changed. Ported
 * from the Heyo CMS panel unchanged.
 */
export function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

function canonical(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value !== "object") return value;

  // Only plain JSON reaches this: a record's values are what the API sent
  // and what it will be sent back, and a date is an ISO string on both legs.
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, member]) => member !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return Object.fromEntries(entries.map(([key, member]) => [key, canonical(member)]));
}
