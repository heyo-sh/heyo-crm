import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { CrmConfigError } from "./errors";
import { checksum } from "./ids";
import type { DatabaseAdapter, MigrationArtifact } from "./types/database";

/**
 * `@heyo-sh/heyo-crm/migrations`: files in, journal out.
 *
 * There is no `generate` and no `push`. The system tables are hand-written
 * SQL in the repository, numbered and checksummed; a database is brought up
 * to date by applying what the journal has not seen, in order. A file that
 * was already applied is checked against its recorded checksum, so a
 * repository that edits one cannot be deployed twice.
 *
 * Models the administrator creates in the panel are rows, not DDL, which is
 * why this module never has to diff anything.
 */

export interface StoredMigration {
  id: string;
  file: string;
  artifact: MigrationArtifact;
  checksum: string;
}

/** The migrations directory: numbered `.sql` files, nothing else. */
export class MigrationStore {
  constructor(private readonly directory: string) {}

  async list(): Promise<StoredMigration[]> {
    let entries: string[];
    try {
      entries = await readdir(this.directory);
    } catch {
      return [];
    }

    const migrations: StoredMigration[] = [];
    for (const entry of entries.sort()) {
      const match = /^(\d{4}_[a-z0-9_]+)\.sql$/.exec(entry);
      if (!match) continue;
      const content = await readFile(join(this.directory, entry), "utf8");
      const id = match[1] as string;
      migrations.push({
        id,
        file: entry,
        checksum: checksum(content),
        artifact: { id, content },
      });
    }
    return migrations;
  }
}

export interface MigrateResult {
  applied: string[];
  alreadyApplied: number;
}

/** Applies every migration the journal has not seen yet, in order. */
export async function runMigrations(options: {
  adapter: DatabaseAdapter;
  store: MigrationStore;
}): Promise<MigrateResult> {
  const { adapter, store } = options;
  const [migrations, applied] = await Promise.all([store.list(), adapter.listAppliedMigrations()]);
  const journal = new Map(applied.map((entry) => [entry.id, entry]));

  const result: MigrateResult = { applied: [], alreadyApplied: 0 };
  for (const migration of migrations) {
    const record = journal.get(migration.id);
    if (record) {
      if (record.checksum !== null) assertUnchanged(migration, record.checksum);
      result.alreadyApplied += 1;
      continue;
    }
    await adapter.applyMigration(migration.artifact);
    await adapter.recordMigration(migration.id, migration.checksum);
    result.applied.push(migration.id);
  }
  return result;
}

export interface MigrationStatus {
  applied: string[];
  pending: string[];
  /** Files that changed after they were applied. */
  modified: string[];
}

/** Answers "is this database up to date, and is this repository?". */
export async function migrationStatus(options: {
  adapter: DatabaseAdapter;
  store: MigrationStore;
}): Promise<MigrationStatus> {
  const { adapter, store } = options;
  const [migrations, applied] = await Promise.all([store.list(), adapter.listAppliedMigrations()]);
  const journal = new Map(applied.map((entry) => [entry.id, entry]));

  const status: MigrationStatus = { applied: [], pending: [], modified: [] };
  for (const migration of migrations) {
    const record = journal.get(migration.id);
    if (!record) {
      status.pending.push(migration.id);
      continue;
    }
    status.applied.push(migration.id);
    if (record.checksum !== null && record.checksum !== migration.checksum) {
      status.modified.push(migration.id);
    }
  }
  return status;
}

/**
 * A migration that changed after it ran is not a migration any more.
 *
 * Editing an applied file silently puts every other environment on a
 * different schema from this one, and the mismatch surfaces weeks later as
 * a missing column. Refusing is the only safe answer.
 */
function assertUnchanged(migration: StoredMigration, recorded: string): void {
  if (migration.checksum === recorded) return;
  throw new CrmConfigError(
    migration.file,
    "was modified after it was applied; revert it and write a new migration instead",
  );
}
