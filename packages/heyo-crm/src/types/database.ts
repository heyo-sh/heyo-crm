import type { Mutation, MutationResult, Query, Row, Tx } from "./query";
import type { SchemaCatalogSnapshot } from "./schema";

/**
 * What an engine can and cannot do, stated rather than hidden.
 *
 * A `false` here must have a designed answer in the engine, not a runtime
 * surprise. D1 declares `transactions: false` and `batch: true`: the outbox
 * takes the compensating path for ordinary writes, and the operations that
 * need "all or nothing" — allocation above all — go through `batch()`.
 */
export interface DatabaseCapabilities {
  /** Interactive `BEGIN … COMMIT` across several awaited statements. */
  transactions: boolean;
  /**
   * `batch()`: a list of statements executed as one transaction, rolled back
   * in full when any statement fails. D1's only atomic primitive.
   */
  batch: boolean;
}

/** A migration that has been applied, as recorded in the journal table. */
export interface AppliedMigration {
  id: string;
  appliedAt: Date;
  /**
   * Hash of the file, so an edited migration is detected, not replayed.
   *
   * `null` when the row came from Wrangler's own journal (`d1_migrations`):
   * `wrangler d1 migrations apply --remote` records names only, and a
   * migration it applied must count as applied here without being re-run.
   */
  checksum: string | null;
}

/** One SQL statement with its bound values, as `batch()` takes them. */
export interface SqlStatement {
  sql: string;
  values?: unknown[];
}

export interface BatchResult {
  rowsAffected: number;
  rows: Record<string, unknown>[];
}

/** A rendered migration: the file as it sits in the repository. */
export interface MigrationArtifact {
  id: string;
  content: string;
}

export interface DatabaseAdapter {
  /** `sqlite` or `d1`. Printed by `crm.inspect()`. */
  readonly id: string;
  readonly capabilities: DatabaseCapabilities;

  /**
   * Tells the adapter what the rows look like.
   *
   * A timestamp is epoch milliseconds on disk and a `Date` in the engine; a
   * boolean is `0`/`1`; JSON is text. The adapter needs the column types to
   * translate in both directions, and the engine hands them over once, right
   * after building the adapter.
   */
  useSchema(schema: SchemaCatalogSnapshot): void;

  /** Applies a migration file. The CLI never constructs SQL itself. */
  applyMigration(artifact: MigrationArtifact): Promise<void>;

  /** Journal access, so `migrate` and `status` share one source of truth. */
  listAppliedMigrations(): Promise<AppliedMigration[]>;
  recordMigration(id: string, checksum: string): Promise<void>;

  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  query(tx: Tx, query: Query): Promise<Row[]>;
  mutate(tx: Tx, mutation: Mutation): Promise<MutationResult>;

  /**
   * Several statements, one commit.
   *
   * The one place the CRM leaves Heyo CMS's adapter contract. "Exactly N
   * clients or none" cannot be built from compensating writes, and D1 has no
   * interactive transaction to build it from either; what it has is this.
   * The statements are raw SQL on purpose — the allocation statement uses a
   * correlated `UPDATE … WHERE id IN (SELECT … LIMIT ?)` and a `CHECK`
   * constraint that the query AST was never meant to express.
   */
  batch(statements: SqlStatement[]): Promise<BatchResult[]>;

  /**
   * A query or mutation as the statement `batch()` would run.
   *
   * Not in Heyo CMS either. The record engine writes a record, its typed
   * values, its relations and the outbox row in one `batch()`; building
   * those statements by hand would mean a second encoder for timestamps,
   * booleans and JSON beside the one the compiler already is. This hands
   * the compiler's output to the caller instead, values bound and
   * identifiers checked against the catalog, so a batch is written in the
   * same AST as an ordinary write.
   */
  compile(operation: Query | Mutation): SqlStatement;

  /** Releases the connection. Long-running servers never call it. */
  close?(): Promise<void>;
}

/**
 * How a database is configured in `heyoCrm({ database })`.
 *
 * Adapters are built lazily: a D1 binding only exists inside a request, so
 * constructing the adapter while the config module is being imported would
 * turn a missing binding into an unhandled module error.
 */
export type DatabaseAdapterFactory = () => DatabaseAdapter | Promise<DatabaseAdapter>;

export type DatabaseConfig = DatabaseAdapter | DatabaseAdapterFactory;
