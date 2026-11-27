import type { DatabaseAdapter, SqlStatement } from "../types/database";
import { SqlDatabaseAdapter } from "./sql/adapter";
import { sqliteDialect } from "./sql/dialect";
import { splitStatements, type SqlDriver } from "./sql/driver";

/** The Cloudflare D1 binding, typed structurally so no SDK is imported. */
export interface D1Database {
  prepare(sql: string): D1PreparedStatement;
  /**
   * Required, unlike in Heyo CMS: it is the only atomic primitive D1 has,
   * and the allocation path is built on it.
   */
  batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
}

export interface D1Result<T = Record<string, unknown>> {
  results?: T[];
  meta?: { changes?: number };
}

class D1Driver implements SqlDriver {
  readonly id = "d1";

  constructor(private readonly binding: D1Database) {}

  async all(sql: string, values: unknown[]): Promise<Record<string, unknown>[]> {
    const result = await this.bind(sql, values).all();
    return result.results ?? [];
  }

  async run(sql: string, values: unknown[]): Promise<{ rowsAffected: number }> {
    const result = await this.bind(sql, values).run();
    return { rowsAffected: result.meta?.changes ?? 0 };
  }

  async exec(sql: string): Promise<void> {
    // D1's own `exec` rejects multi-statement input in some runtimes, so the
    // file is split here and sent statement by statement.
    for (const statement of splitStatements(sql)) {
      await this.binding.prepare(statement).run();
    }
  }

  /**
   * `D1.batch()`: one transaction, rolled back in full when any statement
   * fails.
   *
   * The statements are prepared and bound here and sent in one round trip,
   * which is also why the allocation route prefers it to N round trips of
   * `run()`: D1 serialises writes, so the `UPDATE … WHERE owner_id IS NULL`
   * inside the batch cannot interleave with a competing allocation.
   */
  async batch(statements: SqlStatement[]) {
    if (statements.length === 0) return [];
    const results = await this.binding.batch(
      statements.map((statement) => this.bind(statement.sql, statement.values ?? [])),
    );
    return results.map((result) => ({
      rowsAffected: result.meta?.changes ?? 0,
      rows: result.results ?? [],
    }));
  }

  private bind(sql: string, values: unknown[]): D1PreparedStatement {
    const prepared = this.binding.prepare(sql);
    return values.length > 0 ? prepared.bind(...values) : prepared;
  }
}

/**
 * Creates the D1 adapter.
 *
 * D1 has no interactive transactions — only batches — so the adapter
 * declares `transactions: false` and the engine takes the compensating path
 * for ordinary writes: the outbox row is written in sequence with the
 * record, and the worker that delivers it is idempotent. Everything that
 * must be all-or-nothing goes through `batch()`, which is declared `true`.
 */
export function d1(binding: D1Database): DatabaseAdapter {
  return new SqlDatabaseAdapter(new D1Driver(binding), sqliteDialect, {
    capabilities: { transactions: false, batch: true },
  });
}
