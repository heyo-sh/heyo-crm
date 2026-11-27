import type { ColumnValue } from "../../types/query";
import type { ColumnType } from "../../types/schema";
import { sqliteUniqueViolation, type UniqueViolation } from "../unique";

/**
 * Everything about how values cross into and out of SQLite.
 *
 * Heyo CMS keeps a Postgres dialect beside this one; the CRM has a single
 * engine and keeps the object anyway, because the compiler is written
 * against it and a compiler that knew it was talking to SQLite would start
 * hard-coding the things listed here.
 */
export interface SqlDialect {
  readonly id: "sqlite";
  placeholder(index: number): string;
  quote(identifier: string): string;
  /** Extracts a JSON path as a comparable value. */
  jsonExtract(column: string, path: string[], type: ColumnType): string;
  /** Extracts a JSON path as JSON, for array membership tests. */
  jsonArrayMembership(column: string, path: string[], placeholder: string): string;
  /** A bound JSON array as a list of values, for `IN (…)`. */
  jsonList(placeholder: string): string;
  likeOperator(caseInsensitive: boolean): string;
  encode(value: ColumnValue | undefined, type: ColumnType): unknown;
  decode(value: unknown, type: ColumnType): ColumnValue;
  /** The unique rule a driver error reports breaking, or null. */
  uniqueViolation(error: unknown): UniqueViolation | null;
  /** The statement that opens a transaction. */
  readonly beginTransaction: string;
}

const identifier = (value: string): string => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    // Identifiers come from the engine's own catalog, never from a request —
    // but an identifier that slipped a quote into SQL would be an injection
    // with a very long fuse, so the check is here regardless.
    throw new Error(`Unsafe SQL identifier: ${value}`);
  }
  return `"${value}"`;
};

function jsonLiteralPath(path: string[]): string {
  // `$."a"."b"` keeps keys with dots or spaces addressable.
  return `$${path.map((segment) => `."${segment.replaceAll('"', '\\"')}"`).join("")}`;
}

/**
 * SQLite stores timestamps as epoch milliseconds and JSON as text.
 *
 * Milliseconds rather than ISO strings: comparisons and ordering are then
 * plain integer work, and no row can carry a different time zone from its
 * neighbour.
 */
export const sqliteDialect: SqlDialect = {
  id: "sqlite",
  /**
   * The write lock is taken when the transaction opens, while the busy
   * timeout can still wait for it. A plain `BEGIN` reads first and asks for
   * the lock at its first write; if another process wrote in between, SQLite
   * answers "database is locked" at once — the CLI next to a dev server.
   */
  beginTransaction: "BEGIN IMMEDIATE",
  placeholder: () => "?",
  quote: identifier,
  jsonExtract(column, path, type) {
    const extracted = `json_extract(${identifier(column)}, '${jsonLiteralPath(path)}')`;
    // Dates inside a record's JSON are ISO strings, while a real column is
    // epoch milliseconds. A direct TEXT > INTEGER comparison follows SQLite's
    // storage-class ordering (every string is greater), so a date filter on
    // a JSON field normalises the extracted value at the comparison boundary.
    return type === "timestamp"
      ? `CAST(ROUND((julianday(${extracted}) - 2440587.5) * 86400000) AS INTEGER)`
      : extracted;
  },
  jsonArrayMembership(column, path, placeholder) {
    // `json_each(X, P)` walks the element at P inside the document, treating
    // a lone scalar as a list of one and a null as none.
    const target =
      path.length === 0 ? identifier(column) : `${identifier(column)}, '${jsonLiteralPath(path)}'`;
    return `EXISTS (SELECT 1 FROM json_each(${target}) WHERE json_each.value = ${placeholder})`;
  },
  jsonList(placeholder) {
    return `SELECT value FROM json_each(${placeholder})`;
  },
  // SQLite's LIKE is already case-insensitive for ASCII, and making it
  // case-sensitive is a connection-wide pragma.
  likeOperator: () => "LIKE",
  encode(value, type) {
    if (value === undefined || value === null) return null;
    if (type === "json") return JSON.stringify(value);
    if (type === "timestamp") return toDate(value).getTime();
    if (type === "boolean") return value === true ? 1 : 0;
    return value;
  },
  decode(value, type) {
    if (value === null || value === undefined) return null;
    if (type === "timestamp") {
      return new Date(typeof value === "number" ? value : Number(value));
    }
    if (type === "boolean") return value === 1 || value === true;
    if (type === "json") {
      if (typeof value !== "string") return value as ColumnValue;
      return JSON.parse(value) as ColumnValue;
    }
    return value as ColumnValue;
  },
  uniqueViolation: sqliteUniqueViolation,
};

function toDate(value: ColumnValue): Date {
  if (value instanceof Date) return value;
  if (typeof value === "number") return new Date(value);
  return new Date(String(value));
}
