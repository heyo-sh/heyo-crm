import type { JsonValue } from "./json";

/**
 * A value as it crosses the adapter boundary.
 *
 * `Date` is kept distinct from its serialisation: SQLite and D1 store epoch
 * milliseconds, and deciding that inside the adapter is what keeps the
 * engine free of `getTime()` calls.
 */
export type ColumnValue = JsonValue | Date | Uint8Array;

export type Row = Record<string, ColumnValue>;

/**
 * A dotted path into a row: `id`, `created_at`, `data.title`, `data.title.pl`.
 *
 * Field names are validated to exclude dots, so splitting on `.` is lossless.
 * The first segment names a column; the rest, when present, address a path
 * inside that column's JSON document.
 */
export type FieldPath = string;

export type Comparator =
  | "eq"
  | "ne"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "in"
  | "nin"
  | "like"
  | "ilike"
  | "contains"
  | "exists";

/**
 * The filter AST.
 *
 * The engine builds `Where`, the adapter turns it into SQL. Kept from Heyo
 * CMS even though the CRM has one SQL dialect: it is what lets an access rule
 * for a `sales` actor be expressed as a filter the query *must* carry, rather
 * than as a check after the rows came back (which would leak through counts
 * and pagination).
 */
export type Where =
  | { kind: "and"; conditions: Where[] }
  | { kind: "or"; conditions: Where[] }
  | { kind: "not"; condition: Where }
  | {
      kind: "compare";
      path: FieldPath;
      operator: Comparator;
      value: ColumnValue | ColumnValue[];
    }
  | {
      /**
       * `path IN (SELECT … )`: membership in another table.
       *
       * Not in Heyo CMS. "The clients this import made" is a semi-join, and
       * resolving it in the engine — read the ids, then bind them — would
       * mean reading ten thousand ids to filter a page of twenty-five. The
       * inner query is an ordinary `Query` with one selected column, so it
       * is compiled by the same code and bound the same way.
       */
      kind: "subquery";
      path: FieldPath;
      query: Query & { select: [FieldPath] };
      negate?: boolean;
    };

export interface OrderBy {
  path: FieldPath;
  direction: "asc" | "desc";
}

export interface Query {
  table: string;
  /** Omitted means every column. Paths may reach into the document body. */
  select?: FieldPath[];
  where?: Where;
  orderBy?: OrderBy[];
  limit?: number;
  offset?: number;
  /**
   * Returns a single row `{ count }` instead of the matching rows. Counting
   * belongs in the AST rather than in a second adapter method, so pagination
   * never needs a code path the adapter contract does not cover.
   */
  count?: boolean;
}

export type Mutation =
  | { kind: "insert"; table: string; values: Row; returning?: boolean }
  | {
      kind: "update";
      table: string;
      where: Where;
      set: Row;
      returning?: boolean;
    }
  | { kind: "delete"; table: string; where: Where; returning?: boolean };

/**
 * What a mutation reports back.
 *
 * `count` is always meaningful; `rows` is populated when the mutation asked
 * for `returning`.
 */
export interface MutationResult {
  rows: Row[];
  count: number;
}

/**
 * A transaction handle.
 *
 * `real` is false when the adapter could not start a true transaction — D1
 * has none outside `batch()`. The outbox reads it to know it is on the
 * compensating path rather than pretending a rollback happened.
 */
export interface Tx {
  readonly id: string;
  readonly real: boolean;
}
