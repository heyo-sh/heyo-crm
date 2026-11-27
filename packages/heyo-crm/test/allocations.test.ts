import { beforeAll, describe, expect, test } from "bun:test";

import type { Actor } from "../src/types/actor";
import type { AllocationBatch, AllocationResult, SalesOverview } from "../src/types/allocations";
import type { ModelDefinition } from "../src/types/models";
import { body, createHarness, jsonRequest, users, type Harness } from "./support";

/**
 * Allocation: exactly N or nothing.
 *
 * Run twice, on SQLite and on the fake D1 binding — the second has no
 * interactive transaction and refuses a statement with more than a hundred
 * bound parameters, which is the engine the atomicity argument is about. The
 * scenarios are the acceptance list's: 250 → 100 / 100 / 50, a short pool, a
 * filter, two batches at once, the same key twice, release and reassignment,
 * and the sales overview agreeing with the database.
 */
for (const driver of ["sqlite", "d1"] as const) {
  describe(`allocation on ${driver}`, () => suite(driver));
}

function suite(driver: "sqlite" | "d1") {
  let h: Harness;
  let clients: ModelDefinition;
  const admin = () => h.actor(users.admin.id);
  const anna = () => h.actor(users.anna.id);
  const bartek = () => h.actor(users.bartek.id);
  const apiKey: Actor = { id: "key_saas", source: "api-key", role: null, permissions: ["*"] };

  /** The 250 pool ids, oldest first. Odd indexes are company "B". */
  const pool: string[] = [];
  const n = (sql: string, ...values: unknown[]) =>
    Number((h.database.prepare(sql).get(...(values as never[])) as { n: number }).n);
  const owned = (userId: string | null) =>
    userId === null
      ? n(
          "SELECT COUNT(*) AS n FROM records WHERE model_id = 'mdl_clients' AND owner_id IS NULL AND archived_at IS NULL",
        )
      : n("SELECT COUNT(*) AS n FROM records WHERE owner_id = ? AND archived_at IS NULL", userId);
  const idsOf = (userId: string) =>
    (
      h.database
        .prepare("SELECT id FROM records WHERE owner_id = ? ORDER BY created_at, id")
        .all(userId) as { id: string }[]
    ).map((row) => row.id);
  const snapshot = () => ({
    pool: owned(null),
    anna: owned(users.anna.id),
    bartek: owned(users.bartek.id),
    batches: n("SELECT COUNT(*) AS n FROM allocation_batches"),
    items: n("SELECT COUNT(*) AS n FROM allocation_items"),
    timeline: n("SELECT COUNT(*) AS n FROM timeline"),
    outbox: n("SELECT COUNT(*) AS n FROM outbox"),
    audit: n("SELECT COUNT(*) AS n FROM audit_events WHERE action LIKE 'allocation.%'"),
  });

  beforeAll(async () => {
    h = await createHarness({}, { driver });
    clients = (await h.crm.models.get("clients")) as ModelDefinition;
    // Straight into the table: 250 creates through the engine are tested
    // elsewhere, and what matters here is a pool with a known order.
    const base = Date.UTC(2026, 0, 1);
    const insert = h.database.prepare(
      `INSERT INTO records (id, model_id, data, owner_id, lifecycle, lifecycle_at, source, version, created_at, updated_at) VALUES (?, 'mdl_clients', ?, NULL, 'lead', ?, 'import', 1, ?, ?)`,
    );
    for (let index = 0; index < 250; index += 1) {
      const id = `rec_pool${String(index).padStart(4, "0")}`;
      insert.run(
        id,
        JSON.stringify({
          name: `Pool ${index}`,
          email: `pool${index}@example.test`,
          company: index % 2 ? "B" : "A",
          status: "new",
        }),
        base,
        base + index * 1000,
        base + index * 1000,
      );
      pool.push(id);
    }
    // "Targi 2026": an import that made the first 120 of them. The scope
    // reads its row results, so that is all an import has to leave behind.
    h.database.run(
      `INSERT INTO imports (id, model_id, file_name, file_size, delimiter, schema_revision, status, created_at, updated_at) VALUES ('imp_targi', 'mdl_clients', 'targi-2026.csv', 1, ',', 1, 'completed', ?, ?)`,
      [base, base],
    );
    const row = h.database.prepare(
      `INSERT INTO import_rows (import_id, row_number, status, record_id, created_at) VALUES ('imp_targi', ?, ?, ?, ?)`,
    );
    for (const [index, id] of pool.slice(0, 120).entries()) row.run(index + 1, "created", id, base);
    // A row the import only matched is not one of its records.
    row.run(121, "skipped", pool[200] as string, base);
  });

  describe("the request", () => {
    test("is refused with a sentence when it cannot be an allocation, and nothing is written", async () => {
      const before = snapshot();
      const cases: [Record<string, unknown>, RegExp][] = [
        [{ kind: "give", to: users.anna.id, count: 10 }, /assign, reassign or release/],
        [{ kind: "assign", count: 10 }, /"to" names the recipient/],
        [{ kind: "assign", to: users.anna.id }, /Say how many/],
        [{ kind: "assign", to: users.anna.id, count: 0 }, /from 1 to 1000/],
        [{ kind: "assign", to: users.anna.id, count: -5 }, /from 1 to 1000/],
        [{ kind: "assign", to: users.anna.id, count: 2.5 }, /from 1 to 1000/],
        [{ kind: "assign", to: users.anna.id, count: 1001 }, /from 1 to 1000/],
        [{ kind: "assign", to: users.anna.id, from: users.bartek.id, count: 1 }, /Use reassign/],
        [
          { kind: "release", to: users.anna.id, from: users.bartek.id, count: 1 },
          /does not apply to a release/,
        ],
        [{ kind: "release", count: 1 }, /"from" names the current owner/],
        [{ kind: "reassign", to: users.anna.id, from: users.anna.id, count: 1 }, /same person/],
        [{ kind: "assign", to: users.anna.id, count: 1, ids: [pool[0]] }, /not both/],
        [{ kind: "assign", to: users.anna.id, ids: [] }, /names no record/],
        [
          { kind: "assign", to: users.anna.id, count: 1, scope: { owner: "none" } },
          /decided by the operation/,
        ],
        [
          { kind: "assign", to: users.anna.id, count: 1, scope: { archived: "all" } },
          /decided by the operation/,
        ],
        [
          { kind: "assign", to: users.anna.id, count: 1, scope: { limit: 5 } },
          /not a table parameter/,
        ],
        [{ kind: "assign", to: "usr_ghost", count: 1 }, /"to" is not a user/],
        [{ kind: "release", from: "usr_ghost", count: 1 }, /"from" is not a user/],
        [{ kind: "assign", to: users.anna.id, count: 1, idempotencyKey: "" }, /idempotencyKey/],
      ];
      for (const [input, message] of cases) {
        const error = await h.crm.allocations
          .run(admin(), input as never)
          .catch((cause: unknown) => cause);
        expect(error, JSON.stringify(input)).toMatchObject({
          status: 422,
          message: expect.stringMatching(message),
        });
      }
      // A recipient who cannot sign in cannot receive clients.
      h.database.run("UPDATE users SET status = 'disabled' WHERE id = ?", [users.bartek.id]);
      await expect(
        h.crm.allocations.run(admin(), { kind: "assign", to: users.bartek.id, count: 1 }),
      ).rejects.toMatchObject({ status: 409, code: "recipient_inactive" });
      h.database.run("UPDATE users SET status = 'active' WHERE id = ?", [users.bartek.id]);
      expect(snapshot()).toEqual(before);
    });

    test("is an administrator's with a session: a salesperson and an API key are refused before a row is read", async () => {
      await expect(
        h.crm.allocations.run(anna(), { kind: "assign", to: users.anna.id, count: 1 }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        h.crm.allocations.preview(anna(), { kind: "assign", to: users.anna.id, count: 1 }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(h.crm.allocations.list(anna())).rejects.toMatchObject({ status: 403 });
      await expect(
        h.crm.allocations.run(apiKey, { kind: "assign", to: users.anna.id, count: 1 }),
      ).rejects.toMatchObject({ status: 403, message: expect.stringContaining("API key") });
      const session = await h.as(users.anna.id);
      expect(
        (
          await h.call(
            "/api/heyo-crm/allocations",
            jsonRequest("POST", { kind: "assign", to: users.anna.id, count: 1 }, session),
          )
        ).status,
      ).toBe(403);
      expect((await h.call("/api/heyo-crm/allocations", session)).status).toBe(403);
      expect(owned(users.anna.id)).toBe(0);
    });
  });

  describe("the preview", () => {
    test("counts the eligible records in the scope and reserves nothing", async () => {
      const before = snapshot();
      const whole = await h.crm.allocations.preview(admin(), {
        kind: "assign",
        to: users.anna.id,
        count: 100,
      });
      expect(whole).toEqual({
        available: 250,
        requested: 100,
        limit: 1000,
        to: { id: users.anna.id, name: "Anna", email: users.anna.email },
        from: null,
      });
      const imported = await h.crm.allocations.preview(admin(), {
        kind: "assign",
        to: users.anna.id,
        count: 100,
        scope: { import: "imp_targi" },
      });
      expect(imported.available).toBe(120);
      const filtered = await h.crm.allocations.preview(admin(), {
        kind: "assign",
        to: users.anna.id,
        count: 100,
        scope: { import: "imp_targi", filter: [{ field: "company", op: "eq", value: "B" }] },
      });
      expect(filtered.available).toBe(60);
      const named = await h.crm.allocations.preview(admin(), {
        kind: "assign",
        to: users.anna.id,
        ids: pool.slice(0, 7),
      });
      expect(named).toMatchObject({ available: 7, requested: 7 });
      const nobodys = await h.crm.allocations.preview(admin(), {
        kind: "release",
        from: users.anna.id,
        count: 5,
      });
      expect(nobodys).toMatchObject({ available: 0, from: { id: users.anna.id } });
      expect(snapshot()).toEqual(before);
    });
  });

  describe("the batch", () => {
    let fromFilter: AllocationBatch;

    test("a filter selects from the whole result, oldest first, and only from it", async () => {
      // "The pool ∩ Targi 2026 ∩ company B": the sixty odd-indexed of the first 120.
      const result = await h.crm.allocations.run(admin(), {
        kind: "assign",
        to: users.anna.id,
        count: 20,
        scope: { import: "imp_targi", filter: [{ field: "company", op: "eq", value: "B" }] },
        idempotencyKey: "filter-20",
      });
      fromFilter = result.batch;
      expect(result.replayed).toBe(false);
      expect(fromFilter).toMatchObject({
        kind: "assign",
        requested: 20,
        assigned: 20,
        to: { id: users.anna.id, name: "Anna" },
        from: null,
        createdBy: { id: users.admin.id, name: "Owner" },
        idempotencyKey: "filter-20",
        scope: {
          kind: "query",
          count: 20,
          import: "imp_targi",
          filter: [{ field: "company", op: "eq", value: "B" }],
        },
      });
      expect(fromFilter.items).toHaveLength(20);
      // Exactly the twenty oldest odd ones: rec_pool0001, 0003, …, 0039.
      const expected = pool.filter((_, index) => index % 2 === 1).slice(0, 20);
      expect(idsOf(users.anna.id)).toEqual(expected);
      expect(fromFilter.items?.map((item) => item.recordId).sort()).toEqual([...expected].sort());
      expect(fromFilter.items?.every((item) => item.previousOwnerId === null)).toBe(true);
      expect(owned(null)).toBe(230);
    });

    test("writes the owner, the batch, the items, a timeline line and an outbox event per record, and the audit line, as one commit", async () => {
      const id = pool[1] as string;
      const record = h.database
        .prepare("SELECT owner_id, allocation_batch_id, version FROM records WHERE id = ?")
        .get(id);
      expect(record).toEqual({
        owner_id: users.anna.id,
        allocation_batch_id: fromFilter.id,
        version: 2,
      });
      expect(
        n("SELECT COUNT(*) AS n FROM allocation_items WHERE batch_id = ?", fromFilter.id),
      ).toBe(20);
      expect(n("SELECT COUNT(*) AS n FROM timeline WHERE type = 'assigned'")).toBe(20);
      expect(n("SELECT COUNT(*) AS n FROM outbox WHERE type = 'client.assigned'")).toBe(20);
      expect(
        n("SELECT COUNT(DISTINCT event_id) AS n FROM outbox WHERE type = 'client.assigned'"),
      ).toBe(20);
      expect(n("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'allocation.assign'")).toBe(
        1,
      );

      const event = h.database
        .prepare(
          "SELECT payload, previous, actor, subject_type, subject_id, status FROM outbox WHERE subject_id = ? AND type = 'client.assigned'",
        )
        .get(id) as Record<string, string>;
      expect(JSON.parse(event.payload as string)).toEqual({
        id,
        model: "clients",
        owner_id: users.anna.id,
        previous_owner_id: null,
        batch_id: fromFilter.id,
      });
      expect(JSON.parse(event.previous as string)).toEqual({ owner_id: null });
      expect(JSON.parse(event.actor as string)).toEqual({ id: users.admin.id, source: "session" });
      expect(event).toMatchObject({ subject_type: "client", subject_id: id, status: "pending" });

      // The timeline line, as Anna reads it; Bartek cannot read it at all.
      const entries = await h.crm.records.timeline(anna(), clients, id);
      expect(entries?.[0]).toMatchObject({
        type: "assigned",
        data: { batch_id: fromFilter.id, owner_id: users.anna.id, previous_owner_id: null },
        actor: { id: users.admin.id, name: "Owner" },
      });
      expect(await h.crm.records.timeline(bartek(), clients, id)).toBeNull();

      // The outbox delivers them as events a subscriber sees once each.
      const seen: string[] = [];
      const off = h.crm.on("client.assigned", (event) => {
        seen.push(String(event.data.id));
      });
      expect(await h.crm.drainEvents(100)).toBe(20);
      off();
      expect(seen.sort()).toEqual(idsOf(users.anna.id).sort());

      // A form open on one of these rows is refused on save: the owner moved.
      await expect(
        h.crm.records.update(
          admin(),
          clients,
          id,
          { data: { company: "C" }, version: 1 },
          { source: "panel" },
        ),
      ).rejects.toMatchObject({ status: 409, code: "version_conflict" });
    });

    test("release returns exactly the named records to the pool, with the previous owner on the items and the event", async () => {
      const mine = idsOf(users.anna.id);
      const result = await h.crm.allocations.run(admin(), {
        kind: "release",
        from: users.anna.id,
        ids: mine,
      });
      expect(result.batch).toMatchObject({
        kind: "release",
        requested: 20,
        assigned: 20,
        to: null,
        from: { id: users.anna.id },
        scope: { kind: "ids" },
      });
      expect(result.batch.items?.every((item) => item.previousOwnerId === users.anna.id)).toBe(
        true,
      );
      expect(owned(users.anna.id)).toBe(0);
      expect(owned(null)).toBe(250);
      expect(n("SELECT COUNT(*) AS n FROM outbox WHERE type = 'client.unassigned'")).toBe(20);
      const event = h.database
        .prepare(
          "SELECT payload, previous FROM outbox WHERE subject_id = ? AND type = 'client.unassigned'",
        )
        .get(mine[0] as string) as Record<string, string>;
      expect(JSON.parse(event.payload as string)).toMatchObject({
        owner_id: null,
        previous_owner_id: users.anna.id,
      });
      expect(JSON.parse(event.previous as string)).toEqual({ owner_id: users.anna.id });
      expect(
        (await h.crm.records.timeline(admin(), clients, mine[0] as string))?.map(
          (entry) => entry.type,
        ),
      ).toEqual(["unassigned", "assigned"]);
      // The record's column names its latest batch; the history keeps both.
      expect(
        h.database
          .prepare("SELECT allocation_batch_id FROM records WHERE id = ?")
          .get(mine[0] as string),
      ).toEqual({ allocation_batch_id: result.batch.id });
      expect(
        n("SELECT COUNT(*) AS n FROM allocation_items WHERE record_id = ?", mine[0] as string),
      ).toBe(2);
    });

    test("250 → Anna 100, Bartek 100, 50 in the pool; the two sets are disjoint and each is the oldest of what was left", async () => {
      const toAnna = await h.crm.allocations.run(admin(), {
        kind: "assign",
        to: users.anna.id,
        count: 100,
        idempotencyKey: "anna-100",
      });
      expect(toAnna.batch).toMatchObject({ requested: 100, assigned: 100 });
      expect(owned(users.anna.id)).toBe(100);
      expect(owned(users.bartek.id)).toBe(0);
      expect(owned(null)).toBe(150);
      expect(idsOf(users.anna.id)).toEqual(pool.slice(0, 100));

      const toBartek = await h.crm.allocations.run(admin(), {
        kind: "assign",
        to: users.bartek.id,
        count: 100,
        idempotencyKey: "bartek-100",
      });
      expect(toBartek.batch.assigned).toBe(100);
      expect(idsOf(users.bartek.id)).toEqual(pool.slice(100, 200));
      expect(owned(null)).toBe(50);

      // Through the access rule: each sees exactly their own hundred.
      expect((await h.crm.records.list(anna(), clients, { count: true })).total).toBe(100);
      expect((await h.crm.records.list(bartek(), clients, { count: true })).total).toBe(100);
      expect(
        (await h.crm.records.list(admin(), clients, { owner: "none", count: true })).total,
      ).toBe(50);
      // And the batch is a filter of its own.
      expect(
        (await h.crm.records.list(admin(), clients, { batch: toAnna.batch.id, count: true })).total,
      ).toBe(100);
      await expect(
        h.crm.records.list(anna(), clients, { batch: toAnna.batch.id }),
      ).rejects.toMatchObject({ status: 403 });
      expect(n("SELECT COUNT(*) AS n FROM outbox WHERE type = 'client.assigned'")).toBe(220);
    });

    test("fewer than asked is a 409 and nothing: no owner, no batch, no line, no event", async () => {
      const before = snapshot();
      const error = await h.crm.allocations
        .run(admin(), {
          kind: "assign",
          to: users.anna.id,
          count: 100,
          idempotencyKey: "short-100",
        })
        .catch((cause: unknown) => cause);
      expect(error).toMatchObject({
        status: 409,
        code: "allocation_short",
        details: { requested: 100, available: 50 },
        message: expect.stringContaining("Only 50 of the 100"),
      });
      expect(snapshot()).toEqual(before);
      // The key was never used: the same key may try again with a number that fits.
      const fits = await h.crm.allocations.run(admin(), {
        kind: "assign",
        to: users.anna.id,
        count: 1,
        idempotencyKey: "short-100",
      });
      expect(fits.replayed).toBe(false);
      await h.crm.allocations.run(admin(), {
        kind: "release",
        from: users.anna.id,
        ids: [fits.batch.items?.[0]?.recordId as string],
      });
      expect(owned(null)).toBe(50);
    });

    test("named ids: every one has to be eligible, or the whole batch is refused", async () => {
      const before = snapshot();
      // Four of the pool and one of Bartek's: "1 of the 5 … no longer in the pool".
      const mixed = [...pool.slice(200, 204), pool[150] as string];
      const error = await h.crm.allocations
        .run(admin(), { kind: "assign", to: users.anna.id, ids: mixed })
        .catch((cause: unknown) => cause);
      expect(error).toMatchObject({
        status: 409,
        code: "allocation_short",
        details: { requested: 5, available: 4 },
        message: expect.stringContaining("1 of the 5 selected"),
      });
      expect(snapshot()).toEqual(before);
      // Duplicated ids count once.
      const twice = await h.crm.allocations.run(admin(), {
        kind: "assign",
        to: users.anna.id,
        ids: [pool[200] as string, pool[200] as string, pool[201] as string],
      });
      expect(twice.batch.requested).toBe(2);
      await h.crm.allocations.run(admin(), {
        kind: "release",
        from: users.anna.id,
        ids: [pool[200] as string, pool[201] as string],
      });
      expect(owned(null)).toBe(50);
    });

    test("the same key again answers the first batch and writes nothing; the same key with another request is a conflict", async () => {
      const before = snapshot();
      const again = await h.crm.allocations.run(admin(), {
        kind: "assign",
        to: users.anna.id,
        count: 100,
        idempotencyKey: "anna-100",
      });
      expect(again.replayed).toBe(true);
      expect(again.batch.id).toBe(
        (await h.crm.allocations.list(admin())).batches.find(
          (batch) => batch.idempotencyKey === "anna-100",
        )?.id as string,
      );
      expect(again.batch.items).toHaveLength(100);
      expect(snapshot()).toEqual(before);

      await expect(
        h.crm.allocations.run(admin(), {
          kind: "assign",
          to: users.bartek.id,
          count: 100,
          idempotencyKey: "anna-100",
        }),
      ).rejects.toMatchObject({ status: 409, code: "idempotency_conflict" });
      await expect(
        h.crm.allocations.run(admin(), {
          kind: "assign",
          to: users.anna.id,
          count: 99,
          idempotencyKey: "anna-100",
        }),
      ).rejects.toMatchObject({ status: 409, code: "idempotency_conflict" });
      expect(snapshot()).toEqual(before);
    });

    test("two batches at once on a pool that fits both: both succeed with disjoint sets; on one that fits one: exactly one succeeds", async () => {
      // 50 in the pool: 20 and 20 fit; 30 and 30 do not.
      const both = await Promise.allSettled([
        h.crm.allocations.run(admin(), {
          kind: "assign",
          to: users.anna.id,
          count: 20,
          idempotencyKey: "race-a",
        }),
        h.crm.allocations.run(admin(), {
          kind: "assign",
          to: users.bartek.id,
          count: 20,
          idempotencyKey: "race-b",
        }),
      ]);
      expect(both.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
      const [a, b] = both as [
        PromiseFulfilledResult<AllocationResult>,
        PromiseFulfilledResult<AllocationResult>,
      ];
      const aIds = new Set(a.value.batch.items?.map((item) => item.recordId));
      expect(b.value.batch.items?.some((item) => aIds.has(item.recordId))).toBe(false);
      expect(owned(null)).toBe(10);
      expect(owned(users.anna.id)).toBe(120);
      expect(owned(users.bartek.id)).toBe(120);

      const contested = await Promise.allSettled([
        h.crm.allocations.run(admin(), {
          kind: "assign",
          to: users.anna.id,
          count: 8,
          idempotencyKey: "race-c",
        }),
        h.crm.allocations.run(admin(), {
          kind: "assign",
          to: users.bartek.id,
          count: 8,
          idempotencyKey: "race-d",
        }),
      ]);
      expect(contested.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
      const lost = contested.find(
        (result) => result.status === "rejected",
      ) as PromiseRejectedResult;
      expect(lost.reason).toMatchObject({
        status: 409,
        code: "allocation_short",
        details: { requested: 8, available: 2 },
      });
      expect(owned(null)).toBe(2);

      // Two requests with one key make one batch.
      const same = await Promise.all([
        h.crm.allocations.run(admin(), {
          kind: "assign",
          to: users.anna.id,
          count: 1,
          idempotencyKey: "race-same",
        }),
        h.crm.allocations.run(admin(), {
          kind: "assign",
          to: users.anna.id,
          count: 1,
          idempotencyKey: "race-same",
        }),
      ]);
      expect(same[0]?.batch.id).toBe(same[1]?.batch.id as string);
      expect(same.filter((result) => result.replayed)).toHaveLength(1);
      expect(
        n("SELECT COUNT(*) AS n FROM allocation_batches WHERE idempotency_key = 'race-same'"),
      ).toBe(1);
      expect(owned(null)).toBe(1);
    });

    test("reassignment moves exactly this person's, names both owners, and never takes from anybody else", async () => {
      const annaBefore = idsOf(users.anna.id);
      const result = await h.crm.allocations.run(admin(), {
        kind: "reassign",
        from: users.anna.id,
        to: users.bartek.id,
        count: 10,
      });
      expect(result.batch).toMatchObject({
        kind: "reassign",
        requested: 10,
        assigned: 10,
        from: { id: users.anna.id, name: "Anna" },
        to: { id: users.bartek.id, name: "Bartek" },
      });
      // The ten oldest of Anna's.
      expect(result.batch.items?.map((item) => item.recordId).sort()).toEqual(
        annaBefore.slice(0, 10).sort(),
      );
      expect(result.batch.items?.every((item) => item.previousOwnerId === users.anna.id)).toBe(
        true,
      );
      expect(owned(users.anna.id)).toBe(annaBefore.length - 10);
      const event = h.database
        .prepare(
          "SELECT payload, previous FROM outbox WHERE type = 'client.reassigned' AND subject_id = ?",
        )
        .get(annaBefore[0] as string) as Record<string, string>;
      expect(JSON.parse(event.payload as string)).toMatchObject({
        owner_id: users.bartek.id,
        previous_owner_id: users.anna.id,
      });
      expect(JSON.parse(event.previous as string)).toEqual({ owner_id: users.anna.id });
      expect(
        (await h.crm.records.timeline(bartek(), clients, annaBefore[0] as string))?.[0],
      ).toMatchObject({
        type: "reassigned",
        data: { owner_id: users.bartek.id, previous_owner_id: users.anna.id },
      });
      // Anna no longer sees it, Bartek does.
      expect(await h.crm.records.get(anna(), clients, annaBefore[0] as string)).toBeNull();
      expect(
        (await h.crm.records.get(bartek(), clients, annaBefore[0] as string))?.record.owner_id,
      ).toBe(users.bartek.id);

      // By ids, with one of Bartek's own among Anna's: refused whole.
      const before = snapshot();
      await expect(
        h.crm.allocations.run(admin(), {
          kind: "reassign",
          from: users.anna.id,
          to: users.bartek.id,
          ids: [annaBefore[10] as string, annaBefore[0] as string],
        }),
      ).rejects.toMatchObject({
        status: 409,
        code: "allocation_short",
        details: { requested: 2, available: 1 },
      });
      expect(snapshot()).toEqual(before);
    });

    test("a deactivated salesperson's book stays, and can be released or moved; a deactivated recipient cannot receive", async () => {
      h.database.run("UPDATE users SET status = 'disabled' WHERE id = ?", [users.bartek.id]);
      const kept = owned(users.bartek.id);
      expect(kept).toBeGreaterThan(0);
      await expect(
        h.crm.allocations.run(admin(), { kind: "assign", to: users.bartek.id, count: 1 }),
      ).rejects.toMatchObject({ status: 409, code: "recipient_inactive" });
      await expect(
        h.crm.allocations.run(admin(), {
          kind: "reassign",
          from: users.anna.id,
          to: users.bartek.id,
          count: 1,
        }),
      ).rejects.toMatchObject({ status: 409, code: "recipient_inactive" });
      const moved = await h.crm.allocations.run(admin(), {
        kind: "reassign",
        from: users.bartek.id,
        to: users.anna.id,
        count: 5,
      });
      expect(moved.batch.assigned).toBe(5);
      const released = await h.crm.allocations.run(admin(), {
        kind: "release",
        from: users.bartek.id,
        count: 5,
      });
      expect(released.batch.assigned).toBe(5);
      expect(owned(users.bartek.id)).toBe(kept - 10);
      h.database.run("UPDATE users SET status = 'active' WHERE id = ?", [users.bartek.id]);
    });

    test("a thousand named ids are one batch: the list goes to SQL as one JSON parameter, never as a thousand placeholders", async () => {
      const base = Date.UTC(2026, 5, 1);
      const insert = h.database.prepare(
        `INSERT INTO records (id, model_id, data, lifecycle, lifecycle_at, source, version, created_at, updated_at) VALUES (?, 'mdl_clients', ?, 'lead', ?, 'import', 1, ?, ?)`,
      );
      const many: string[] = [];
      for (let index = 0; index < 1000; index += 1) {
        const id = `rec_many${String(index).padStart(4, "0")}`;
        insert.run(
          id,
          JSON.stringify({ name: `Many ${index}`, status: "new" }),
          base,
          base + index,
          base + index,
        );
        many.push(id);
      }
      const result = await h.crm.allocations.run(admin(), {
        kind: "assign",
        to: users.anna.id,
        ids: many,
      });
      expect(result.batch).toMatchObject({ requested: 1000, assigned: 1000 });
      expect(result.batch.items).toHaveLength(1000);
      expect(
        n(
          "SELECT COUNT(*) AS n FROM records WHERE owner_id = ? AND id LIKE 'rec_many%'",
          users.anna.id,
        ),
      ).toBe(1000);
      expect(
        n(
          "SELECT COUNT(*) AS n FROM outbox WHERE type = 'client.assigned' AND subject_id LIKE 'rec_many%'",
        ),
      ).toBe(1000);
      await expect(
        h.crm.allocations.run(admin(), {
          kind: "release",
          from: users.anna.id,
          ids: [...many, "rec_one_more"],
        }),
      ).rejects.toMatchObject({ status: 422, message: expect.stringContaining("At most 1000") });
      const back = await h.crm.allocations.run(admin(), {
        kind: "release",
        from: users.anna.id,
        ids: many,
      });
      expect(back.batch.assigned).toBe(1000);
      h.database.run("DELETE FROM records WHERE id LIKE 'rec_many%'");
    });
  });

  describe("the history", () => {
    test("lists batches newest first, by person and by record, and opens one with its items", async () => {
      const all = await h.crm.allocations.list(admin());
      expect(all.total).toBeGreaterThan(5);
      expect(all.batches.length).toBe(all.total);
      const times = all.batches.map((batch) => batch.createdAt);
      expect([...times].sort().reverse()).toEqual(times);
      // None of them carries a record's data.
      expect(JSON.stringify(all)).not.toContain("example.test");
      expect(JSON.stringify(all)).not.toContain("Pool ");

      const bartek = await h.crm.allocations.list(admin(), { user: users.bartek.id });
      expect(
        bartek.batches.every(
          (batch) => batch.to?.id === users.bartek.id || batch.from?.id === users.bartek.id,
        ),
      ).toBe(true);
      expect(bartek.total).toBeLessThan(all.total);

      const ofRecord = await h.crm.allocations.list(admin(), { record: pool[1] as string });
      // Assigned by the filter, released, assigned again in the hundred,
      // reassigned to Bartek, and back to Anna when Bartek was deactivated.
      expect(ofRecord.batches.map((batch) => batch.kind).sort()).toEqual([
        "assign",
        "assign",
        "reassign",
        "reassign",
        "release",
      ]);
      expect(ofRecord.batches[0]).toMatchObject({
        kind: "reassign",
        from: { id: users.bartek.id },
        to: { id: users.anna.id },
      });

      const one = await h.crm.allocations.get(admin(), ofRecord.batches[0]?.id as string);
      expect(one?.items?.some((item) => item.recordId === pool[1])).toBe(true);
      expect(await h.crm.allocations.get(admin(), "alb_ghost")).toBeNull();
      expect(await h.crm.allocations.list(admin(), { model: "nope" })).toEqual({
        batches: [],
        total: 0,
      });
    });

    test("over HTTP: preview, a 201 with the batch, a 200 replay through the header, a 409 for a short pool", async () => {
      const session = await h.as(users.admin.id);
      const preview = await h.call(
        "/api/heyo-crm/allocations/preview",
        jsonRequest("POST", { kind: "assign", to: users.anna.id, count: 1 }, session),
      );
      expect(preview.status).toBe(200);
      expect(await body(preview)).toMatchObject({
        available: owned(null),
        requested: 1,
        limit: 1000,
      });

      const headers = { ...session.headers, "idempotency-key": "http-1" };
      const first = await h.call(
        "/api/heyo-crm/allocations",
        jsonRequest("POST", { kind: "assign", to: users.anna.id, count: 1 }, { headers }),
      );
      expect(first.status).toBe(201);
      const created = await body<AllocationResult>(first);
      expect(created.replayed).toBe(false);
      expect(created.batch.assigned).toBe(1);

      const second = await h.call(
        "/api/heyo-crm/allocations",
        jsonRequest("POST", { kind: "assign", to: users.anna.id, count: 1 }, { headers }),
      );
      expect(second.status).toBe(200);
      expect((await body<AllocationResult>(second)).batch.id).toBe(created.batch.id);

      const disagree = await h.call(
        "/api/heyo-crm/allocations",
        jsonRequest(
          "POST",
          { kind: "assign", to: users.anna.id, count: 1, idempotencyKey: "other" },
          { headers },
        ),
      );
      expect(disagree.status).toBe(422);

      const short = await h.call(
        "/api/heyo-crm/allocations",
        jsonRequest("POST", { kind: "assign", to: users.anna.id, count: 1000 }, session),
      );
      expect(short.status).toBe(409);
      expect(await body(short)).toMatchObject({
        error: { code: "allocation_short", details: { requested: 1000 } },
      });

      const list = await h.call(`/api/heyo-crm/allocations?user=${users.anna.id}&limit=2`, session);
      expect(list.status).toBe(200);
      expect((await body<{ batches: AllocationBatch[] }>(list)).batches).toHaveLength(2);
      const one = await h.call(`/api/heyo-crm/allocations/${created.batch.id}`, session);
      expect((await body<{ batch: AllocationBatch }>(one)).batch.items).toHaveLength(1);
      expect((await h.call("/api/heyo-crm/allocations/alb_ghost", session)).status).toBe(404);
      expect(
        (await h.call(`/api/heyo-crm/clients?batch=${created.batch.id}&count=true`, session))
          .status,
      ).toBe(200);
      expect(
        (await h.call(`/api/heyo-crm/clients?batch=${created.batch.id}`, await h.as(users.anna.id)))
          .status,
      ).toBe(403);
    });
  });

  describe("the sales overview", () => {
    test("counts each person's book from the database and agrees with it; a salesperson gets their own row and no pool", async () => {
      // Dress Anna's book: one in contact, one registered, one paying, one due yesterday.
      const mine = idsOf(users.anna.id);
      h.database.run(
        "UPDATE records SET data = json_set(data, '$.status', 'in-contact') WHERE id = ?",
        [mine[0] as string],
      );
      h.database.run("UPDATE records SET lifecycle = 'registered' WHERE id = ?", [
        mine[1] as string,
      ]);
      h.database.run("UPDATE records SET lifecycle = 'paying' WHERE id = ?", [mine[2] as string]);
      h.database.run(
        "UPDATE records SET data = json_set(data, '$.next_contact_at', '2020-01-01') WHERE id = ?",
        [mine[3] as string],
      );
      h.database.run(
        "UPDATE records SET data = json_set(data, '$.next_contact_at', '2999-01-01') WHERE id = ?",
        [mine[4] as string],
      );
      // An archived one of Anna's counts for nothing.
      h.database.run("UPDATE records SET archived_at = 1 WHERE id = ?", [mine[5] as string]);

      const overview = await h.crm.sales.overview(admin());
      expect(overview.pool).toBe(owned(null));
      const annaRow = overview.team.find((row) => row.user.id === users.anna.id);
      expect(annaRow).toMatchObject({
        user: { id: users.anna.id, name: "Anna", role: "sales", status: "active" },
        allocated: mine.length - 1,
        inContact: 1,
        registered: 2,
        paying: 1,
        due: 1,
      });
      const bartekRow = overview.team.find((row) => row.user.id === users.bartek.id);
      expect(bartekRow).toMatchObject({
        allocated: owned(users.bartek.id),
        inContact: 0,
        registered: 0,
        paying: 0,
        due: 0,
      });
      // The administrator owns nothing and is not on the list.
      expect(overview.team.some((row) => row.user.id === users.admin.id)).toBe(false);

      const own = await h.crm.sales.overview(anna());
      expect(own.pool).toBeNull();
      expect(own.team.map((row) => row.user.id)).toEqual([users.anna.id]);
      expect(own.team[0]?.allocated).toBe(mine.length - 1);

      const response = await h.call("/api/heyo-crm/sales", await h.as(users.bartek.id));
      const seen = await body<SalesOverview>(response);
      expect(seen.pool).toBeNull();
      expect(seen.team.map((row) => row.user.id)).toEqual([users.bartek.id]);
      expect(JSON.stringify(seen)).not.toContain(users.anna.email);
      expect((await h.call("/api/heyo-crm/sales", await h.as(users.admin.id))).status).toBe(200);
      h.database.run("UPDATE records SET archived_at = NULL WHERE id = ?", [mine[5] as string]);
    });
  });
}
