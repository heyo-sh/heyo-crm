import { migrationsTable, wranglerMigrationsTable } from "../../schema/system";
import type {
  AppliedMigration,
  BatchResult,
  DatabaseAdapter,
  DatabaseCapabilities,
  MigrationArtifact,
  SqlStatement,
} from "../../types/database";
import type { Mutation, MutationResult, Query, Row, Tx } from "../../types/query";
import type { SchemaCatalogSnapshot } from "../../types/schema";
import { uniqueConflict } from "../unique";
import { SchemaCatalog, SqlCompiler } from "./compile";
import type { SqlDialect } from "./dialect";
import { splitStatements, type SqlDriver } from "./driver";

/** A transaction handle that also carries the connection it is pinned to. */
class SqlTx implements Tx {
  constructor(
    readonly id: string,
    readonly real: boolean,
    readonly driver: SqlDriver,
  ) {}
}

export interface SqlAdapterOptions {
  /** Overrides, for engines that are SQL but not fully featured (D1). */
  capabilities?: Partial<DatabaseCapabilities>;
}

/**
 * One adapter for both SQLite engines.
 *
 * `bun:sqlite`/`node:sqlite` and D1 differ in a driver, not in a
 * repository: a bug fixed for one is fixed for both, and the contract suite
 * (`test/contract/database-adapter.ts`) runs against each.
 */
export class SqlDatabaseAdapter implements DatabaseAdapter {
  readonly id: string;
  readonly capabilities: DatabaseCapabilities;

  private readonly catalog = new SchemaCatalog();
  private readonly compiler: SqlCompiler;
  private journalReady = false;
  private transactionDepth = 0;

  constructor(
    private readonly driver: SqlDriver,
    private readonly dialect: SqlDialect,
    options: SqlAdapterOptions = {},
  ) {
    this.id = driver.id;
    this.capabilities = {
      transactions: true,
      batch: true,
      ...options.capabilities,
    };
    this.compiler = new SqlCompiler(dialect, this.catalog);
  }

  useSchema(schema: SchemaCatalogSnapshot): void {
    this.catalog.use(schema);
  }

  async applyMigration(artifact: MigrationArtifact): Promise<void> {
    await this.ensureJournal();
    for (const statement of splitStatements(artifact.content)) {
      await this.driver.exec(statement);
    }
  }

  /**
   * What has run, from both journals.
   *
   * `heyo-crm migrate` writes `crm_migrations` with a checksum. In
   * production the same files are applied with
   * `wrangler d1 migrations apply --remote`, which writes `d1_migrations`
   * with names only. A migration either tool applied must count as applied
   * for the other, or the second tool would run it twice.
   */
  async listAppliedMigrations(): Promise<AppliedMigration[]> {
    await this.ensureJournal();
    const own = await this.driver.all(
      `SELECT id, checksum, applied_at FROM ${this.dialect.quote(migrationsTable)} ORDER BY id`,
      [],
    );
    const applied = new Map<string, AppliedMigration>();
    for (const row of own) {
      applied.set(String(row.id), {
        id: String(row.id),
        checksum: String(row.checksum),
        appliedAt: new Date(Number(row.applied_at)),
      });
    }

    const wrangler = await this.driver
      .all(
        `SELECT name, applied_at FROM ${this.dialect.quote(wranglerMigrationsTable)} ORDER BY id`,
        [],
      )
      .catch(() => [] as Record<string, unknown>[]);
    for (const row of wrangler) {
      const id = String(row.name).replace(/\.sql$/, "");
      if (applied.has(id)) continue;
      applied.set(id, {
        id,
        checksum: null,
        appliedAt: new Date(String(row.applied_at)),
      });
    }
    return [...applied.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  async recordMigration(id: string, sum: string): Promise<void> {
    await this.ensureJournal();
    await this.driver.run(
      `INSERT INTO ${this.dialect.quote(migrationsTable)} (id, checksum, applied_at) VALUES (?, ?, ?)`,
      [id, sum, Date.now()],
    );
  }

  /**
   * Runs a function inside a transaction, or inside nothing at all when the
   * engine has none.
   *
   * The nesting counter keeps a callback that calls back into the adapter
   * from issuing a second `BEGIN`, which SQLite refuses.
   */
  async transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    if (!this.capabilities.transactions) {
      return fn(new SqlTx(nextTransactionId(), false, this.driver));
    }
    if (this.transactionDepth > 0) {
      return fn(new SqlTx(nextTransactionId(), true, this.driver));
    }
    if (this.driver.transaction) {
      return this.driver.transaction((driver) => fn(new SqlTx(nextTransactionId(), true, driver)));
    }

    this.transactionDepth += 1;
    await this.driver.exec(this.dialect.beginTransaction);
    try {
      const result = await fn(new SqlTx(nextTransactionId(), true, this.driver));
      await this.driver.exec("COMMIT");
      return result;
    } catch (error) {
      await this.driver.exec("ROLLBACK");
      throw error;
    } finally {
      this.transactionDepth -= 1;
    }
  }

  async query(tx: Tx, query: Query): Promise<Row[]> {
    const statement = this.compiler.compileQuery(query);
    const rows = await driverOf(tx, this.driver).all(statement.text, statement.values);
    if (query.count === true) {
      return [{ count: Number(rows[0]?.count ?? 0) }];
    }
    return rows.map((row) => this.compiler.decodeRow(query.table, row));
  }

  async mutate(tx: Tx, mutation: Mutation): Promise<MutationResult> {
    const statement = this.compiler.compileMutation(mutation);
    const driver = driverOf(tx, this.driver);
    const returning = statement.text.includes(" RETURNING ");

    try {
      if (returning) {
        const rows = await driver.all(statement.text, statement.values);
        return {
          rows: rows.map((row) => this.compiler.decodeRow(mutation.table, row)),
          count: rows.length,
        };
      }
      const result = await driver.run(statement.text, statement.values);
      return { rows: [], count: result.rowsAffected };
    } catch (error) {
      // A duplicate is the caller's mistake, not the engine's: the unique
      // index is the only check that cannot race, so its error is the answer.
      const violation = this.dialect.uniqueViolation(error);
      if (violation === null) throw error;
      throw uniqueConflict(
        mutation.table,
        violation,
        mutation.kind === "insert" ? mutation.values : undefined,
        error,
      );
    }
  }

  batch(statements: SqlStatement[]): Promise<BatchResult[]> {
    return this.driver.batch(statements);
  }

  compile(operation: Query | Mutation): SqlStatement {
    const statement =
      "kind" in operation
        ? this.compiler.compileMutation(operation)
        : this.compiler.compileQuery(operation);
    return { sql: statement.text, values: statement.values };
  }

  async close(): Promise<void> {
    await this.driver.close?.();
  }

  /**
   * Creates the journal.
   *
   * It cannot be part of a migration: `migrate` has to know what has already
   * run before it runs anything, so the table that answers that question
   * must predate the first migration.
   */
  private async ensureJournal(): Promise<void> {
    if (this.journalReady) return;
    await this.driver.exec(
      `CREATE TABLE IF NOT EXISTS ${this.dialect.quote(migrationsTable)} (
  "id" TEXT NOT NULL PRIMARY KEY,
  "checksum" TEXT NOT NULL,
  "applied_at" INTEGER NOT NULL
)`,
    );
    this.journalReady = true;
  }
}

function driverOf(tx: Tx, fallback: SqlDriver): SqlDriver {
  return tx instanceof SqlTx ? tx.driver : fallback;
}

let transactionCounter = 0;
function nextTransactionId(): string {
  transactionCounter += 1;
  return `tx_${transactionCounter}`;
}
