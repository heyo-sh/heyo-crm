import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { splitStatements } from "../src/db/sql/driver";
import { sqliteStorageClass, systemTables } from "../src/schema/system";

/**
 * The SQL is the source of truth and the TypeScript catalog mirrors it.
 *
 * Neither generates the other, so this is the guard: apply every migration
 * to an empty SQLite, read the tables back, and check that each table and
 * column the catalog names exists with the storage class its type implies
 * — and that nothing exists the catalog forgot. A column added to the SQL
 * without a catalog entry would come back undecoded (a timestamp as a
 * number); a catalog entry without a column would fail on first insert.
 */
describe("the system schema", () => {
  const database = new Database(":memory:");

  test("applies cleanly from an empty database", async () => {
    const directory = join(import.meta.dirname, "../migrations");
    const files = (await Array.fromAsync(new Bun.Glob("*.sql").scan(directory))).sort();
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const sql = await readFile(join(directory, file), "utf8");
      expect(sql.startsWith(`-- ${file.replace(/\.sql$/, "")}\n`)).toBe(true);
      for (const statement of splitStatements(sql)) database.exec(statement);
    }
  });

  test("matches the catalog, table by table and column by column", () => {
    const live = new Map<string, Map<string, string>>();
    const tables = database
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
      .all() as { name: string }[];
    for (const { name } of tables) {
      const columns = database.prepare(`PRAGMA table_info("${name}")`).all() as {
        name: string;
        type: string;
      }[];
      live.set(name, new Map(columns.map((column) => [column.name, column.type.toUpperCase()])));
    }

    const catalog = systemTables();
    expect([...live.keys()].sort()).toEqual(catalog.map((table) => table.name).sort());

    for (const table of catalog) {
      const columns = live.get(table.name);
      expect(columns, table.name).toBeDefined();
      expect([...(columns?.keys() ?? [])].sort(), table.name).toEqual(
        Object.keys(table.columns).sort(),
      );
      for (const [column, type] of Object.entries(table.columns)) {
        expect(columns?.get(column), `${table.name}.${column}`).toBe(sqliteStorageClass[type]);
      }
    }
  });

  test("names indexes so a constraint error can be mapped to its field", () => {
    const indexes = database
      .prepare(
        `SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'`,
      )
      .all() as { name: string; tbl_name: string }[];
    for (const index of indexes) {
      expect(index.name, index.name).toMatch(
        new RegExp(`^(uniq|idx)_${index.tbl_name}_[a-z0-9_]+$`),
      );
    }
  });
});
