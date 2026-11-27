import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sqlite } from "../src/db/sqlite";
import { CrmConfigError } from "../src/errors";
import { MigrationStore, migrationStatus, runMigrations } from "../src/migrations";
import { systemSchema } from "../src/schema/system";

describe("migrations", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "heyo-crm-migrations-"));
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  const adapter = () => {
    const built = sqlite(new Database(":memory:"));
    built.useSchema(systemSchema());
    return built;
  };

  test("lists only numbered .sql files, in order", async () => {
    await writeFile(
      join(directory, "0001_second.sql"),
      "-- 0001_second\nCREATE TABLE b (id TEXT);",
    );
    await writeFile(join(directory, "0000_first.sql"), "-- 0000_first\nCREATE TABLE a (id TEXT);");
    await writeFile(join(directory, "notes.md"), "ignored");
    await writeFile(join(directory, "0002_bad.json"), "{}");
    const store = new MigrationStore(directory);
    expect((await store.list()).map((entry) => entry.id)).toEqual(["0000_first", "0001_second"]);
  });

  test("applies pending files once and reports status", async () => {
    await writeFile(join(directory, "0000_first.sql"), "-- 0000_first\nCREATE TABLE a (id TEXT);");
    const store = new MigrationStore(directory);
    const db = adapter();

    expect(await runMigrations({ adapter: db, store })).toEqual({
      applied: ["0000_first"],
      alreadyApplied: 0,
    });
    expect(await runMigrations({ adapter: db, store })).toEqual({ applied: [], alreadyApplied: 1 });

    await writeFile(
      join(directory, "0001_second.sql"),
      "-- 0001_second\nCREATE TABLE b (id TEXT);",
    );
    expect(await migrationStatus({ adapter: db, store })).toEqual({
      applied: ["0000_first"],
      pending: ["0001_second"],
      modified: [],
    });
  });

  test("refuses a file edited after it was applied", async () => {
    const file = join(directory, "0000_first.sql");
    await writeFile(file, "-- 0000_first\nCREATE TABLE a (id TEXT);");
    const store = new MigrationStore(directory);
    const db = adapter();
    await runMigrations({ adapter: db, store });

    await writeFile(file, "-- 0000_first\nCREATE TABLE a (id TEXT, more TEXT);");
    expect((await migrationStatus({ adapter: db, store })).modified).toEqual(["0000_first"]);
    await expect(runMigrations({ adapter: db, store })).rejects.toBeInstanceOf(CrmConfigError);
  });

  test("does not re-run a file Wrangler already applied", async () => {
    await writeFile(join(directory, "0000_first.sql"), "-- 0000_first\nCREATE TABLE a (id TEXT);");
    const store = new MigrationStore(directory);
    const db = adapter();
    await db.batch([
      { sql: `CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT, applied_at TEXT)` },
      {
        sql: `INSERT INTO d1_migrations (name, applied_at) VALUES ('0000_first.sql', '2026-01-01')`,
      },
      { sql: `CREATE TABLE a (id TEXT)` },
    ]);
    expect(await runMigrations({ adapter: db, store })).toEqual({ applied: [], alreadyApplied: 1 });
  });
});
