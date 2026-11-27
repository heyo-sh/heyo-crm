import { beforeAll, describe, expect, test } from "bun:test";

import { versionGuard } from "../src/engine/records";
import type { Actor } from "../src/types/actor";
import type { JsonObject } from "../src/types/json";
import type { ModelDefinition } from "../src/types/models";
import type { PublicRecord, RecordPage } from "../src/types/records";
import { body, createHarness, jsonRequest, users, type Harness } from "./support";

/**
 * Records: the engine behind `/clients` and `/records/:slug`, driven
 * through the typed API and through the handler.
 *
 * Under test: a salesperson sees and edits
 * only their own, also by hand-made requests; a save over somebody else's
 * save is refused, never merged; the record, its indexes, its relations and
 * its event are one batch; relations do not bypass permissions.
 */
let h: Harness;
let clients: ModelDefinition;
let contracts: ModelDefinition;
const admin = () => h.actor(users.admin.id);
const anna = () => h.actor(users.anna.id);
const bartek = () => h.actor(users.bartek.id);
const apiKey: Actor = {
  id: "key_saas",
  source: "api-key",
  role: null,
  permissions: [
    "clients:read",
    "clients:create",
    "clients:update",
    "clients:write",
    "events:write",
  ],
};

const client = (
  actor: Actor,
  data: JsonObject,
  extra: { ownerId?: string | null; externalId?: string | null; schemaRevision?: number } = {},
) => h.crm.records.create(actor, clients, { data, ...extra }, { source: "panel" });

beforeAll(async () => {
  h = await createHarness();
  clients = (await h.crm.models.get("clients")) as ModelDefinition;
  let model = await h.crm.models.create({ singular: "Contract", plural: "Contracts" }, admin());
  model = await h.crm.models.addField(
    model.id,
    { name: "title", type: "text", required: true },
    admin(),
  );
  model = await h.crm.models.addField(
    model.id,
    { name: "amount", type: "number", indexed: true },
    admin(),
  );
  model = await h.crm.models.addField(
    model.id,
    { name: "client", type: "relation", options: { target: "clients" } },
    admin(),
  );
  model = await h.crm.models.addField(
    model.id,
    { name: "parties", type: "relation", options: { target: "clients", multiple: true } },
    admin(),
  );
  contracts = await h.crm.models.update(model.id, { titleField: "title" }, admin());
});

describe("writing", () => {
  test("validates through the registry, applies defaults and normalises", async () => {
    const created = await client(admin(), {
      name: "  Jan Kowalski ",
      email: "JAN@Example.PL",
      phone: " 600 700 800",
    });
    expect(created).toMatchObject({
      model: "clients",
      name: "Jan Kowalski",
      email: "jan@example.pl",
      phone: "600 700 800",
      status: "new",
      company: null,
      lifecycle: "lead",
      owner_id: null,
      owner: null,
      external_id: null,
      source: "panel",
      version: 1,
      archived_at: null,
    });
    expect(typeof created.lifecycle_at).toBe("string");

    const invalid = await client(admin(), { email: "nope", status: "bogus", ghost: 1 }).catch(
      (error: unknown) => error,
    );
    expect(invalid).toMatchObject({
      status: 422,
      details: {
        fields: {
          name: "is required",
          email: "has to be an email address",
          status: expect.stringContaining("one of"),
          ghost: "is not a field of this model",
        },
      },
    });
    // System columns are not set through data, and a stale form is refused.
    await expect(client(admin(), { name: "X", lifecycle: "paying" })).rejects.toMatchObject({
      status: 422,
      details: { fields: { lifecycle: expect.stringContaining("system field") } },
    });
    await expect(
      client(admin(), { name: "X" }, { schemaRevision: clients.revision + 5 }),
    ).rejects.toMatchObject({ status: 409, code: "schema_conflict" });
    expect(
      await client(admin(), { name: "Revision ok" }, { schemaRevision: clients.revision }),
    ).toMatchObject({ name: "Revision ok" });
  });

  test("unique is a 409 that names the field, and is still unique under the index", async () => {
    await expect(
      client(admin(), { name: "Jan Bis", email: "jan@example.pl" }),
    ).rejects.toMatchObject({
      status: 409,
      code: "conflict",
      details: { fields: { email: "is already used" } },
    });
    // Two empty emails are not a duplicate: an empty value is no value.
    await client(admin(), { name: "No mail 1" });
    await client(admin(), { name: "No mail 2", email: "" });
    // The index itself refuses what a pre-check cannot see: a direct write.
    const jan = (
      await h.crm.records.list(admin(), clients, {
        filter: [{ field: "email", op: "eq", value: "jan@example.pl" }],
      })
    ).records[0] as PublicRecord;
    const adapter = await h.crm.database();
    await expect(
      adapter.batch([
        {
          sql: `INSERT INTO record_values (record_id, field_id, value_text, unique_key) VALUES ('rec_other', 'fld_clients_email', 'jan@example.pl', 'jan@example.pl')`,
        },
      ]),
    ).rejects.toThrow(/UNIQUE/);
    expect(jan.email).toBe("jan@example.pl");
  });

  test("a salesperson's record is theirs; owner and external id follow the access table", async () => {
    const mine = await client(anna(), { name: "Anna's lead" });
    expect(mine.owner_id).toBe(users.anna.id);
    expect(mine.owner).toEqual({ id: users.anna.id, name: "Anna", email: "anna@x.pl" });
    await expect(
      client(anna(), { name: "Smuggled" }, { ownerId: users.bartek.id }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      client(anna(), { name: "Smuggled" }, { externalId: "saas-1" }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      client(admin(), { name: "From panel" }, { externalId: "saas-1" }),
    ).rejects.toMatchObject({ status: 403 });

    const assigned = await client(
      admin(),
      { name: "Given to Bartek" },
      { ownerId: users.bartek.id },
    );
    expect(assigned.owner_id).toBe(users.bartek.id);
    await expect(
      client(admin(), { name: "Nobody" }, { ownerId: "usr_ghost" }),
    ).rejects.toMatchObject({
      status: 422,
      details: { fields: { owner_id: "is not an active user" } },
    });

    const fromSaas = await h.crm.records.create(
      apiKey,
      clients,
      { data: { name: "Via API" }, externalId: "saas-1" },
      { source: "api" },
    );
    expect(fromSaas).toMatchObject({ external_id: "saas-1", owner_id: null, source: "api" });
    await expect(
      h.crm.records.create(
        apiKey,
        clients,
        { data: { name: "Dup" }, externalId: "saas-1" },
        { source: "api" },
      ),
    ).rejects.toMatchObject({
      status: 409,
      details: { fields: { external_id: "is already used" } },
    });
    await expect(
      h.crm.records.create(
        apiKey,
        clients,
        { data: { name: "Owned" }, ownerId: users.anna.id },
        { source: "api" },
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  test("a save over a newer version is refused, and the guard holds inside the batch too", async () => {
    const record = await client(admin(), { name: "Versioned" });
    const id = record.id as string;
    const first = await h.crm.records.update(
      admin(),
      clients,
      id,
      { data: { company: "Acme" }, version: 1 },
      { source: "panel" },
    );
    expect(first.version).toBe(2);
    await expect(
      h.crm.records.update(
        admin(),
        clients,
        id,
        { data: { company: "Stale" }, version: 1 },
        { source: "panel" },
      ),
    ).rejects.toMatchObject({ status: 409, code: "version_conflict", details: { version: 2 } });
    expect((await h.crm.records.get(admin(), clients, id))?.record.company).toBe("Acme");

    // The statement the batch opens with: a no-op at the right version, a
    // primary key violation — and so a rollback — at any other.
    const adapter = await h.crm.database();
    const ok = await adapter.batch([
      versionGuard(id, 2),
      { sql: `UPDATE records SET source = 'cli' WHERE id = ?`, values: [id] },
    ]);
    expect(ok[1]?.rowsAffected).toBe(1);
    await expect(
      adapter.batch([
        versionGuard(id, 1),
        { sql: `UPDATE records SET source = 'import' WHERE id = ?`, values: [id] },
      ]),
    ).rejects.toThrow(/UNIQUE constraint failed: records\.id/);
    expect(h.database.prepare(`SELECT source FROM records WHERE id = ?`).get(id)).toEqual({
      source: "cli",
    });

    // Only the fields sent change; the version moves once per save.
    const second = await h.crm.records.update(
      admin(),
      clients,
      id,
      { data: { notes: "called" } },
      { source: "panel" },
    );
    expect(second).toMatchObject({ company: "Acme", notes: "called", version: 3 });
    await expect(
      h.crm.records.update(admin(), clients, id, { data: { name: null } }, { source: "panel" }),
    ).rejects.toMatchObject({ status: 422, details: { fields: { name: "is required" } } });
  });

  test("the record, its typed values, its relations and its event are one batch", async () => {
    const jan = (await h.crm.records.list(admin(), clients, { search: "Kowalski" }))
      .records[0] as PublicRecord;
    const lead = (await h.crm.records.list(admin(), clients, { search: "Anna's" }))
      .records[0] as PublicRecord;
    const contract = await h.crm.records.create(
      admin(),
      contracts,
      {
        data: {
          title: "Lease",
          amount: 1200,
          client: jan.id as string,
          parties: [jan.id as string, lead.id as string],
        },
      },
      { source: "panel" },
    );
    const id = contract.id as string;
    expect(
      h.database.prepare(`SELECT COUNT(*) AS n FROM record_values WHERE record_id = ?`).get(id),
    ).toEqual({ n: 1 });
    const relationField = (name: string) =>
      contracts.fields.find((field) => field.name === name)?.id as string;
    expect(
      h.database
        .prepare(
          `SELECT target_id FROM record_relations WHERE record_id = ? AND field_id = ? ORDER BY position`,
        )
        .all(id, relationField("client")),
    ).toEqual([{ target_id: jan.id }]);
    expect(
      h.database
        .prepare(
          `SELECT target_id FROM record_relations WHERE record_id = ? AND field_id = ? ORDER BY position`,
        )
        .all(id, relationField("parties")),
    ).toEqual([{ target_id: jan.id }, { target_id: lead.id }]);
    expect(
      h.database
        .prepare(`SELECT type, subject_type, subject_id FROM outbox WHERE subject_id = ?`)
        .all(id),
    ).toEqual([{ type: "record.created", subject_type: "record", subject_id: id }]);

    // A failed write — a duplicate the index catches — leaves none of it.
    const countBefore = h.database.prepare(`SELECT COUNT(*) AS n FROM outbox`).get();
    const adapter = await h.crm.database();
    await expect(
      adapter.batch([
        adapter.compile({
          kind: "insert",
          table: "records",
          returning: false,
          values: {
            id: "rec_half",
            model_id: contracts.id,
            data: {},
            owner_id: null,
            external_id: null,
            lifecycle: null,
            lifecycle_at: null,
            source: "cli",
            version: 1,
            archived_at: null,
            created_at: new Date(),
            updated_at: new Date(),
          },
        }),
        adapter.compile({
          kind: "insert",
          table: "outbox",
          returning: false,
          values: {
            id: "obx_half",
            event_id: "evt_half",
            type: "record.created",
            payload: {},
            previous: null,
            actor: null,
            subject_type: "record",
            subject_id: "rec_half",
            status: "pending",
            attempts: 0,
            available_at: new Date(),
            processed_at: null,
            error: null,
            created_at: new Date(),
          },
        }),
        {
          sql: `INSERT INTO records (id, model_id, data, version, created_at, updated_at) VALUES ('rec_half', ?, '{}', 1, 0, 0)`,
          values: [contracts.id],
        },
      ]),
    ).rejects.toThrow();
    expect(
      h.database.prepare(`SELECT COUNT(*) AS n FROM records WHERE id = 'rec_half'`).get(),
    ).toEqual({ n: 0 });
    expect(h.database.prepare(`SELECT COUNT(*) AS n FROM outbox`).get()).toEqual(countBefore);

    // Changing a relation rewrites its rows; the related map resolves titles.
    const changed = await h.crm.records.update(
      admin(),
      contracts,
      id,
      { data: { parties: [lead.id as string] } },
      { source: "panel" },
    );
    expect(changed.parties).toEqual([lead.id as string]);
    expect(
      h.database.prepare(`SELECT COUNT(*) AS n FROM record_relations WHERE record_id = ?`).get(id),
    ).toEqual({ n: 2 });
    const read = await h.crm.records.get(admin(), contracts, id);
    expect(read?.related[jan.id as string]).toEqual({
      id: jan.id as string,
      model: "clients",
      title: "Jan Kowalski",
      archived: false,
    });
    expect(read?.related[lead.id as string]?.title).toBe("Anna's lead");
  });

  test("relations do not bypass permissions, and a used target cannot be deleted", async () => {
    const jan = (await h.crm.records.list(admin(), clients, { search: "Kowalski" }))
      .records[0] as PublicRecord;
    const lead = (await h.crm.records.list(anna(), clients, {})).records[0] as PublicRecord;
    // Anna may link to her own client and not to the pool's.
    await expect(
      h.crm.records.create(
        anna(),
        contracts,
        { data: { title: "Anna's", client: jan.id as string } },
        { source: "panel" },
      ),
    ).rejects.toMatchObject({
      status: 422,
      details: { fields: { client: expect.stringContaining("not visible") } },
    });
    const own = await h.crm.records.create(
      anna(),
      contracts,
      { data: { title: "Anna's", client: lead.id as string } },
      { source: "panel" },
    );
    expect(own.owner_id).toBe(users.anna.id);
    // A contract that links to Jan, read by Anna, does not reveal Jan's name:
    // she cannot read the contract in the first place (it is the pool's),
    // and the related map of what she can read holds only her own targets.
    const page = await h.crm.records.list(anna(), contracts, {});
    expect(page.records.map((record) => record.title)).toEqual(["Anna's"]);
    expect(Object.keys(page.related)).toEqual([lead.id as string]);
    // An archived target cannot be chosen for a new relation.
    const parked = await client(admin(), { name: "Parked" });
    await h.crm.records.archive(admin(), clients, parked.id as string, { source: "panel" });
    await expect(
      h.crm.records.create(
        admin(),
        contracts,
        { data: { title: "To parked", client: parked.id as string } },
        { source: "panel" },
      ),
    ).rejects.toMatchObject({ status: 422 });
    // A target that is still linked cannot be deleted for good.
    await h.crm.records.archive(admin(), clients, jan.id as string, { source: "panel" });
    await expect(
      h.crm.records.remove(admin(), clients, jan.id as string, { source: "panel" }),
    ).rejects.toMatchObject({ status: 409, details: { links: 1 } });
    await h.crm.records.restore(admin(), clients, jan.id as string, { source: "panel" });
    // An unlinked, archived one can; its values and events go with it.
    await h.crm.records.remove(admin(), clients, parked.id as string, { source: "panel" });
    expect(
      h.database.prepare(`SELECT COUNT(*) AS n FROM records WHERE id = ?`).get(parked.id as string),
    ).toEqual({ n: 0 });
    expect(
      h.database
        .prepare(`SELECT type FROM outbox WHERE subject_id = ? ORDER BY id`)
        .all(parked.id as string),
    ).toEqual([{ type: "client.created" }, { type: "client.archived" }, { type: "client.purged" }]);
    await expect(
      h.crm.records.remove(admin(), clients, jan.id as string, { source: "panel" }),
    ).rejects.toMatchObject({ code: "not_archived" });
  });
});

describe("reading", () => {
  test("a salesperson sees their own book and nothing else — not by id, not in a count, not in a search", async () => {
    const all = await h.crm.records.list(admin(), clients, { count: true });
    const annas = await h.crm.records.list(anna(), clients, { count: true });
    const barteks = await h.crm.records.list(bartek(), clients, {
      count: true,
    });
    expect(all.total).toBeGreaterThan(3);
    expect(annas.total).toBe(1);
    expect(annas.records.every((record) => record.owner_id === users.anna.id)).toBe(true);
    expect(barteks.total).toBe(1);
    expect(barteks.records[0]?.name).toBe("Given to Bartek");

    const jan = all.records.find((record) => record.name === "Jan Kowalski") as PublicRecord;
    expect(await h.crm.records.get(anna(), clients, jan.id as string)).toBeNull();
    await expect(
      h.crm.records.update(
        anna(),
        clients,
        jan.id as string,
        { data: { notes: "mine now" } },
        { source: "panel" },
      ),
    ).rejects.toMatchObject({ status: 404 });
    expect(
      (await h.crm.records.list(anna(), clients, { search: "Kowalski", count: true })).total,
    ).toBe(0);
    // A filter from outside cannot widen the rule.
    expect((await h.crm.records.list(anna(), clients, { owner: "none", count: true })).total).toBe(
      0,
    );
    expect(
      (
        await h.crm.records.list(anna(), clients, {
          filter: [{ field: "owner_id", op: "ne", value: users.anna.id }],
          count: true,
        })
      ).total,
    ).toBe(0);
    expect(
      (await h.crm.records.list(anna(), clients, { archived: "all", count: true })).total,
    ).toBe(1);
    // Archiving is administrative.
    await expect(
      h.crm.records.archive(anna(), clients, annas.records[0]?.id as string, { source: "panel" }),
    ).rejects.toMatchObject({ status: 403 });
  });

  test("filters and sorts are compiled against the model, server-side, by the field's type", async () => {
    await h.crm.records.create(
      admin(),
      contracts,
      { data: { title: "Small", amount: 10 } },
      { source: "panel" },
    );
    await h.crm.records.create(
      admin(),
      contracts,
      { data: { title: "Big", amount: 9000 } },
      { source: "panel" },
    );
    const expensive = await h.crm.records.list(admin(), contracts, {
      filter: [{ field: "amount", op: "gte", value: "1000" }],
      sort: "-amount",
    });
    expect(expensive.records.map((record) => record.title)).toEqual(["Big", "Lease"]);
    const cheap = await h.crm.records.list(admin(), contracts, {
      filter: [{ field: "amount", op: "lt", value: 1000 }],
      sort: "amount",
    });
    expect(cheap.records.map((record) => record.title)).toEqual(["Small"]);
    const none = await h.crm.records.list(admin(), contracts, {
      filter: [{ field: "amount", op: "exists", value: false }],
    });
    expect(none.records.map((record) => record.title)).toEqual(["Anna's"]);
    const some = await h.crm.records.list(admin(), contracts, {
      filter: [{ field: "title", op: "in", value: ["Big", "Small"] }],
      sort: "title",
    });
    expect(some.records.map((record) => record.title)).toEqual(["Big", "Small"]);
    const liked = await h.crm.records.list(admin(), contracts, {
      filter: [{ field: "title", op: "like", value: "ea" }],
    });
    expect(liked.records.map((record) => record.title)).toEqual(["Lease"]);

    const byStatus = await h.crm.records.list(admin(), clients, {
      filter: [
        { field: "status", op: "eq", value: "new" },
        { field: "owner_id", op: "eq", value: null },
      ],
      count: true,
    });
    expect(
      byStatus.records.every((record) => record.owner_id === null && record.status === "new"),
    ).toBe(true);
    expect(byStatus.total).toBeGreaterThan(0);

    await expect(
      h.crm.records.list(admin(), contracts, { filter: [{ field: "ghost", op: "eq", value: 1 }] }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      h.crm.records.list(admin(), contracts, {
        filter: [{ field: "amount", op: "eq", value: "many" }],
      }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      h.crm.records.list(admin(), contracts, {
        filter: [{ field: "title", op: "contains", value: "x" }],
      }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(h.crm.records.list(admin(), contracts, { sort: "parties" })).rejects.toMatchObject(
      { status: 422 },
    );
    await expect(
      h.crm.records.list(admin(), contracts, { sort: "'; DROP TABLE records; --" }),
    ).rejects.toMatchObject({ status: 422 });

    // Paging: a page beyond the total is empty and says so.
    const paged = await h.crm.records.list(admin(), contracts, {
      limit: 2,
      offset: 0,
      count: true,
      sort: "title",
    });
    expect(paged.records.length).toBe(2);
    expect(paged.hasNextPage).toBe(true);
    expect(paged.total).toBe(4);
    const last = await h.crm.records.list(admin(), contracts, {
      limit: 2,
      offset: 2,
      sort: "title",
    });
    expect(last.hasNextPage).toBe(false);
  });

  test("the saved views of the built-in model are filters the engine owns", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const overdue = await client(anna(), { name: "Overdue", next_contact_at: "2020-01-01" });
    const todays = await client(anna(), { name: "Today", next_contact_at: today });
    await client(anna(), { name: "Later", next_contact_at: "2999-01-01" });
    const toContact = await h.crm.records.list(anna(), clients, {
      view: "to-contact",
      sort: "next_contact_at",
    });
    expect(toContact.records.map((record) => record.id)).toEqual([overdue.id, todays.id]);
    // Bartek's view is his own; Anna's contacts are not in it.
    expect((await h.crm.records.list(bartek(), clients, { view: "to-contact" })).records).toEqual(
      [],
    );

    h.database.run(`UPDATE records SET lifecycle = 'registered', lifecycle_at = ? WHERE id = ?`, [
      Date.now(),
      todays.id as string,
    ]);
    h.database.run(`UPDATE records SET lifecycle = 'paying', lifecycle_at = ? WHERE id = ?`, [
      Date.now() - 30 * 86_400_000,
      overdue.id as string,
    ]);
    const registered = await h.crm.records.list(anna(), clients, { view: "registered" });
    expect(registered.records.map((record) => record.id)).toEqual([todays.id]);
    await expect(
      h.crm.records.list(admin(), contracts, { view: "registered" }),
    ).rejects.toMatchObject({ status: 422 });
  });

  test("archived records are out of every list unless an administrator asks", async () => {
    const parked = await client(admin(), { name: "Parked again" });
    await h.crm.records.archive(admin(), clients, parked.id as string, { source: "panel" });
    const visible = await h.crm.records.list(admin(), clients, { search: "Parked again" });
    expect(visible.records).toEqual([]);
    const only = await h.crm.records.list(admin(), clients, { archived: "only" });
    expect(only.records.map((record) => record.id)).toEqual([parked.id]);
    expect(typeof only.records[0]?.archived_at).toBe("string");
    await expect(
      h.crm.records.update(
        admin(),
        clients,
        parked.id as string,
        { data: { notes: "x" } },
        { source: "panel" },
      ),
    ).rejects.toMatchObject({ code: "archived" });
    const restored = await h.crm.records.restore(admin(), clients, parked.id as string, {
      source: "panel",
    });
    expect(restored.archived_at).toBeNull();
    // `ids` fetches specific records, for the relation picker.
    const picked = await h.crm.records.list(admin(), clients, {
      ids: [parked.id as string, "rec_nope"],
    });
    expect(picked.records.map((record) => record.id)).toEqual([parked.id]);
  });
});

describe("the record routes", () => {
  test("/clients and /records/:slug are the same engine; a salesperson's hand-made requests get 404 and 403", async () => {
    const owner = await h.as(users.admin.id);
    const annaSession = await h.as(users.anna.id);

    expect((await h.call("/api/heyo-crm/clients")).status).toBe(401);
    expect((await h.call("/api/heyo-crm/records/nowhere", owner)).status).toBe(404);

    const created = await h.call(
      "/api/heyo-crm/clients",
      jsonRequest(
        "POST",
        { data: { name: "Via HTTP", email: "http@x.pl" }, schemaRevision: clients.revision },
        owner,
      ),
    );
    expect(created.status).toBe(201);
    const record = await body<PublicRecord>(created);
    expect(record).toMatchObject({ name: "Via HTTP", source: "panel", owner_id: null });

    const list = await body<RecordPage>(
      await h.call(
        `/api/heyo-crm/clients?filter=${encodeURIComponent(JSON.stringify([{ field: "email", op: "eq", value: "http@x.pl" }]))}&count=true`,
        owner,
      ),
    );
    expect(list.total).toBe(1);
    expect(list.records[0]?.id).toBe(record.id);
    expect((await h.call("/api/heyo-crm/clients?filter=not-json", owner)).status).toBe(422);
    expect((await h.call("/api/heyo-crm/clients?sort=ghost", owner)).status).toBe(422);
    expect((await h.call("/api/heyo-crm/clients?view=bogus", owner)).status).toBe(422);

    // Anna, by hand: the pool's client is a 404 to read and to write,
    // archiving is a 403, and her own create ignores nothing — it refuses.
    expect((await h.call(`/api/heyo-crm/clients/${record.id}`, annaSession)).status).toBe(404);
    expect(
      (
        await h.call(
          `/api/heyo-crm/clients/${record.id}`,
          jsonRequest("PATCH", { data: { notes: "x" } }, annaSession),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await h.call(
          `/api/heyo-crm/clients/${record.id}/archive`,
          jsonRequest("POST", {}, annaSession),
        )
      ).status,
    ).toBe(403);
    expect(
      (await h.call(`/api/heyo-crm/clients/${record.id}`, jsonRequest("DELETE", {}, annaSession)))
        .status,
    ).toBe(403);
    expect(
      (
        await h.call(
          "/api/heyo-crm/clients",
          jsonRequest("POST", { data: { name: "Mine" }, owner_id: users.bartek.id }, annaSession),
        )
      ).status,
    ).toBe(403);
    const annas = await body<RecordPage>(
      await h.call("/api/heyo-crm/clients?count=true", annaSession),
    );
    expect(annas.records.every((entry) => entry.owner_id === users.anna.id)).toBe(true);
    // A PATCH that moves the owner or the lifecycle is refused, not
    // quietly stripped: whoever wrote it expected it to do something. The
    // owner is a field now, but only an administrator moves it — Anna
    // handing her client to Bartek is a 403 that names the field.
    const mine = annas.records[0] as PublicRecord;
    const ownerPatch = await h.call(
      `/api/heyo-crm/clients/${mine.id}`,
      jsonRequest("PATCH", { owner_id: users.bartek.id }, annaSession),
    );
    expect(ownerPatch.status).toBe(403);
    expect(
      (await body<{ error: { details: { fields: Record<string, string> } } }>(ownerPatch)).error
        .details.fields,
    ).toHaveProperty("owner_id");
    expect(
      (
        await h.call(
          `/api/heyo-crm/clients/${mine.id}`,
          jsonRequest("PATCH", { data: { owner_id: users.bartek.id } }, annaSession),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await h.call(
          `/api/heyo-crm/clients/${mine.id}`,
          jsonRequest("PATCH", { lifecycle: "paying" }, owner),
        )
      ).status,
    ).toBe(422);

    // The versioned save, the conflict code, the archive round trip.
    const patched = await h.call(
      `/api/heyo-crm/clients/${record.id}`,
      jsonRequest("PATCH", { data: { company: "HTTP Co" }, version: 1 }, owner),
    );
    expect(patched.status).toBe(200);
    const stale = await h.call(
      `/api/heyo-crm/clients/${record.id}`,
      jsonRequest("PATCH", { data: { company: "Old" }, version: 1 }, owner),
    );
    expect(stale.status).toBe(409);
    expect((await body<{ error: { code: string } }>(stale)).error.code).toBe("version_conflict");
    expect(
      (await h.call(`/api/heyo-crm/clients/${record.id}/archive`, jsonRequest("POST", {}, owner)))
        .status,
    ).toBe(200);
    expect(
      (await h.call(`/api/heyo-crm/clients/${record.id}/restore`, jsonRequest("POST", {}, owner)))
        .status,
    ).toBe(200);
    const one = await body<PublicRecord & { related: unknown }>(
      await h.call(`/api/heyo-crm/clients/${record.id}`, owner),
    );
    expect(one).toMatchObject({ company: "HTTP Co", version: 4, related: {} });

    // The user model, under its namespace, with the relation resolved.
    const contract = await h.call(
      `/api/heyo-crm/records/${contracts.slug}`,
      jsonRequest("POST", { data: { title: "HTTP lease", client: record.id } }, owner),
    );
    expect(contract.status).toBe(201);
    const page = await body<RecordPage>(
      await h.call(`/api/heyo-crm/records/${contracts.slug}?search=HTTP`, owner),
    );
    expect(page.records.map((entry) => entry.title)).toEqual(["HTTP lease"]);
    expect(page.related[record.id as string]).toMatchObject({
      title: "Via HTTP",
      model: "clients",
    });
  });
});
