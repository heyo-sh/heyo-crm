import { beforeAll, describe, expect, test } from "bun:test";

import { CrmError } from "../src/errors";
import { clientsSeedFields } from "../src/models/clients";
import type { ModelDefinition } from "../src/types/models";
import { body, createHarness, jsonRequest, users, type Harness } from "./support";

/**
 * Models as rows: the schema editor's engine and its routes. What is proven
 * here is that a conflict blocks the change instead of silently losing data
 * — in every form it takes — and that none of it ever produced DDL.
 */
let h: Harness;
const admin = () => h.actor(users.admin.id);

beforeAll(async () => {
  h = await createHarness();
});

const tables = () =>
  (
    h.database
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
      )
      .all() as { name: string }[]
  ).map((row) => row.name);

describe("the built-in model", () => {
  test("is seeded by the migration exactly as the code describes it", async () => {
    const clients = await h.crm.models.get("clients");
    expect(clients?.id).toBe("mdl_clients");
    expect(clients?.system).toBe(true);
    expect(clients?.titleField).toBe("name");
    expect(clients?.revision).toBe(1);
    const seeded = clients?.fields.map((field) => ({
      id: field.id,
      name: field.name,
      type: field.type,
      label: field.label,
      description: field.description,
      required: field.required,
      unique: field.unique,
      indexed: field.indexed,
      locked: field.locked,
      defaultValue: field.defaultValue,
      options: field.options,
    }));
    expect(seeded).toEqual(clientsSeedFields);
  });

  test("keeps its slug, cannot be archived, and its locked fields cannot be archived or retyped", async () => {
    await expect(
      h.crm.models.update("mdl_clients", { slug: "people" }, admin()),
    ).rejects.toMatchObject({ status: 409 });
    await expect(h.crm.models.archive("mdl_clients", admin())).rejects.toMatchObject({
      status: 409,
    });
    await expect(h.crm.models.archiveField("mdl_clients", "email", admin())).rejects.toMatchObject({
      status: 409,
    });
    await expect(
      h.crm.models.updateField("mdl_clients", "email", { type: "text" }, admin()),
    ).rejects.toMatchObject({ status: 409 });
    // Its label, description and choices are the administrator's.
    const renamed = await h.crm.models.updateField(
      "mdl_clients",
      "status",
      {
        label: "Stage",
        options: { options: ["new", "in-contact", "interested", "no-contact", "declined", "won"] },
      },
      admin(),
    );
    expect(renamed.fields.find((field) => field.name === "status")?.label).toBe("Stage");
    expect(renamed.revision).toBe(2);
    // A field that is not locked on the built-in model can be archived.
    const archived = await h.crm.models.archiveField("mdl_clients", "company", admin());
    expect(archived.fields.find((field) => field.name === "company")?.archivedAt).not.toBeNull();
    expect(archived.defaultColumns).not.toContain("company");
    await h.crm.models.restoreField("mdl_clients", "company", admin());
  });

  test("its status is editable in the table from the start; the SaaS's columns never are", async () => {
    const clients = await h.crm.models.get("clients");
    expect(clients?.editableColumns).toEqual(["status"]);

    const changed = await h.crm.models.update(
      "mdl_clients",
      { editableColumns: ["status", "notes", "status"] },
      admin(),
    );
    // Deduplicated, in the order given; the model's revision moves like any metadata change.
    expect(changed.editableColumns).toEqual(["status", "notes"]);
    expect(changed.revision).toBe((clients?.revision ?? 0) + 1);

    for (const name of ["lifecycle", "external_id"]) {
      await expect(
        h.crm.models.update("mdl_clients", { editableColumns: [name] }, admin()),
      ).rejects.toThrow(/written by the SaaS/);
    }
    await expect(
      h.crm.models.update("mdl_clients", { editableColumns: ["ghost"] }, admin()),
    ).rejects.toThrow(/no active field named "ghost"/);

    // An archived field leaves the list, as it leaves the columns.
    await h.crm.models.update("mdl_clients", { editableColumns: ["status", "company"] }, admin());
    const archived = await h.crm.models.archiveField("mdl_clients", "company", admin());
    expect(archived.editableColumns).toEqual(["status"]);
    await h.crm.models.restoreField("mdl_clients", "company", admin());
  });
});

describe("the schema editor", () => {
  let contracts: ModelDefinition;

  test("creates a model and fields of every type without creating a table", async () => {
    const before = tables();
    contracts = await h.crm.models.create(
      { singular: "Umowa", plural: "Umowy", icon: "file-text" },
      admin(),
    );
    expect(contracts.slug).toBe("umowy");
    expect(contracts.system).toBe(false);
    expect(contracts.fields).toEqual([]);

    const id = contracts.id;
    contracts = await h.crm.models.addField(
      id,
      { name: "title", type: "text", required: true },
      admin(),
    );
    contracts = await h.crm.models.addField(
      id,
      { name: "amount", type: "number", options: { min: 0 }, indexed: true },
      admin(),
    );
    contracts = await h.crm.models.addField(id, { name: "due", type: "date" }, admin());
    contracts = await h.crm.models.addField(id, { name: "signed_at", type: "datetime" }, admin());
    contracts = await h.crm.models.addField(id, { name: "active", type: "boolean" }, admin());
    contracts = await h.crm.models.addField(
      id,
      {
        name: "kind",
        type: "select",
        options: { options: ["rent", "sale"] },
        defaultValue: "rent",
      },
      admin(),
    );
    contracts = await h.crm.models.addField(
      id,
      { name: "tags", type: "multiselect", options: { options: ["a", "b", "c"] } },
      admin(),
    );
    contracts = await h.crm.models.addField(
      id,
      { name: "contact", type: "email", unique: true },
      admin(),
    );
    contracts = await h.crm.models.addField(id, { name: "site", type: "url" }, admin());
    contracts = await h.crm.models.addField(id, { name: "hotline", type: "phone" }, admin());
    contracts = await h.crm.models.addField(id, { name: "notes", type: "textarea" }, admin());
    contracts = await h.crm.models.addField(
      id,
      { name: "client", type: "relation", options: { target: "clients" } },
      admin(),
    );
    contracts = await h.crm.models.update(
      id,
      { titleField: "title", defaultColumns: ["title", "amount", "kind"] },
      admin(),
    );

    expect(contracts.fields.map((field) => field.name)).toEqual([
      "title",
      "amount",
      "due",
      "signed_at",
      "active",
      "kind",
      "tags",
      "contact",
      "site",
      "hotline",
      "notes",
      "client",
    ]);
    expect(contracts.fields.find((field) => field.name === "contact")).toMatchObject({
      unique: true,
      indexed: true,
    });
    expect(contracts.fields.find((field) => field.name === "client")?.options).toEqual({
      target: "mdl_clients",
      multiple: false,
    });
    expect(contracts.fields.find((field) => field.name === "title")?.label).toBe("Title");
    expect(contracts.revision).toBe(14);
    expect(tables()).toEqual(before);
  });

  test("refuses names and slugs that would collide with the engine", async () => {
    const id = contracts.id;
    for (const name of [
      "id",
      "owner_id",
      "external_id",
      "lifecycle",
      "created_at",
      "version",
      "related",
    ]) {
      await expect(
        h.crm.models.addField(id, { name, type: "text" }, admin()),
      ).rejects.toMatchObject({ status: 422 });
    }
    await expect(
      h.crm.models.addField(id, { name: "Title", type: "text" }, admin()),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      h.crm.models.addField(id, { name: "title", type: "text" }, admin()),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      h.crm.models.addField(id, { name: "x", type: "richText" as never }, admin()),
    ).rejects.toMatchObject({ status: 422 });
    for (const slug of [
      "clients",
      "users",
      "webhooks",
      "records",
      "models",
      "outbox",
      "Bad Slug",
    ]) {
      await expect(
        h.crm.models.create({ singular: "X", plural: "Xs", slug }, admin()),
      ).rejects.toMatchObject({ status: 422 });
    }
    await expect(
      h.crm.models.create({ singular: "Umowa", plural: "Umowy" }, admin()),
    ).rejects.toMatchObject({ status: 409, details: { fields: { slug: "is already used" } } });
    await expect(
      h.crm.models.addField(id, { name: "nope", type: "textarea", unique: true }, admin()),
    ).rejects.toThrow(/cannot be unique/);
    await expect(
      h.crm.models.addField(
        id,
        { name: "nope", type: "multiselect", indexed: true, options: { options: ["a"] } },
        admin(),
      ),
    ).rejects.toThrow(/cannot be indexed/);
    await expect(
      h.crm.models.addField(
        id,
        { name: "nope", type: "relation", options: { target: "nowhere" } },
        admin(),
      ),
    ).rejects.toThrow(/active model/);
    await expect(h.crm.models.update(id, { titleField: "tags" }, admin())).rejects.toThrow(
      /cannot name a record/,
    );
    await expect(
      h.crm.models.update(id, { defaultColumns: ["title", "ghost"] }, admin()),
    ).rejects.toThrow(/no active field named "ghost"/);
  });

  test("a field added by its label alone gets a free name made from it", async () => {
    const project = await h.crm.models.create({ singular: "Projekt", plural: "Projekty" }, admin());
    const add = async (label: string) =>
      (await h.crm.models.addField(project.id, { type: "text", label }, admin())).fields.at(-1);
    expect(await add("Tytuł umowy")).toMatchObject({ name: "tytul_umowy", label: "Tytuł umowy" });
    // Taken — by an active field, an archived one or a system key — is a suffix, not a refusal.
    expect((await add("Tytuł umowy"))?.name).toBe("tytul_umowy_2");
    const archived = await add("Stage");
    await h.crm.models.archiveField(project.id, archived?.id ?? "", admin());
    expect((await add("Stage"))?.name).toBe("stage_2");
    expect((await add("Owner ID"))?.name).toBe("owner_id_2");
    // Nothing to spell a name with, or a leading digit.
    expect((await add("Цена"))?.name).toBe("field");
    expect((await add("2024 budget"))?.name).toBe("f_2024_budget");
    // A name given is still the caller's, and still checked.
    await expect(
      h.crm.models.addField(
        project.id,
        { name: "owner_id", type: "text", label: "Owner" },
        admin(),
      ),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      h.crm.models.addField(project.id, { type: "text" }, admin()),
    ).rejects.toMatchObject({ status: 422 });
    await h.crm.models.archive(project.id, admin());
  });

  test("a change the data cannot take is refused with what is in the way, and nothing is half-made", async () => {
    const id = contracts.id;
    const model = contracts;
    const a = await h.crm.records.create(
      admin(),
      model,
      { data: { title: "Lease", amount: 1200, kind: "rent", tags: ["a", "c"] } },
      { source: "panel" },
    );
    const b = await h.crm.records.create(
      admin(),
      model,
      { data: { title: "Lease", amount: 300, kind: "sale" } },
      { source: "panel" },
    );
    const revision = (await h.crm.models.get(id))?.revision;

    // unique over duplicates
    const duplicate = await h.crm.models
      .updateField(id, "title", { unique: true }, admin())
      .catch((error: unknown) => error);
    expect(duplicate).toBeInstanceOf(CrmError);
    expect((duplicate as CrmError).status).toBe(409);
    expect((duplicate as CrmError).details).toEqual({ duplicates: [{ value: "Lease", count: 2 }] });

    // required without a default over records with no value
    const required = await h.crm.models
      .updateField(id, "due", { required: true }, admin())
      .catch((error: unknown) => error);
    expect((required as CrmError).status).toBe(409);
    expect((required as CrmError).details).toEqual({ records: 2 });
    await expect(
      h.crm.models.addField(id, { name: "must", type: "text", required: true }, admin()),
    ).rejects.toMatchObject({ status: 409, details: { records: 2 } });

    // an incompatible type
    const retype = await h.crm.models
      .updateField(id, "amount", { type: "boolean" }, admin())
      .catch((error: unknown) => error);
    expect((retype as CrmError).status).toBe(409);
    expect((retype as CrmError).message).toMatch(/cannot become yes \/ no/);

    // a compatible type whose values do not fit
    await h.crm.models.updateField(id, "site", {}, admin());
    const site = await h.crm.records.update(
      admin(),
      model,
      a.id as string,
      { data: { site: "https://example.com" } },
      { source: "panel" },
    );
    expect(site.site).toBe("https://example.com/");
    await h.crm.models.updateField(id, "site", { type: "text" }, admin());
    await h.crm.records.update(
      admin(),
      (await h.crm.models.get(id)) as ModelDefinition,
      a.id as string,
      { data: { site: "not a url" } },
      { source: "panel" },
    );
    const back = await h.crm.models
      .updateField(id, "site", { type: "url" } as never, admin())
      .catch((error: unknown) => error);
    expect((back as CrmError).status).toBe(409);
    expect((back as CrmError).details).toMatchObject({
      count: 1,
      conflicts: [{ id: a.id, message: expect.stringContaining("URL") }],
    });

    // a select choice still in use
    const choice = await h.crm.models
      .updateField(id, "kind", { options: { options: ["sale"] } }, admin())
      .catch((error: unknown) => error);
    expect((choice as CrmError).status).toBe(409);
    expect((choice as CrmError).details).toEqual({ records: 1, removed: ["rent"] });
    const tag = await h.crm.models
      .updateField(id, "tags", { options: { options: ["a", "b"] } }, admin())
      .catch((error: unknown) => error);
    expect((tag as CrmError).details).toEqual({ records: 1, removed: ["c"] });

    // None of the refusals moved the revision or touched a record; the one
    // change that went through (site → text) did, once.
    const after = await h.crm.models.get(id);
    expect(after?.revision).toBe((revision as number) + 1);
    expect(
      (await h.crm.records.get(admin(), after as ModelDefinition, a.id as string))?.record,
    ).toMatchObject({ title: "Lease", amount: 1200, kind: "rent", tags: ["a", "c"] });
    expect(
      (await h.crm.records.get(admin(), after as ModelDefinition, b.id as string))?.record,
    ).toMatchObject({ amount: 300 });
  });

  test("a change the data can take is applied to every record in one batch", async () => {
    const id = contracts.id;
    const model = (await h.crm.models.get(id)) as ModelDefinition;
    const { records } = await h.crm.records.list(admin(), model, { sort: "amount" });
    const a = records.find((record) => record.amount === 1200);
    const b = records.find((record) => record.amount === 300);

    // required with a default backfills the records that had nothing
    let next = await h.crm.models.addField(
      id,
      { name: "currency", type: "text", required: true, defaultValue: "PLN", indexed: true },
      admin(),
    );
    const currency = next.fields.find((field) => field.name === "currency");
    expect((await h.crm.records.get(admin(), next, a?.id as string))?.record.currency).toBe("PLN");
    expect(
      h.database
        .prepare(`SELECT COUNT(*) AS n FROM record_values WHERE field_id = ?`)
        .get(currency?.id as string),
    ).toEqual({ n: 2 });

    // number → text rewrites the representation
    next = await h.crm.models.updateField(id, "amount", { type: "text" }, admin());
    expect(next.fields.find((field) => field.name === "amount")?.type).toBe("text");
    expect((await h.crm.records.get(admin(), next, a?.id as string))?.record.amount).toBe("1200");
    expect(
      h.database
        .prepare(
          `SELECT value_text, value_number FROM record_values WHERE field_id = ? AND record_id = ?`,
        )
        .get(next.fields.find((field) => field.name === "amount")?.id as string, a?.id as string),
    ).toEqual({ value_text: "1200", value_number: null });

    // select → multiselect wraps every value
    next = await h.crm.models.updateField(id, "kind", { type: "multiselect" }, admin());
    expect((await h.crm.records.get(admin(), next, b?.id as string))?.record.kind).toEqual([
      "sale",
    ]);

    // unique once the duplicate is gone
    await h.crm.records.update(
      admin(),
      next,
      b?.id as string,
      { data: { title: "Sale" } },
      { source: "panel" },
    );
    next = await h.crm.models.updateField(id, "title", { unique: true }, admin());
    expect(next.fields.find((field) => field.name === "title")).toMatchObject({
      unique: true,
      indexed: true,
    });
    await expect(
      h.crm.records.create(admin(), next, { data: { title: "Sale" } }, { source: "panel" }),
    ).rejects.toMatchObject({ status: 409, details: { fields: { title: "is already used" } } });

    // label and order change nothing in the data
    next = await h.crm.models.updateField(
      id,
      "title",
      { label: "Tytuł", description: "Nazwa umowy" },
      admin(),
    );
    const order = next.fields
      .filter((field) => !field.archivedAt)
      .map((field) => field.id)
      .reverse();
    next = await h.crm.models.reorderFields(id, order, admin());
    expect(next.fields.filter((field) => !field.archivedAt).map((field) => field.id)).toEqual(
      order,
    );
    await expect(h.crm.models.reorderFields(id, order.slice(1), admin())).rejects.toMatchObject({
      status: 422,
    });
    expect((await h.crm.records.get(admin(), next, a?.id as string))?.record).toMatchObject({
      title: "Lease",
      amount: "1200",
      currency: "PLN",
    });
  });

  test("archiving keeps the data, removing an archived field drops it, a locked or active field refuses", async () => {
    const id = contracts.id;
    let model = (await h.crm.models.get(id)) as ModelDefinition;
    const a = (await h.crm.records.list(admin(), model, {})).records.find(
      (record) => record.title === "Lease",
    );
    const countBefore = h.database
      .prepare(`SELECT COUNT(*) AS n FROM records WHERE model_id = ?`)
      .get(id);

    await expect(h.crm.models.removeField(id, "tags", admin())).rejects.toMatchObject({
      status: 409,
    });
    model = await h.crm.models.archiveField(id, "tags", admin());
    expect(model.fields.find((field) => field.name === "tags")?.archivedAt).not.toBeNull();
    // Still in the row, no longer in the record the API answers.
    expect(
      JSON.parse(
        String(
          (
            h.database.prepare(`SELECT data FROM records WHERE id = ?`).get(a?.id as string) as {
              data: string;
            }
          ).data,
        ),
      ).tags,
    ).toEqual(["a", "c"]);
    expect((await h.crm.records.get(admin(), model, a?.id as string))?.record).not.toHaveProperty(
      "tags",
    );
    // Writing to an archived field is refused like an unknown one.
    await expect(
      h.crm.records.update(
        admin(),
        model,
        a?.id as string,
        { data: { tags: ["b"] } },
        { source: "panel" },
      ),
    ).rejects.toMatchObject({ status: 422 });

    model = await h.crm.models.restoreField(id, "tags", admin());
    expect((await h.crm.records.get(admin(), model, a?.id as string))?.record.tags).toEqual([
      "a",
      "c",
    ]);

    model = await h.crm.models.archiveField(id, "tags", admin());
    model = await h.crm.models.removeField(id, "tags", admin());
    expect(model.fields.some((field) => field.name === "tags")).toBe(false);
    expect(
      JSON.parse(
        String(
          (
            h.database.prepare(`SELECT data FROM records WHERE id = ?`).get(a?.id as string) as {
              data: string;
            }
          ).data,
        ),
      ),
    ).not.toHaveProperty("tags");
    expect(
      h.database.prepare(`SELECT COUNT(*) AS n FROM records WHERE model_id = ?`).get(id),
    ).toEqual(countBefore);
  });

  test("archiving a model keeps its records; removing one needs it empty and unreferenced", async () => {
    const id = contracts.id;
    let model = await h.crm.models.archive(id, admin());
    expect(model.archivedAt).not.toBeNull();
    expect((await h.crm.models.list()).some((entry) => entry.id === id)).toBe(false);
    expect(
      (await h.crm.models.list({ includeArchived: true })).some((entry) => entry.id === id),
    ).toBe(true);
    // Reads still work, writes do not.
    const page = await h.crm.records.list(admin(), model, {});
    expect(page.records.length).toBe(2);
    await expect(
      h.crm.records.create(admin(), model, { data: { title: "x" } }, { source: "panel" }),
    ).rejects.toMatchObject({ code: "model_archived" });
    await expect(
      h.crm.models.addField(id, { name: "late", type: "text" }, admin()),
    ).rejects.toMatchObject({ status: 409 });

    await expect(h.crm.models.remove(id, admin())).rejects.toMatchObject({
      status: 409,
      details: { records: 2 },
    });
    model = await h.crm.models.restore(id, admin());
    expect(model.archivedAt).toBeNull();

    // A model another model points to cannot go while the relation exists.
    let notes = await h.crm.models.create({ singular: "Note", plural: "Notes" }, admin());
    notes = await h.crm.models.addField(
      notes.id,
      { name: "about", type: "relation", options: { target: id, multiple: true } },
      admin(),
    );
    let empty = await h.crm.models.create({ singular: "Thing", plural: "Things" }, admin());
    notes = await h.crm.models.addField(
      notes.id,
      { name: "thing", type: "relation", options: { target: empty.slug } },
      admin(),
    );
    empty = await h.crm.models.archive(empty.id, admin());
    await expect(h.crm.models.remove(empty.id, admin())).rejects.toMatchObject({
      status: 409,
      details: { referrers: ["Notes → Thing"] },
    });
    await h.crm.models.archiveField(notes.id, "thing", admin());
    await h.crm.models.remove(empty.id, admin());
    expect(await h.crm.models.get(empty.id)).toBeNull();
    expect(
      h.database
        .prepare(`SELECT action FROM audit_events WHERE subject_id = ? ORDER BY id`)
        .all(empty.id),
    ).toEqual([
      { action: "model.created" },
      { action: "model.archived" },
      { action: "model.removed" },
    ]);
  });
});

describe("the model routes", () => {
  test("are administrative, session-only, and answer the whole model", async () => {
    const anna = await h.as(users.anna.id);
    const owner = await h.as(users.admin.id);

    expect((await h.call("/api/heyo-crm/models", anna)).status).toBe(403);
    expect(
      (
        await h.call(
          "/api/heyo-crm/models",
          jsonRequest("POST", { singular: "A", plural: "As" }, anna),
        )
      ).status,
    ).toBe(403);
    expect((await h.call("/api/heyo-crm/models")).status).toBe(401);

    const created = await h.call(
      "/api/heyo-crm/models",
      jsonRequest("POST", { singular: "Property", plural: "Properties", icon: "home" }, owner),
    );
    expect(created.status).toBe(201);
    const { model } = await body<{ model: ModelDefinition }>(created);
    expect(model.slug).toBe("properties");

    const withField = await h.call(
      `/api/heyo-crm/models/${model.id}/fields`,
      jsonRequest(
        "POST",
        { name: "address", type: "text", required: true, label: "Address" },
        owner,
      ),
    );
    expect(withField.status).toBe(201);
    expect(
      (await body<{ model: ModelDefinition }>(withField)).model.fields.map((field) => field.name),
    ).toEqual(["address"]);

    const bad = await h.call(
      `/api/heyo-crm/models/${model.id}/fields`,
      jsonRequest("POST", { name: "owner_id", type: "text" }, owner),
    );
    expect(bad.status).toBe(422);

    const patched = await h.call(
      `/api/heyo-crm/models/${model.id}`,
      jsonRequest("PATCH", { titleField: "address", defaultColumns: ["address"] }, owner),
    );
    expect(patched.status).toBe(200);
    expect((await body<{ model: ModelDefinition }>(patched)).model.titleField).toBe("address");

    const editable = await h.call(
      `/api/heyo-crm/models/${model.id}`,
      jsonRequest("PATCH", { editableColumns: ["address"] }, owner),
    );
    expect(editable.status).toBe(200);
    expect((await body<{ model: ModelDefinition }>(editable)).model.editableColumns).toEqual([
      "address",
    ]);
    expect(
      (
        await h.call(
          `/api/heyo-crm/models/${model.id}`,
          jsonRequest("PATCH", { editableColumns: "address" }, owner),
        )
      ).status,
    ).toBe(422);

    const field = (
      await body<{ model: ModelDefinition }>(
        await h.call(`/api/heyo-crm/models/${model.id}`, owner),
      )
    ).model.fields[0];
    expect(
      (
        await h.call(
          `/api/heyo-crm/models/${model.id}/fields/${field?.id}`,
          jsonRequest("PATCH", { label: "Street address" }, owner),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await h.call(
          `/api/heyo-crm/models/${model.id}/fields/${field?.id}/archive`,
          jsonRequest("POST", {}, owner),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await h.call(
          `/api/heyo-crm/models/${model.id}/fields/${field?.id}/restore`,
          jsonRequest("POST", {}, owner),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await h.call(
          `/api/heyo-crm/models/${model.id}/fields/reorder`,
          jsonRequest("POST", { order: [field?.id] }, owner),
        )
      ).status,
    ).toBe(200);

    const list = await body<{ models: ModelDefinition[] }>(
      await h.call("/api/heyo-crm/models", owner),
    );
    expect(list.models[0]?.slug).toBe("clients");
    expect(list.models.some((entry) => entry.slug === "properties")).toBe(true);

    // The panel sees the new model, with the fields and the revision, at once.
    const panel = await body<{
      models: { slug: string; revision: number; fields: { name: string }[] }[];
      fieldTypes: { type: string }[];
    }>(await h.call("/api/heyo-crm/panel", owner));
    const properties = panel.models.find((entry) => entry.slug === "properties");
    expect(properties?.fields.map((entry) => entry.name)).toEqual(["address"]);
    expect(properties?.revision).toBeGreaterThan(1);
    expect(panel.fieldTypes.map((entry) => entry.type)).toContain("relation");

    // Without a name the field is named after its label; without either it is refused.
    const labelled = await h.call(
      `/api/heyo-crm/models/${model.id}/fields`,
      jsonRequest("POST", { type: "date", label: "Next viewing" }, owner),
    );
    expect(labelled.status).toBe(201);
    expect(
      (await body<{ model: ModelDefinition }>(labelled)).model.fields.map((entry) => entry.name),
    ).toEqual(["address", "next_viewing"]);
    expect(
      (
        await h.call(
          `/api/heyo-crm/models/${model.id}/fields`,
          jsonRequest("POST", { type: "text" }, owner),
        )
      ).status,
    ).toBe(422);

    expect(
      (await h.call(`/api/heyo-crm/models/${model.id}`, jsonRequest("DELETE", {}, owner))).status,
    ).toBe(409);
    expect(
      (await h.call(`/api/heyo-crm/models/${model.id}/archive`, jsonRequest("POST", {}, owner)))
        .status,
    ).toBe(200);
    expect(
      (await h.call(`/api/heyo-crm/models/${model.id}`, jsonRequest("DELETE", {}, owner))).status,
    ).toBe(204);
    expect((await h.call(`/api/heyo-crm/models/${model.id}`, owner)).status).toBe(404);
  });
});
