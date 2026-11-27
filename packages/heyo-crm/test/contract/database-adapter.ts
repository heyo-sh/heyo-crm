import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { CrmError } from "../../src/errors";
import { and, eq, inList, inQuery, orderBy } from "../../src/query";
import { systemSchema } from "../../src/schema/system";
import type { DatabaseAdapter } from "../../src/types/database";

/**
 * What every adapter owes, as one suite.
 *
 * Run against `bun:sqlite` directly and against the D1 driver over a fake
 * binding, unmodified. If a change makes one adapter fail a case here, the
 * fix belongs in the adapter — a special case in the suite defeats the
 * reason it exists.
 */
export function databaseAdapterContract(
  name: string,
  create: () => Promise<DatabaseAdapter> | DatabaseAdapter,
): void {
  const migration = () =>
    readFile(join(import.meta.dirname, "../../migrations/0000_init.sql"), "utf8");

  const prepared = async (): Promise<DatabaseAdapter> => {
    const adapter = await create();
    adapter.useSchema(systemSchema());
    const directory = join(import.meta.dirname, "../../migrations");
    const files = (await Array.fromAsync(new Bun.Glob("*.sql").scan(directory))).sort();
    for (const file of files) {
      await adapter.applyMigration({
        id: file.replace(/\.sql$/, ""),
        content: await readFile(join(directory, file), "utf8"),
      });
    }
    return adapter;
  };

  describe(`database adapter contract: ${name}`, () => {
    test("applies the system migration and records it in the journal", async () => {
      const adapter = await prepared();
      expect((await migration()).startsWith("-- 0000_init")).toBe(true);
      await adapter.recordMigration("0000_init", "abc");
      const applied = await adapter.listAppliedMigrations();
      expect(applied.map((entry) => entry.id)).toEqual(["0000_init"]);
      expect(applied[0]?.checksum).toBe("abc");
      expect(applied[0]?.appliedAt).toBeInstanceOf(Date);
    });

    test("counts a migration Wrangler applied as applied, without a checksum", async () => {
      const adapter = await prepared();
      await adapter.batch([
        {
          sql: `CREATE TABLE "d1_migrations" ("id" INTEGER PRIMARY KEY, "name" TEXT, "applied_at" TEXT)`,
        },
        {
          sql: `INSERT INTO "d1_migrations" ("name", "applied_at") VALUES (?, ?)`,
          values: ["0000_init.sql", "2026-01-01 00:00:00"],
        },
      ]);
      const applied = await adapter.listAppliedMigrations();
      expect(applied).toEqual([{ id: "0000_init", checksum: null, appliedAt: expect.any(Date) }]);
    });

    test("round-trips every column type through the catalog", async () => {
      const adapter = await prepared();
      const now = new Date("2026-03-01T10:00:00.000Z");
      await adapter.transaction((tx) =>
        adapter.mutate(tx, {
          kind: "insert",
          table: "outbox",
          returning: false,
          values: {
            id: "obx_1",
            event_id: "evt_1",
            type: "client.assigned",
            payload: { clientId: "rec_1", owner: { id: "usr_1" } },
            previous: null,
            actor: { id: "usr_admin", source: "session" },
            subject_type: "client",
            subject_id: "rec_1",
            status: "pending",
            attempts: 0,
            available_at: now,
            processed_at: null,
            error: null,
            created_at: now,
          },
        }),
      );
      const [row] = await adapter.transaction((tx) =>
        adapter.query(tx, { table: "outbox", where: eq("id", "obx_1") }),
      );
      expect(row?.payload).toEqual({ clientId: "rec_1", owner: { id: "usr_1" } });
      expect(row?.actor).toEqual({ id: "usr_admin", source: "session" });
      expect(row?.available_at).toEqual(now);
      expect(row?.previous).toBeNull();
      expect(row?.attempts).toBe(0);

      // Booleans: `webhooks.active` is INTEGER on disk and a boolean here.
      await adapter.transaction((tx) =>
        adapter.mutate(tx, {
          kind: "insert",
          table: "webhooks",
          returning: false,
          values: {
            id: "whk_1",
            url: "https://example.com/hook",
            events: ["client.assigned"],
            secret_encrypted: "x",
            active: false,
            created_by: null,
            created_at: now,
            updated_at: now,
          },
        }),
      );
      const [webhook] = await adapter.transaction((tx) =>
        adapter.query(tx, { table: "webhooks", where: eq("active", false) }),
      );
      expect(webhook?.active).toBe(false);
      expect(webhook?.events).toEqual(["client.assigned"]);
    });

    test("filters, sorts, counts and pages", async () => {
      const adapter = await prepared();
      const base = Date.UTC(2026, 0, 1);
      await adapter.transaction(async (tx) => {
        for (const [index, email] of ["anna@x.pl", "bartek@x.pl", "celina@x.pl"].entries()) {
          await adapter.mutate(tx, {
            kind: "insert",
            table: "users",
            returning: false,
            values: {
              id: `usr_${index}`,
              email,
              name: null,
              role: index === 0 ? "admin" : "sales",
              status: "active",
              password_hash: null,
              last_login_at: null,
              created_at: new Date(base + index),
              updated_at: new Date(base + index),
            },
          });
        }
      });

      const sales = await adapter.transaction((tx) =>
        adapter.query(tx, {
          table: "users",
          where: and(eq("role", "sales"), eq("status", "active")),
          orderBy: [orderBy("created_at", "desc")],
        }),
      );
      expect(sales.map((row) => row.email)).toEqual(["celina@x.pl", "bartek@x.pl"]);

      const [count] = await adapter.transaction((tx) =>
        adapter.query(tx, {
          table: "users",
          where: inList("role", ["admin", "sales"]),
          count: true,
        }),
      );
      expect(count?.count).toBe(3);

      const page = await adapter.transaction((tx) =>
        adapter.query(tx, {
          table: "users",
          orderBy: [orderBy("created_at", "asc")],
          limit: 1,
          offset: 1,
        }),
      );
      expect(page.map((row) => row.email)).toEqual(["bartek@x.pl"]);
    });

    test("reports a unique violation as a 409 that names the field", async () => {
      const adapter = await prepared();
      const insert = (id: string) =>
        adapter.transaction((tx) =>
          adapter.mutate(tx, {
            kind: "insert",
            table: "users",
            returning: false,
            values: {
              id,
              email: "same@x.pl",
              name: null,
              role: "sales",
              status: "active",
              password_hash: null,
              last_login_at: null,
              created_at: new Date(),
              updated_at: new Date(),
            },
          }),
        );
      await insert("usr_a");
      const error = await insert("usr_b").catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(CrmError);
      expect((error as CrmError).status).toBe(409);
      expect((error as CrmError).code).toBe("conflict");
      expect((error as CrmError).details).toEqual({ fields: { email: "is already used" } });
    });

    test("refuses a column the catalog does not know", async () => {
      const adapter = await prepared();
      const error = await adapter
        .transaction((tx) => adapter.query(tx, { table: "users", where: eq("password", "x") }))
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(CrmError);
      expect((error as CrmError).code).toBe("unknown_column");
    });

    test("batch: every statement commits, or none does", async () => {
      const adapter = await prepared();
      const now = Date.now();
      const user = (id: string, email: string) => ({
        sql: `INSERT INTO "users" ("id", "email", "role", "status", "created_at", "updated_at") VALUES (?, ?, 'sales', 'active', ?, ?)`,
        values: [id, email, now, now],
      });

      // The second statement violates the unique email; the first must not
      // survive it. This is the property the allocation route is built on.
      const failed = await adapter
        .batch([user("usr_1", "a@x.pl"), user("usr_2", "a@x.pl")])
        .catch((caught: unknown) => caught);
      expect(failed).toBeInstanceOf(Error);

      const [count] = await adapter.transaction((tx) =>
        adapter.query(tx, { table: "users", count: true }),
      );
      expect(count?.count).toBe(0);

      const results = await adapter.batch([
        user("usr_1", "a@x.pl"),
        user("usr_2", "b@x.pl"),
        { sql: `SELECT "email" FROM "users" ORDER BY "email"` },
      ]);
      expect(results[0]?.rowsAffected).toBe(1);
      expect(results[2]?.rows.map((row) => row.email)).toEqual(["a@x.pl", "b@x.pl"]);
    });

    test("a long IN list is one JSON parameter, so D1's limit of 100 is never reached", async () => {
      const adapter = await prepared();
      const now = new Date();
      await adapter.transaction(async (tx) => {
        for (let index = 0; index < 30; index += 1) {
          await adapter.mutate(tx, {
            kind: "insert",
            table: "records",
            returning: false,
            values: {
              id: `rec_${index}`,
              model_id: "mdl_clients",
              data: { n: index },
              owner_id: null,
              external_id: null,
              lifecycle: null,
              lifecycle_at: null,
              source: "cli",
              version: 1,
              archived_at: null,
              created_at: now,
              updated_at: now,
            },
          });
        }
      });
      const ids = Array.from({ length: 250 }, (_, index) => `rec_${index}`);
      const compiled = adapter.compile({ table: "records", where: inList("id", ids) });
      expect(compiled.sql).toContain("json_each");
      expect(compiled.values?.length).toBe(1);
      const rows = await adapter.transaction((tx) =>
        adapter.query(tx, {
          table: "records",
          where: inList("id", ids),
          orderBy: [orderBy("id", "asc")],
        }),
      );
      expect(rows.length).toBe(30);
      const excluded = await adapter.transaction((tx) =>
        adapter.query(tx, {
          table: "records",
          where: { kind: "compare", path: "id", operator: "nin", value: ids.slice(0, 20) },
          count: true,
        }),
      );
      expect(excluded[0]?.count).toBe(10);
      // Short lists stay inline, which keeps a logged statement readable.
      expect(adapter.compile({ table: "records", where: inList("id", ["a", "b"]) }).sql).toContain(
        "IN (?, ?)",
      );
    });

    test("a subquery is `IN (SELECT …)` with its values bound in order among the outer ones", async () => {
      const adapter = await prepared();
      const now = new Date();
      await adapter.transaction(async (tx) => {
        for (const id of ["rec_a", "rec_b", "rec_c"]) {
          await adapter.mutate(tx, {
            kind: "insert",
            table: "records",
            returning: false,
            values: {
              id,
              model_id: "mdl_clients",
              data: {},
              owner_id: null,
              external_id: null,
              lifecycle: null,
              lifecycle_at: null,
              source: "cli",
              version: 1,
              archived_at: null,
              created_at: now,
              updated_at: now,
            },
          });
        }
        await adapter.mutate(tx, {
          kind: "insert",
          table: "imports",
          returning: false,
          values: {
            id: "imp_1",
            model_id: "mdl_clients",
            file_name: "a.csv",
            file_size: 1,
            delimiter: ",",
            schema_revision: 1,
            created_at: now,
            updated_at: now,
          },
        });
        for (const [index, id] of ["rec_a", "rec_c"].entries()) {
          await adapter.mutate(tx, {
            kind: "insert",
            table: "import_rows",
            returning: false,
            values: {
              import_id: "imp_1",
              row_number: index + 1,
              status: "created",
              record_id: id,
              created_at: now,
            },
          });
        }
      });
      const members = inQuery("id", {
        table: "import_rows",
        select: ["record_id"],
        where: eq("import_id", "imp_1"),
      });
      const compiled = adapter.compile({
        table: "records",
        where: and(eq("model_id", "mdl_clients"), members, eq("source", "cli")),
      });
      expect(compiled.sql).toContain(
        '"id" IN (SELECT "record_id" FROM "import_rows" WHERE "import_id" = ?)',
      );
      expect(compiled.values).toEqual(["mdl_clients", "imp_1", "cli"]);
      const rows = await adapter.transaction((tx) =>
        adapter.query(tx, { table: "records", where: members, orderBy: [orderBy("id", "asc")] }),
      );
      expect(rows.map((row) => row.id)).toEqual(["rec_a", "rec_c"]);
      const outside = await adapter.transaction((tx) =>
        adapter.query(tx, {
          table: "records",
          where: inQuery(
            "id",
            { table: "import_rows", select: ["record_id"], where: eq("import_id", "imp_1") },
            true,
          ),
        }),
      );
      expect(outside.map((row) => row.id)).toEqual(["rec_b"]);
    });

    test("compile hands a mutation to batch() with the same encoding mutate() uses", async () => {
      const adapter = await prepared();
      const now = new Date("2026-03-01T10:00:00.000Z");
      const statement = adapter.compile({
        kind: "insert",
        table: "webhooks",
        returning: false,
        values: {
          id: "whk_c",
          url: "https://example.com",
          events: ["client.assigned"],
          secret_encrypted: "x",
          active: true,
          created_by: null,
          created_at: now,
          updated_at: now,
        },
      });
      expect(statement.sql.startsWith("INSERT INTO")).toBe(true);
      await adapter.batch([statement]);
      const [row] = await adapter.transaction((tx) =>
        adapter.query(tx, { table: "webhooks", where: eq("id", "whk_c") }),
      );
      expect(row?.events).toEqual(["client.assigned"]);
      expect(row?.active).toBe(true);
      expect(row?.created_at).toEqual(now);
    });

    test("batch: a CHECK constraint rolls back the whole batch", async () => {
      const adapter = await prepared();
      const now = Date.now();
      // `changes()` sees the previous statement in the same batch: the shape
      // the allocation uses, where the second statement asserts how many
      // rows the first one touched.
      const error = await adapter
        .batch([
          {
            sql: `CREATE TABLE "probe" ("id" TEXT PRIMARY KEY, "requested" INTEGER NOT NULL, "assigned" INTEGER NOT NULL, CHECK ("assigned" = "requested"))`,
          },
          {
            sql: `INSERT INTO "users" ("id", "email", "role", "status", "created_at", "updated_at") VALUES ('usr_1', 'a@x.pl', 'sales', 'active', ?, ?)`,
            values: [now, now],
          },
          {
            sql: `UPDATE "users" SET "name" = 'Anna' WHERE "id" IN (SELECT "id" FROM "users" WHERE "name" IS NULL LIMIT 3)`,
          },
          {
            sql: `INSERT INTO "probe" ("id", "requested", "assigned") VALUES ('b1', 3, changes())`,
          },
        ])
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect(String((error as Error).message)).toMatch(/CHECK constraint failed/);

      const [count] = await adapter.transaction((tx) =>
        adapter.query(tx, { table: "users", count: true }),
      );
      expect(count?.count).toBe(0);
    });
  });
}
