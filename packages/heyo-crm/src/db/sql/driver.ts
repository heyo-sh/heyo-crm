import type { SqlStatement } from "../../types/database";

/**
 * The narrow surface every SQLite engine has to provide.
 *
 * `bun:sqlite`, `node:sqlite` and a D1 binding all fit behind it, and the
 * adapter never learns which one it is talking to. The CMS version had four
 * methods; the CRM adds `batch`, because "exactly N or nothing" has to be a
 * primitive of the driver on D1, where there is no other way to get it.
 */
export interface SqlDriver {
  readonly id: string;
  all(sql: string, values: unknown[]): Promise<Record<string, unknown>[]>;
  run(sql: string, values: unknown[]): Promise<{ rowsAffected: number }>;
  /** Multi-statement DDL. Migrations are the only caller. */
  exec(sql: string): Promise<void>;
  /**
   * Several statements as one transaction, rolled back in full when any
   * statement fails. Results in statement order.
   */
  batch(
    statements: SqlStatement[],
  ): Promise<{ rowsAffected: number; rows: Record<string, unknown>[] }[]>;
  /**
   * Runs a function inside an interactive transaction.
   *
   * Optional: D1 has none and declares `transactions: false`, leaving the
   * adapter on the compensating path for everything that is not a batch.
   */
  transaction?<T>(run: (driver: SqlDriver) => Promise<T>): Promise<T>;
  close?(): Promise<void>;
}

/**
 * Splits a migration file into statements.
 *
 * Quote-aware rather than a plain `split(";")`: a default value or a
 * `CHECK` constraint can contain a semicolon, and cutting a statement in
 * half there would corrupt a migration in the one place nobody tests twice.
 * Line comments are dropped on the way, because D1 rejects a statement that
 * is only a comment.
 */
export function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let quoted = false;

  for (let index = 0; index < sql.length; index += 1) {
    const character = sql[index] as string;

    if (character === "'") {
      // `''` is an escaped quote inside a string, not the end of one.
      if (quoted && sql[index + 1] === "'") {
        current += "''";
        index += 1;
        continue;
      }
      quoted = !quoted;
      current += character;
      continue;
    }

    if (character === "-" && !quoted && sql[index + 1] === "-") {
      const lineEnd = sql.indexOf("\n", index);
      index = lineEnd === -1 ? sql.length : lineEnd;
      continue;
    }

    if (character === ";" && !quoted) {
      if (current.trim()) statements.push(current.trim());
      current = "";
      continue;
    }

    current += character;
  }

  if (current.trim()) statements.push(current.trim());
  return statements;
}
