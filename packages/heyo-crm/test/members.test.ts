import { beforeAll, describe, expect, test } from "bun:test";

import type { Actor } from "../src/types/actor";
import type { AllocationBatch } from "../src/types/allocations";
import type { ModelDefinition } from "../src/types/models";
import type { PublicRecord, RecordPage } from "../src/types/records";
import type { TimelineEntry } from "../src/types/timeline";
import { body, createHarness, jsonRequest, users, type Harness } from "./support";

/**
 * The team, as data and as access (0006).
 *
 * **The owner is a field.** Clients carries an `owner_id` team member
 * field marked `owner`; its value is the record's owner column, so the
 * pool, the row-level access and allocation read it. Changing it in a
 * form is an allocation of one record — the batch, the item, the history
 * line, the webhook event and the audit line — committed with the rest of
 * the save, and refused to anybody who may not allocate. Run on SQLite and
 * on the fake D1 binding, because the move is a `batch()` that has to roll
 * back whole.
 *
 * **Any model may have team members**, one of them its owner.
 *
 * **Access per person.** A salesperson made read-only reads and cannot
 * write; one whose scope is `all` sees every live record and still cannot
 * move one between people.
 */
for (const driver of ["sqlite", "d1"] as const) {
  describe(`the owner field on ${driver}`, () => ownerSuite(driver));
}

function ownerSuite(driver: "sqlite" | "d1") {
  let h: Harness;
  let clients: ModelDefinition;
  const admin = () => h.actor(users.admin.id);
  const n = (sql: string, ...values: unknown[]) =>
    Number((h.database.prepare(sql).get(...(values as never[])) as { n: number }).n);

  beforeAll(async () => {
    h = await createHarness({}, { driver });
    clients = (await h.crm.models.get("clients")) as ModelDefinition;
  });

  test("Clients ships with it: a locked team member field named owner_id, kept in the column", async () => {
    const field = clients.fields.find((entry) => entry.name === "owner_id");
    expect(field).toMatchObject({
      type: "user",
      label: "Owner",
      locked: true,
      required: false,
      indexed: false,
      options: { owner: true },
    });
    expect(clients.defaultColumns).toContain("owner_id");
    await expect(h.crm.models.archiveField(clients.id, "owner_id", admin())).rejects.toMatchObject({
      status: 409,
    });
    await expect(
      h.crm.models.updateField(clients.id, "owner_id", { options: {} }, admin()),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      h.crm.models.updateField(clients.id, "owner_id", { required: true }, admin()),
    ).rejects.toMatchObject({ status: 422 });
    // Its label is the administrator's, like any locked field's.
    const renamed = await h.crm.models.updateField(
      clients.id,
      "owner_id",
      { label: "Account manager" },
      admin(),
    );
    expect(renamed.fields.find((entry) => entry.name === "owner_id")?.label).toBe(
      "Account manager",
    );
    clients = renamed;
  });

  test("an administrator creates a client with an owner by email; the value is the column, not the JSON", async () => {
    const created = await h.crm.records.create(
      admin(),
      clients,
      { data: { name: "Ola", owner_id: users.anna.email } },
      { source: "panel" },
    );
    expect(created.owner_id).toBe(users.anna.id);
    expect(created.owner).toMatchObject({ id: users.anna.id, name: "Anna" });
    const row = h.database
      .prepare("SELECT owner_id, data FROM records WHERE id = ?")
      .get(created.id as string) as { owner_id: string; data: string };
    expect(row.owner_id).toBe(users.anna.id);
    expect(JSON.parse(row.data)).not.toHaveProperty("owner_id");
    // Naming an owner on a new client is allocating it: the batch, the
    // history line after "created", and the webhook the SaaS listens for.
    expect(
      (await h.crm.allocations.list(admin(), { record: created.id as string })).batches.map(
        (batch) => [batch.kind, batch.to?.id],
      ),
    ).toEqual([["assign", users.anna.id]]);
    expect(
      n(
        "SELECT COUNT(*) AS n FROM outbox WHERE type = 'client.assigned' AND subject_id = ?",
        created.id,
      ),
    ).toBe(1);
    const history = await h.crm.records.timeline(admin(), clients, created.id as string);
    expect(history?.map((entry) => entry.type)).toEqual(["assigned", "created"]);
    // A salesperson's own new client is simply theirs: nothing was allocated.
    const own = await h.crm.records.create(
      h.actor(users.anna.id),
      clients,
      { data: { name: "Anna's own" } },
      { source: "panel" },
    );
    expect(own.owner_id).toBe(users.anna.id);
    expect((await h.crm.allocations.list(admin(), { record: own.id as string })).batches).toEqual(
      [],
    );
    // Two answers to one question are refused.
    await expect(
      h.crm.records.create(
        admin(),
        clients,
        { data: { name: "Two", owner_id: users.anna.id }, ownerId: users.bartek.id },
        { source: "panel" },
      ),
    ).rejects.toMatchObject({ status: 422 });
    // Somebody who is not on the team is refused by name.
    await expect(
      h.crm.records.create(
        admin(),
        clients,
        { data: { name: "Ghost", owner_id: "ghost@x.pl" } },
        { source: "panel" },
      ),
    ).rejects.toMatchObject({ status: 422 });
  });

  test("changing it in a form is the allocation of one record: batch, item, history, webhook and audit, with the save", async () => {
    const owner = await h.as(users.admin.id);
    const created = await body<PublicRecord>(
      await h.call(
        "/api/heyo-crm/clients",
        jsonRequest("POST", { data: { name: "Piotr" } }, owner),
      ),
    );
    const id = created.id as string;
    expect(created.owner_id).toBeNull();

    // Pool → Anna, together with a field: one save.
    const assigned = await h.call(
      `/api/heyo-crm/clients/${id}`,
      jsonRequest(
        "PATCH",
        { data: { owner_id: users.anna.id, company: "Acme" }, version: created.version },
        owner,
      ),
    );
    expect(assigned.status).toBe(200);
    const first = await body<PublicRecord>(assigned);
    expect(first).toMatchObject({ owner_id: users.anna.id, company: "Acme" });

    const batches = (await h.crm.allocations.list(admin(), { record: id })).batches;
    expect(
      batches.map((batch) => [batch.kind, batch.to?.id, batch.from?.id ?? null, batch.assigned]),
    ).toEqual([["assign", users.anna.id, null, 1]]);
    expect(n("SELECT COUNT(*) AS n FROM allocation_items WHERE record_id = ?", id)).toBe(1);
    expect(
      n("SELECT COUNT(*) AS n FROM outbox WHERE type = 'client.assigned' AND subject_id = ?", id),
    ).toBe(1);
    expect(
      n("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'allocation.assign'"),
    ).toBeGreaterThan(0);

    // Anna → Bartek by the top-level key the API has always had, then back
    // to the pool. A move alone still checks the version it was read at.
    const stale = await h.call(
      `/api/heyo-crm/clients/${id}`,
      jsonRequest("PATCH", { owner_id: users.bartek.id, version: created.version }, owner),
    );
    expect(stale.status).toBe(409);
    expect((await body<{ error: { code: string } }>(stale)).error.code).toBe("version_conflict");
    const moved = await body<PublicRecord>(
      await h.call(
        `/api/heyo-crm/clients/${id}`,
        jsonRequest("PATCH", { owner_id: users.bartek.id, version: first.version }, owner),
      ),
    );
    expect(moved.owner_id).toBe(users.bartek.id);
    const released = await body<PublicRecord>(
      await h.call(
        `/api/heyo-crm/clients/${id}`,
        jsonRequest("PATCH", { data: { owner_id: null } }, owner),
      ),
    );
    expect(released.owner_id).toBeNull();

    const kinds = (await h.crm.allocations.list(admin(), { record: id })).batches.map(
      (batch: AllocationBatch) => batch.kind,
    );
    expect(kinds).toEqual(["release", "reassign", "assign"]);
    // Inside one millisecond the timeline's order is its ids', so the
    // lines are compared as a set.
    const timeline = await body<{ entries: TimelineEntry[] }>(
      await h.call(`/api/heyo-crm/clients/${id}/timeline`, owner),
    );
    expect(timeline.entries.map((entry) => entry.type).sort()).toEqual([
      "assigned",
      "created",
      "reassigned",
      "unassigned",
      "updated",
    ]);
    expect(
      n(
        "SELECT COUNT(*) AS n FROM outbox WHERE subject_id = ? AND type IN ('client.assigned', 'client.reassigned', 'client.unassigned')",
        id,
      ),
    ).toBe(3);

    // The same value again is no move and writes nothing.
    const before = n("SELECT COUNT(*) AS n FROM allocation_batches");
    await h.call(
      `/api/heyo-crm/clients/${id}`,
      jsonRequest("PATCH", { data: { owner_id: null } }, owner),
    );
    expect(n("SELECT COUNT(*) AS n FROM allocation_batches")).toBe(before);
  });

  test("a deactivated person cannot be chosen, and nothing of the save is half-written", async () => {
    const created = await h.crm.records.create(
      admin(),
      clients,
      { data: { name: "Ewa" } },
      { source: "panel" },
    );
    h.database.run("UPDATE users SET status = 'disabled' WHERE id = ?", [users.bartek.id]);
    try {
      await expect(
        h.crm.records.update(
          admin(),
          clients,
          created.id as string,
          { data: { owner_id: users.bartek.id, company: "Half" } },
          { source: "panel" },
        ),
      ).rejects.toMatchObject({ status: 422 });
      const row = h.database
        .prepare("SELECT owner_id, data FROM records WHERE id = ?")
        .get(created.id as string) as { owner_id: string | null; data: string };
      expect(row.owner_id).toBeNull();
      expect(JSON.parse(row.data).company ?? null).toBeNull();
    } finally {
      h.database.run("UPDATE users SET status = 'active' WHERE id = ?", [users.bartek.id]);
    }
  });

  test("a salesperson reads the owner and cannot move it; an API key neither", async () => {
    const mine = await h.crm.records.create(
      admin(),
      clients,
      { data: { name: "Anny" }, ownerId: users.anna.id },
      { source: "panel" },
    );
    const anna = h.actor(users.anna.id);
    await expect(
      h.crm.records.update(
        anna,
        clients,
        mine.id as string,
        { data: { owner_id: users.bartek.id } },
        { source: "panel" },
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      h.crm.records.update(
        anna,
        clients,
        mine.id as string,
        { data: { owner_id: null } },
        { source: "panel" },
      ),
    ).rejects.toMatchObject({ status: 403 });
    // Naming herself, the owner she already is, is no move at all.
    const same = await h.crm.records.update(
      anna,
      clients,
      mine.id as string,
      { data: { owner_id: users.anna.id, company: "Hers" } },
      { source: "panel" },
    );
    expect(same).toMatchObject({ owner_id: users.anna.id, company: "Hers" });
    const key: Actor = {
      id: "key_saas",
      source: "api-key",
      role: null,
      permissions: ["clients:read", "clients:update"],
    };
    await expect(
      h.crm.records.update(
        key,
        clients,
        mine.id as string,
        { data: { owner_id: users.bartek.id } },
        { source: "api" },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // The page names the people it holds, for a form and a table that may
    // not list the team.
    const page = await h.crm.records.list(anna, clients, { ids: [mine.id as string] });
    expect(page.related[users.anna.id]).toMatchObject({
      model: "users",
      title: "Anna",
      archived: false,
    });
  });
}

describe("team member fields on any model", () => {
  let h: Harness;
  let deals: ModelDefinition;
  const admin = () => h.actor(users.admin.id);

  beforeAll(async () => {
    h = await createHarness();
    deals = await h.crm.models.create({ singular: "Deal", plural: "Deals" }, admin());
    deals = await h.crm.models.addField(
      deals.id,
      { name: "title", type: "text", required: true },
      admin(),
    );
  });

  test("one may be the owner, always named owner_id; a second is refused, and so are the rules a pool cannot have", async () => {
    await expect(
      h.crm.models.addField(
        deals.id,
        { label: "Owner", type: "user", options: { owner: true }, required: true },
        admin(),
      ),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      h.crm.models.addField(
        deals.id,
        { name: "boss", type: "user", options: { owner: true } },
        admin(),
      ),
    ).rejects.toMatchObject({ status: 422 });
    deals = await h.crm.models.addField(
      deals.id,
      { label: "Owner", type: "user", options: { owner: true } },
      admin(),
    );
    expect(deals.fields.find((field) => field.type === "user")).toMatchObject({
      name: "owner_id",
      label: "Owner",
      indexed: false,
      locked: false,
    });
    await expect(
      h.crm.models.addField(
        deals.id,
        { label: "Second owner", type: "user", options: { owner: true } },
        admin(),
      ),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      h.crm.models.addField(
        deals.id,
        { label: "Lead", type: "user", defaultValue: users.anna.id },
        admin(),
      ),
    ).rejects.toMatchObject({ status: 422 });
    deals = await h.crm.models.addField(
      deals.id,
      { label: "Referred by", type: "user", indexed: true },
      admin(),
    );
    expect(deals.fields.find((field) => field.label === "Referred by")).toMatchObject({
      name: "referred_by",
      indexed: true,
      options: {},
    });
    // Whether a field is the owner is decided when it is made.
    await expect(
      h.crm.models.updateField(deals.id, "referred_by", { options: { owner: true } }, admin()),
    ).rejects.toMatchObject({ status: 409 });
  });

  test("the owner gives a salesperson the record; a plain team member is data, checked against the team", async () => {
    const anna = h.actor(users.anna.id);
    const created = await h.crm.records.create(
      admin(),
      deals,
      { data: { title: "Big one", owner_id: users.anna.id, referred_by: users.bartek.email } },
      { source: "panel" },
    );
    expect(created).toMatchObject({ owner_id: users.anna.id, referred_by: users.bartek.id });
    expect((await h.crm.records.get(anna, deals, created.id as string))?.record.title).toBe(
      "Big one",
    );
    expect(
      await h.crm.records.get(h.actor(users.bartek.id), deals, created.id as string),
    ).toBeNull();

    // Filterable by the person, indexed like any other value.
    const byReferrer = await h.crm.records.list(admin(), deals, {
      filter: [{ field: "referred_by", op: "eq", value: users.bartek.id }],
    });
    expect(byReferrer.records.map((record) => record.id)).toEqual([created.id]);
    expect(byReferrer.related[users.bartek.id]?.title).toBe("Bartek");

    await expect(
      h.crm.records.update(
        admin(),
        deals,
        created.id as string,
        { data: { referred_by: "usr_ghost" } },
        { source: "panel" },
      ),
    ).rejects.toMatchObject({ status: 422 });
    // Somebody deactivated stays where they already are, and is not chosen anew.
    h.database.run("UPDATE users SET status = 'disabled' WHERE id = ?", [users.bartek.id]);
    try {
      const kept = await h.crm.records.update(
        admin(),
        deals,
        created.id as string,
        { data: { title: "Big one, again", referred_by: users.bartek.id } },
        { source: "panel" },
      );
      expect(kept.referred_by).toBe(users.bartek.id);
      const other = await h.crm.records.create(
        admin(),
        deals,
        { data: { title: "Small" } },
        { source: "panel" },
      );
      await expect(
        h.crm.records.update(
          admin(),
          deals,
          other.id as string,
          { data: { referred_by: users.bartek.id } },
          { source: "panel" },
        ),
      ).rejects.toMatchObject({ status: 422 });
    } finally {
      h.database.run("UPDATE users SET status = 'active' WHERE id = ?", [users.bartek.id]);
    }
  });

  test("an import never maps a team member", async () => {
    const { suggestMapping } = await import("../src/engine/imports");
    expect(suggestMapping(["title", "owner", "referred by"], deals)).toEqual({ title: "title" });
  });
});

describe("access per person", () => {
  let h: Harness;
  let clients: ModelDefinition;
  const admin = () => h.actor(users.admin.id);
  let annas = "";
  let bartkas = "";
  let pool = "";

  beforeAll(async () => {
    h = await createHarness();
    clients = (await h.crm.models.get("clients")) as ModelDefinition;
    annas = (
      await h.crm.records.create(
        admin(),
        clients,
        { data: { name: "Anna's" }, ownerId: users.anna.id },
        { source: "panel" },
      )
    ).id as string;
    bartkas = (
      await h.crm.records.create(
        admin(),
        clients,
        { data: { name: "Bartek's" }, ownerId: users.bartek.id },
        { source: "panel" },
      )
    ).id as string;
    pool = (
      await h.crm.records.create(
        admin(),
        clients,
        { data: { name: "Nobody's" } },
        { source: "panel" },
      )
    ).id as string;
  });

  const patchUser = async (id: string, changes: Record<string, unknown>) =>
    h.call(`/api/heyo-crm/users/${id}`, jsonRequest("PATCH", changes, await h.as(users.admin.id)));

  test("the team lists access and scope; an administrator is always edit and all", async () => {
    const team = await body<{ users: { id: string; access: string; scope: string }[] }>(
      await h.call("/api/heyo-crm/users", await h.as(users.admin.id)),
    );
    expect(team.users.find((user) => user.id === users.anna.id)).toMatchObject({
      access: "edit",
      scope: "own",
    });
    expect(team.users.find((user) => user.id === users.admin.id)).toMatchObject({
      access: "edit",
      scope: "all",
    });
    expect((await patchUser(users.anna.id, { access: "everything" })).status).toBe(422);
    expect((await patchUser(users.anna.id, { scope: "team" })).status).toBe(422);
    // Nobody narrows themselves.
    expect((await patchUser(users.admin.id, { access: "read" })).status).toBe(409);
  });

  test("read-only: Anna reads her own book on her next request and every write is refused", async () => {
    const anna = await h.as(users.anna.id);
    const updated = await patchUser(users.anna.id, { access: "read" });
    expect(updated.status).toBe(200);
    expect(await body(updated)).toMatchObject({ user: { access: "read", scope: "own" } });
    expect(
      h.database
        .prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'user.updated'")
        .get(),
    ).toMatchObject({ n: 1 });

    const session = await body<{ actor: { permissions: string[] } }>(
      await h.call("/api/heyo-crm/auth/session", anna),
    );
    expect(session.actor.permissions).toContain("clients:read");
    expect(session.actor.permissions).not.toContain("clients:update");
    expect(session.actor.permissions).not.toContain("clients:create");
    const panel = await body<{ models: { system: boolean; can: Record<string, boolean> }[] }>(
      await h.call("/api/heyo-crm/panel", anna),
    );
    expect(panel.models.find((model) => model.system)?.can).toEqual({
      read: true,
      create: false,
      update: false,
      archive: false,
    });

    const list = await body<RecordPage>(await h.call("/api/heyo-crm/clients?count=true", anna));
    expect(list.records.map((record) => record.id)).toEqual([annas]);
    expect(
      (
        await h.call(
          `/api/heyo-crm/clients/${annas}`,
          jsonRequest("PATCH", { data: { notes: "x" } }, anna),
        )
      ).status,
    ).toBe(403);
    expect(
      (await h.call("/api/heyo-crm/clients", jsonRequest("POST", { data: { name: "New" } }, anna)))
        .status,
    ).toBe(403);
    expect((await h.call(`/api/heyo-crm/clients/${annas}/timeline`, anna)).status).toBe(200);
  });

  test("scope all: Anna reads every live record, the pool included, and still cannot move one", async () => {
    const anna = await h.as(users.anna.id);
    expect((await patchUser(users.anna.id, { scope: "all" })).status).toBe(200);
    const list = await body<RecordPage>(await h.call("/api/heyo-crm/clients?count=true", anna));
    expect(list.records.map((record) => record.id).sort()).toEqual([annas, bartkas, pool].sort());
    expect(list.total).toBe(3);
    const panel = await body<{ navigation: { key: string; label: string }[] }>(
      await h.call("/api/heyo-crm/panel", anna),
    );
    expect(panel.navigation[0]).toMatchObject({ key: "my-clients", label: "Clients" });

    // Edit, all: she may change Bartek's client, but not whose it is.
    expect((await patchUser(users.anna.id, { access: "edit" })).status).toBe(200);
    expect(
      (
        await h.call(
          `/api/heyo-crm/clients/${bartkas}`,
          jsonRequest("PATCH", { data: { notes: "called" } }, anna),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await h.call(
          `/api/heyo-crm/clients/${pool}`,
          jsonRequest("PATCH", { owner_id: users.anna.id }, anna),
        )
      ).status,
    ).toBe(403);
    // The archive stays the administrator's.
    expect(
      (await h.call(`/api/heyo-crm/clients/${pool}/archive`, jsonRequest("POST", {}, anna))).status,
    ).toBe(403);

    // Back to her own book: Bartek's client is a 404 again.
    expect((await patchUser(users.anna.id, { scope: "own" })).status).toBe(200);
    expect((await h.call(`/api/heyo-crm/clients/${bartkas}`, anna)).status).toBe(404);
  });

  test("an invitation carries access and scope; members are names a salesperson may read", async () => {
    const invited = await body<{ user: { access: string; scope: string } }>(
      await h.call(
        "/api/heyo-crm/users/invite",
        jsonRequest(
          "POST",
          { email: "cezary@x.pl", role: "sales", access: "read", scope: "all" },
          await h.as(users.admin.id),
        ),
      ),
    );
    expect(invited.user).toMatchObject({ access: "read", scope: "all" });

    const members = await body<{ members: { id: string; name: string | null; email: string }[] }>(
      await h.call("/api/heyo-crm/members", await h.as(users.anna.id)),
    );
    // Active accounts only: the invitation is not somebody to choose yet.
    expect(members.members.map((member) => member.id).sort()).toEqual(
      [users.anna.id, users.bartek.id, users.admin.id].sort(),
    );
    expect(Object.keys(members.members[0] ?? {}).sort()).toEqual(["email", "id", "name", "role"]);
    expect((await h.call("/api/heyo-crm/users", await h.as(users.anna.id))).status).toBe(403);
  });
});
