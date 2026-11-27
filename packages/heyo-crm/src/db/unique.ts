import { CrmError } from "../errors";
import type { Row } from "../types/query";

/**
 * Which unique rule a write broke, in the words the engine used.
 *
 * SQLite names the index when it is one and the columns when the rule is a
 * column's own — a primary key, above all.
 */
export interface UniqueViolation {
  index?: string;
  columns?: string[];
}

/**
 * Reads a unique violation out of a SQLite or D1 error.
 *
 * By the message, because that is the one thing `bun:sqlite`, `node:sqlite`
 * and a D1 binding agree on: their codes live on different properties, and
 * D1 adds its own prefix and suffix to the same sentence.
 */
export function sqliteUniqueViolation(error: unknown): UniqueViolation | null {
  const message = messageOf(error);
  const failed = /UNIQUE constraint failed: (.*)/.exec(message)?.[1];
  if (failed === undefined) return null;
  const index = /^index '([^']+)'/.exec(failed)?.[1];
  if (index !== undefined) return { index };
  // `users.email` or `t.a, t.b`, possibly followed by D1's `: SQLITE_…`.
  const columns = (/^[\w.]+(?:, [\w.]+)*/.exec(failed)?.[0] ?? "")
    .split(", ")
    .map((qualified) => qualified.slice(qualified.lastIndexOf(".") + 1))
    .filter(Boolean);
  return columns.length > 0 ? { columns } : {};
}

/**
 * The 409 a broken unique rule is, instead of the 500 an unknown driver
 * error would be. The driver's error stays as the `cause`, for the log.
 */
export function uniqueConflict(
  table: string,
  violation: UniqueViolation,
  values: Row | undefined,
  cause: unknown,
): CrmError {
  const columns =
    violation.columns ?? (violation.index ? columnsFromIndexName(table, violation.index) : []);
  const details =
    columns.length > 0
      ? { fields: Object.fromEntries(columns.map((column) => [column, "is already used"])) }
      : undefined;
  const id = columns.length === 1 && columns[0] === "id" ? values?.id : undefined;

  return new CrmError(
    typeof id === "string"
      ? `A ${table} row with the id "${id}" already exists.`
      : columns.length > 0
        ? `A ${table} row with the same ${columns.join(", ")} already exists.`
        : `A ${table} row with the same unique value already exists.`,
    { status: 409, code: "conflict", cause, ...(details ? { details } : {}) },
  );
}

/** `uniq_users_email` → `["email"]`, by the naming rule the migrations use. */
function columnsFromIndexName(table: string, index: string): string[] {
  const prefix = `uniq_${table}_`;
  if (!index.startsWith(prefix)) return [];
  return index.slice(prefix.length).split("__");
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === "string" ? error : "";
}
