import { beforeAll, describe, expect, test } from "bun:test";

import type { JsonObject } from "../src/types/json";
import type { ModelDefinition } from "../src/types/models";
import { body, createHarness, jsonRequest, users, type Harness } from "./support";

/**
 * The bulk change: the same fields on every selected record, or on
 * everything a table matches.
 *
 * Under test: it writes what a record's own PATCH would — values, typed
 * index rows, a timeline line with before and after, an event — and skips
 * a record that already has the values, so "all matching" can be looped
 * on `remaining`; the owner field moves records as allocations, one batch
 * per previous owner; a salesperson changes their own book and nothing
 * else; a value the model refuses, a unique field or a stale row writes
 * nothing.
 */
let h: Harness;
let clients: ModelDefinition;
const admin = () => h.actor(users.admin.id);
const anna = () => h.actor(users.anna.id);

const create = async (name: string, extra: JsonObject = {}, ownerId: string | null = null) =>
  String(
    (
      await h.crm.records.create(
        admin(),
        clients,
        { data: { name, ...extra }, ownerId },
        { source: "panel" },
      )
    ).id,
  );

const row = (id: string) =>
  h.database
    .prepare(
      "SELECT json_extract(data, '$.status') AS status, json_extract(data, '$.company') AS company, owner_id, version FROM records WHERE id = ?",
    )
    .get(id) as {
    status: string;
    company: string | null;
    owner_id: string | null;
    version: number;
  };

for (const driver of ["sqlite", "d1"] as const) {
  describe(`a bulk change on ${driver}`, () => {
    beforeAll(async () => {
      h = await createHarness({}, { driver });
      clients = (await h.crm.models.get("clients")) as ModelDefinition;
    });

    test("sets a field on the selected records as their own PATCH would, and skips one that already has it", async () => {
      const ids = [
        await create("Bulk A"),
        await create("Bulk B"),
        await create("Bulk C", { status: "interested" }),
      ];
      const result = await h.crm.records.bulk(
        admin(),
        clients,
        { action: "update", ids, data: { status: "interested" } },
        { source: "panel" },
      );
      expect(result).toEqual({ affected: 2, remaining: 0 });
      expect(ids.map((id) => row(id).status)).toEqual(["interested", "interested", "interested"]);
      // The one that had it is untouched: no new version, no line.
      expect(row(ids[2] as string).version).toBe(1);
      expect(row(ids[0] as string).version).toBe(2);

      const line = h.database
        .prepare("SELECT data FROM timeline WHERE record_id = ? AND type = 'updated'")
        .get(ids[0] as string) as { data: string };
      expect(JSON.parse(line.data)).toEqual({
        changed: ["status"],
        changes: { status: { from: "new", to: "interested" } },
        bulk: true,
      });
      // The indexed mirror follows, so a filter on the new value finds them.
      const page = await h.crm.records.list(admin(), clients, {
        filter: [{ field: "status", op: "eq", value: "interested" }],
        ids,
        count: true,
      });
      expect(page.total).toBe(3);
      const events = h.database
        .prepare(
          "SELECT COUNT(*) AS n FROM outbox WHERE type = 'client.updated' AND subject_id IN (?, ?, ?)",
        )
        .get(...ids) as { n: number };
      expect(events.n).toBe(2);
      expect(
        h.database
          .prepare(
            "SELECT details FROM audit_events WHERE action = 'records.bulk.update' ORDER BY created_at DESC LIMIT 1",
          )
          .get(),
      ).toMatchObject({ details: expect.stringContaining('"fields":["status"]') });
    });

    test("on everything matching, a page at a time: what already has the value is not handed back", async () => {
      const tag = "Loop Co";
      for (let index = 0; index < 5; index += 1) await create(`Loop ${index}`, { company: tag });
      const scope = { filter: [{ field: "company", op: "eq" as const, value: tag }] };
      const first = await h.crm.records.bulk(
        admin(),
        clients,
        { action: "update", all: scope, data: { status: "declined", company: tag } },
        { source: "panel" },
      );
      expect(first).toEqual({ affected: 5, remaining: 0 });
      // The same call again: nothing left to change, so the loop ends.
      expect(
        await h.crm.records.bulk(
          admin(),
          clients,
          { action: "update", all: scope, data: { status: "declined" } },
          { source: "panel" },
        ),
      ).toEqual({ affected: 0, remaining: 0 });
    });

    test("the owner field moves records as allocations, one batch per previous owner", async () => {
      const pool = [await create("Move Pool 1"), await create("Move Pool 2")];
      const bartek = [await create("Move Bartek", {}, users.bartek.id)];
      const already = [await create("Move Anna", {}, users.anna.id)];
      const result = await h.crm.records.bulk(
        admin(),
        clients,
        {
          action: "update",
          ids: [...pool, ...bartek, ...already],
          data: { owner_id: users.anna.email, status: "in-contact" },
        },
        { source: "panel" },
      );
      expect(result.affected).toBe(4);
      for (const id of [...pool, ...bartek, ...already]) {
        expect(row(id)).toMatchObject({ owner_id: users.anna.id, status: "in-contact" });
      }
      const batches = h.database
        .prepare(
          "SELECT kind, from_user_id, to_user_id, requested, assigned FROM allocation_batches WHERE to_user_id = ? AND id IN (SELECT batch_id FROM allocation_items WHERE record_id IN (?, ?, ?)) ORDER BY kind",
        )
        .all(users.anna.id, ...pool, ...bartek);
      expect(batches).toEqual([
        {
          kind: "assign",
          from_user_id: null,
          to_user_id: users.anna.id,
          requested: 2,
          assigned: 2,
        },
        {
          kind: "reassign",
          from_user_id: users.bartek.id,
          to_user_id: users.anna.id,
          requested: 1,
          assigned: 1,
        },
      ]);
      // Anna's own client changed its status and moved nowhere: its one item
      // is the allocation it was created with.
      expect(
        h.database
          .prepare("SELECT COUNT(*) AS n FROM allocation_items WHERE record_id = ?")
          .get(already[0] as string),
      ).toEqual({ n: 1 });

      // And back to the pool: a release from Anna.
      await h.crm.records.bulk(
        admin(),
        clients,
        { action: "update", ids: pool, data: { owner_id: null } },
        { source: "panel" },
      );
      expect(pool.map((id) => row(id).owner_id)).toEqual([null, null]);
    });

    test("a salesperson changes their own book; a colleague's id, the owner or a unique field writes nothing", async () => {
      const mine = await create("Anna Bulk", {}, users.anna.id);
      const theirs = await create("Bartek Bulk", {}, users.bartek.id);
      expect(
        await h.crm.records.bulk(
          anna(),
          clients,
          { action: "update", ids: [mine], data: { status: "no-contact" } },
          { source: "panel" },
        ),
      ).toEqual({ affected: 1, remaining: 0 });
      await expect(
        h.crm.records.bulk(
          anna(),
          clients,
          { action: "update", ids: [mine, theirs], data: { status: "declined" } },
          { source: "panel" },
        ),
      ).rejects.toMatchObject({ status: 404 });
      await expect(
        h.crm.records.bulk(
          anna(),
          clients,
          { action: "update", ids: [mine], data: { owner_id: users.anna.id } },
          { source: "panel" },
        ),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        h.crm.records.bulk(
          admin(),
          clients,
          { action: "update", ids: [mine], data: { email: "same@x.pl" } },
          { source: "panel" },
        ),
      ).rejects.toMatchObject({ status: 422, details: { fields: { email: expect.any(String) } } });
      await expect(
        h.crm.records.bulk(
          admin(),
          clients,
          { action: "update", ids: [mine], data: { status: null } },
          { source: "panel" },
        ),
      ).rejects.toMatchObject({ status: 422, details: { fields: { status: "is required" } } });
      await expect(
        h.crm.records.bulk(
          admin(),
          clients,
          { action: "update", ids: [mine], data: { lifecycle: "paying" } },
          { source: "panel" },
        ),
      ).rejects.toMatchObject({ status: 422 });
      expect(row(mine)).toMatchObject({ status: "no-contact", owner_id: users.anna.id });
      expect(row(theirs).status).toBe("new");
    });

    test("through the route: data belongs to update, and an empty patch is refused", async () => {
      const id = await create("Route Bulk");
      const cookie = await h.as(users.admin.id);
      const ok = await h.call(
        "/api/heyo-crm/clients/bulk",
        jsonRequest("POST", { action: "update", ids: [id], data: { company: "Acme" } }, cookie),
      );
      expect(ok.status).toBe(200);
      expect(await body(ok)).toEqual({ affected: 1, remaining: 0 });
      expect(row(id).company).toBe("Acme");

      for (const payload of [
        { action: "archive", ids: [id], data: { company: "X" } },
        { action: "update", ids: [id], data: {} },
        { action: "update", ids: [id] },
      ]) {
        const refused = await h.call(
          "/api/heyo-crm/clients/bulk",
          jsonRequest("POST", payload, cookie),
        );
        expect(refused.status).toBe(422);
      }
    });
  });
}
