import { CrmConfigError } from "../errors";
import type { DatabaseAdapter, DatabaseAdapterFactory, SqlStatement } from "../types/database";
import { SqlDatabaseAdapter } from "./sql/adapter";
import { sqliteDialect } from "./sql/dialect";
import type { SqlDriver } from "./sql/driver";

/**
 * What `bun:sqlite` and `node:sqlite` both already are.
 *
 * Synchronous, prepared-statement based, and identical enough in shape that
 * one driver covers both runtimes. Neither module is imported here: a Worker
 * bundle must not pull in a native SQLite it will never run.
 *
 * This is also what the CLI opens when it reaches into Wrangler's local D1
 * state (`.wrangler/state/v3/d1/…`): D1 *is* SQLite, so the same adapter
 * answers `heyo-crm migrate` on a laptop and the contract tests in CI.
 */
export interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  exec(sql: string): void;
  close?(): void;
}

export interface SqliteStatement {
  all(...values: unknown[]): unknown[];
  run(...values: unknown[]): { changes?: number | bigint };
}

export interface SqliteOptions {
  id?: string;
  /**
   * How long a write waits for another connection's lock, in milliseconds.
   * Defaults to 5000. `bun:sqlite` and `node:sqlite` start at 0, which fails
   * the moment a second process — the CLI next to a dev server — is writing.
   */
  busyTimeout?: number;
}

const DEFAULT_BUSY_TIMEOUT = 5000;

export interface SqliteFileOptions extends SqliteOptions {
  /** Path on disk. `:memory:` is accepted and is what the tests use. */
  file: string;
}

class SqliteDriver implements SqlDriver {
  readonly id: string;

  constructor(
    private readonly database: SqliteDatabase,
    id = "sqlite",
  ) {
    this.id = id;
  }

  async all(sql: string, values: unknown[]): Promise<Record<string, unknown>[]> {
    return this.database.prepare(sql).all(...values) as Record<string, unknown>[];
  }

  async run(sql: string, values: unknown[]): Promise<{ rowsAffected: number }> {
    const result = this.database.prepare(sql).run(...values);
    return { rowsAffected: Number(result.changes ?? 0) };
  }

  async exec(sql: string): Promise<void> {
    this.database.exec(sql);
  }

  /**
   * The same contract `D1.batch()` has, on a database that does have
   * transactions: all statements commit or none do. `RETURNING` rows come
   * back through `all()`, so a batch can read what it wrote.
   *
   * A savepoint rather than `BEGIN`: outside a transaction it opens one and
   * `RELEASE` commits it; inside one — a request whose actor lookup is
   * still open on this connection while another request's batch runs — it
   * nests, where `BEGIN` would fail with "cannot start a transaction within
   * a transaction". The statements run synchronously between the two
   * marks, so nothing else on the connection can interleave with them.
   */
  async batch(statements: SqlStatement[]) {
    if (statements.length === 0) return [];
    this.database.exec("SAVEPOINT heyo_batch");
    try {
      const results = statements.map((statement) => {
        const prepared = this.database.prepare(statement.sql);
        const values = statement.values ?? [];
        if (/\bRETURNING\b/i.test(statement.sql) || /^\s*SELECT\b/i.test(statement.sql)) {
          const rows = prepared.all(...values) as Record<string, unknown>[];
          return { rowsAffected: rows.length, rows };
        }
        const result = prepared.run(...values);
        return { rowsAffected: Number(result.changes ?? 0), rows: [] };
      });
      this.database.exec("RELEASE heyo_batch");
      return results;
    } catch (error) {
      this.database.exec("ROLLBACK TO heyo_batch");
      this.database.exec("RELEASE heyo_batch");
      throw error;
    }
  }

  async close(): Promise<void> {
    this.database.close?.();
  }
}

/**
 * Creates the SQLite adapter.
 *
 * Passing `{ file }` opens the database on first use through whichever
 * SQLite the runtime provides — `bun:sqlite` or `node:sqlite` — so a
 * configuration module stays importable in a runtime that has neither.
 */
export function sqlite(options: SqliteFileOptions): DatabaseAdapterFactory;
export function sqlite(database: SqliteDatabase, options?: SqliteOptions): DatabaseAdapter;
export function sqlite(
  source: SqliteDatabase | SqliteFileOptions,
  options: SqliteOptions = {},
): DatabaseAdapter | DatabaseAdapterFactory {
  if ("file" in source && typeof source.file === "string") {
    return async () => sqlite(await openFile(source.file), source);
  }
  const database = source as SqliteDatabase;
  applyBusyTimeout(database, options.busyTimeout);
  return new SqlDatabaseAdapter(new SqliteDriver(database, options.id ?? "sqlite"), sqliteDialect);
}

function applyBusyTimeout(database: SqliteDatabase, explicit: number | undefined): void {
  if (explicit === undefined) {
    const [current] = database.prepare("PRAGMA busy_timeout").all() as { timeout?: number }[];
    if (Number(current?.timeout ?? 0) > 0) return;
  } else if (!Number.isFinite(explicit) || explicit < 0) {
    throw new CrmConfigError("database", "busyTimeout must be a number of milliseconds, 0 or more");
  }
  database.exec(`PRAGMA busy_timeout = ${Math.trunc(explicit ?? DEFAULT_BUSY_TIMEOUT)}`);
}

async function openFile(file: string): Promise<SqliteDatabase> {
  for (const moduleName of ["bun:sqlite", "node:sqlite"]) {
    try {
      const module = (await import(moduleName)) as {
        Database?: new (path: string) => SqliteDatabase;
        DatabaseSync?: new (path: string) => SqliteDatabase;
      };
      const Constructor = module.Database ?? module.DatabaseSync;
      if (Constructor) return new Constructor(file);
    } catch {
      // Try the next runtime; neither being present is the real error.
    }
  }
  throw new CrmConfigError(
    "database",
    "no SQLite is available in this runtime; pass a database instance instead",
  );
}
