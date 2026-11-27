import { Database } from "bun:sqlite";

import type { D1Database, D1PreparedStatement, D1Result } from "../src/db/d1";

/**
 * A D1 binding over `bun:sqlite`, close enough to Miniflare's to run the
 * adapter contract: `prepare().bind().all()/run()` and a `batch()` that is
 * one transaction, rolled back when any statement throws. The unique
 * violation message is prefixed the way D1 prefixes it, so the parser that
 * reads it is exercised too. D1's limit of a hundred bound parameters per
 * statement is enforced as well: a statement that binds a list of ids one
 * placeholder at a time passes on SQLite and fails on D1, and this fake
 * exists to fail the same way.
 */
const d1ParameterLimit = 100;
export function fakeD1(database = new Database(":memory:")): D1Database {
  const prepare = (sql: string, values: unknown[] = []): D1PreparedStatement => {
    const execute = <T>(): D1Result<T> => {
      if (values.length > d1ParameterLimit) {
        throw new Error(
          `D1_ERROR: too many SQL variables: ${values.length} bound, ${d1ParameterLimit} allowed`,
        );
      }
      try {
        const statement = database.prepare(sql);
        if (/^\s*(SELECT|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
          return { results: statement.all(...(values as never[])) as T[], meta: { changes: 0 } };
        }
        const result = statement.run(...(values as never[]));
        return { results: [], meta: { changes: Number(result.changes) } };
      } catch (error) {
        throw new Error(
          `D1_ERROR: ${error instanceof Error ? error.message : String(error)}: SQLITE_CONSTRAINT`,
        );
      }
    };
    return {
      bind: (...next) => prepare(sql, next),
      all: async <T>() => execute<T>(),
      run: async <T>() => execute<T>(),
    };
  };

  return {
    prepare,
    async batch<T>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      database.exec("BEGIN");
      try {
        const results: D1Result<T>[] = [];
        for (const statement of statements) results.push(await statement.run<T>());
        database.exec("COMMIT");
        return results;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
  };
}
