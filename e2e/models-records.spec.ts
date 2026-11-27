import { expect, storageStatePath, test } from "./helpers/accounts";
import { errorCode, panelPath, type Api } from "./helpers/api";
import { count, query } from "./helpers/db";
import { importCsv } from "./helpers/imports";
import { Saas } from "./helpers/saas";

/**
 * E2E-04 — a model configured in the panel; E2E-05 — a client
 * added and edited by hand; E2E-14 — selection scopes, the archive and
 * deleting for good. The model is made through the settings screens and the field
 * dialog; its records through the generated form; the rules — unique over
 * duplicates, a refused type change, the system names, the stale revision
 * — through the API with the database as the witness.
 */
test.describe.configure({ mode: "serial" });

interface Model {
  id: string;
  slug: string;
  revision: number;
  fields: {
    id: string;
    name: string;
    type: string;
    label: string;
    unique: boolean;
    required: boolean;
    archivedAt: string | null;
  }[];
}
interface Client {
  id: string;
  name: string;
  version: number;
  owner_id: string | null;
  lifecycle: string;
  [key: string]: unknown;
}

const umowy = { id: "", revision: 0 };

async function modelBySlug(api: Api, slug: string): Promise<Model> {
  const answer = await api.get<{ models: Model[] }>("/models", { archived: true });
  const found = answer.body.models.find((model) => model.slug === slug);
  expect(found, `model ${slug}`).toBeTruthy();
  return found as Model;
}

test.describe("E2E-04 — a model configured in the panel", () => {
  test.use({ storageState: storageStatePath("admin") });

  test("Settings → Models → New model → fields of every type, including a relation to Clients, without a deploy @cross-browser", async ({
    page,
    apiAs,
  }) => {
    const admin = await apiAs("admin");
    await page.goto(`${panelPath}/settings/models`);
    await page.getByRole("button", { name: "New model" }).first().click();
    const dialog = page.getByRole("dialog", { name: "New model" });
    await dialog.getByLabel("Singular").fill("Umowa");
    await dialog.getByLabel("Plural").fill("Umowy");
    await dialog.getByRole("button", { name: "Create model" }).click();
    await page.waitForURL(/\/settings\/models\/mdl_/);
    umowy.id = /\/settings\/models\/(mdl_[A-Za-z0-9]+)/.exec(page.url())?.[1] as string;

    // The fields are added in place, a row each, and saved together. A
    // field asks for its label; the engine makes the name from it.
    const add = async (
      type: string,
      label: string,
      extra?: (row: ReturnType<typeof page.locator>) => Promise<void>,
    ) => {
      await page.getByRole("button", { name: "Add field" }).first().click();
      // A new field opens in place, with its label to type and its type
      // to pick from a tile each.
      const row = page.locator('[data-field-row="new"]').last();
      await row.getByLabel("Label").fill(label);
      await row.getByRole("button", { name: type, exact: true }).click();
      if (extra) await extra(row);
    };
    // Choices are a list: Enter after one adds the next.
    const choices = async (row: ReturnType<typeof page.locator>, labels: string[]) => {
      for (const [index, label] of labels.entries()) {
        if (index > 0) await row.getByLabel(`Choice ${index}`, { exact: true }).press("Enter");
        await row.getByLabel(`Choice ${index + 1}`, { exact: true }).fill(label);
      }
    };
    await add("Text", "Title", async (row) => {
      await row.getByRole("checkbox", { name: "Required" }).check();
    });
    await add("Number", "Amount", async (row) => {
      await row.getByRole("checkbox", { name: "Indexed" }).check();
    });
    await add("Date", "Due");
    await add("Yes / no", "Active");
    await add("Select", "Kind", (row) => choices(row, ["Rent", "Sale"]));
    await add("Multi-select", "Tags", (row) => choices(row, ["a", "b", "c"]));
    await add("Relation", "Client");
    await expect(page.getByText("unsaved", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Save" }).click();
    // Toasts stack; the rows leaving their draft state are the durable witness.
    await expect(page.locator('[data-field-row="new"]')).toHaveCount(0);
    await expect(page.getByText("unsaved", { exact: true })).toBeHidden();

    const model = await modelBySlug(admin, "umowy");
    expect(model.fields.map((field) => [field.name, field.type])).toEqual([
      ["title", "text"],
      ["amount", "number"],
      ["due", "date"],
      ["active", "boolean"],
      ["kind", "select"],
      ["tags", "multiselect"],
      ["client", "relation"],
    ]);
    umowy.revision = model.revision;
    const titled = await admin.patch(`/models/${umowy.id}`, {
      titleField: "title",
      defaultColumns: ["title", "amount", "kind", "client"],
    });
    expect(titled.status).toBe(200);

    // In the sidebar, with a working form and table — no deploy happened.
    await page.goto(panelPath);
    const sidebar = page.getByRole("complementary");
    await expect(sidebar.getByRole("link", { name: "Umowy" })).toBeVisible();
    await sidebar.getByRole("link", { name: "Umowy" }).click();
    await expect(page.getByText("No umowy yet")).toBeVisible();
    await page.getByRole("button", { name: "New umowa" }).first().click();
    await page.getByRole("textbox", { name: "Title" }).fill("Lease of the warehouse");
    await page
      .getByRole("textbox", { name: "Amount" })
      .or(page.getByRole("spinbutton", { name: "Amount" }))
      .fill("1200");
    await page.getByRole("combobox", { name: "Kind" }).click();
    await page.getByRole("option", { name: "Rent" }).click();
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Created.")).toBeVisible();
    await page.waitForURL(/\/m\/umowy\/rec_/);

    const saved = query<{ data: string }>(
      "SELECT data FROM records WHERE model_id = ? ORDER BY created_at DESC LIMIT 1",
      [umowy.id],
    )[0];
    expect(JSON.parse(saved?.data ?? "{}")).toMatchObject({
      title: "Lease of the warehouse",
      amount: 1200,
      kind: "rent",
    });
  });

  test("typed values, server-side filters and sorting; a label or order change keeps the data; archiving a field is not a DELETE", async ({
    apiAs,
    people,
  }) => {
    const admin = await apiAs("admin");
    const client = await admin.post<Client>("/clients", {
      data: { name: "Umowy Client", email: "umowy-client@example.test" },
    });
    const model = await modelBySlug(admin, "umowy");
    const make = (title: string, amount: string, active: string, tags: string[], due?: string) =>
      admin.post<Record<string, unknown>>("/records/umowy", {
        data: {
          title,
          amount,
          active,
          kind: "sale",
          tags,
          client: client.body.id,
          ...(due ? { due } : {}),
        },
        schemaRevision: model.revision,
      });
    const a = await make("Second", "250.5", "yes", ["a"], "2026-03-01");
    const b = await make("Third", "99", "no", ["a", "b"]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(a.body).toMatchObject({ amount: 250.5, active: true, tags: ["a"], due: "2026-03-01" });
    expect(b.body.active).toBe(false);
    expect((await make("Bad", "not-a-number", "yes", [])).status).toBe(422);
    expect((await make("", "1", "yes", [])).status).toBe(422);

    const byAmount = await admin.get<{ total: number; records: { title: string }[] }>(
      "/records/umowy",
      {
        filter: JSON.stringify([{ field: "amount", op: "gte", value: "100" }]),
        sort: "-amount",
        count: true,
      },
    );
    expect(byAmount.body.total).toBe(2);
    expect(byAmount.body.records.map((record) => record.title)).toEqual([
      "Lease of the warehouse",
      "Second",
    ]);
    // The form left `active` unset on the lease; only "Second" is both.
    const filtered = await admin.get<{ total: number; records: { title: string }[] }>(
      "/records/umowy",
      {
        filter: JSON.stringify([
          { field: "amount", op: "gte", value: "100" },
          { field: "active", op: "eq", value: true },
        ]),
        sort: "-amount",
        count: true,
      },
    );
    expect(filtered.body.total).toBe(1);
    expect(filtered.body.records.map((record) => record.title)).toEqual(["Second"]);
    const related = await admin.get<{ related: Record<string, { title: string }> }>(
      "/records/umowy",
      { filter: JSON.stringify([{ field: "client", op: "eq", value: client.body.id }]) },
    );
    expect(Object.values(related.body.related)[0]?.title).toBe("Umowy Client");

    // A label and an order change: the data is untouched.
    const before = query("SELECT id, data FROM records WHERE model_id = ? ORDER BY id", [umowy.id]);
    expect(
      (await admin.patch(`/models/${umowy.id}/fields/amount`, { label: "Kwota" })).status,
    ).toBe(200);
    const idOf = (name: string) =>
      (await_fields.find((field) => field.name === name) as { id: string }).id;
    const await_fields = (await modelBySlug(admin, "umowy")).fields;
    expect(
      (
        await admin.post(`/models/${umowy.id}/fields/reorder`, {
          order: ["amount", "title", "due", "active", "kind", "tags", "client"].map(idOf),
        })
      ).status,
    ).toBe(200);
    expect(
      query("SELECT id, data FROM records WHERE model_id = ? ORDER BY id", [umowy.id]),
    ).toEqual(before);
    const after = await modelBySlug(admin, "umowy");
    expect(after.fields[0]?.name).toBe("amount");
    expect(after.fields[0]?.label).toBe("Kwota");

    // Archiving the field: no DELETE, the value is still in the row.
    const records = count("SELECT 1 FROM records WHERE model_id = ?", [umowy.id]);
    expect((await admin.post(`/models/${umowy.id}/fields/tags/archive`)).status).toBe(200);
    expect(count("SELECT 1 FROM records WHERE model_id = ?", [umowy.id])).toBe(records);
    expect(
      query<{ data: string }>("SELECT data FROM records WHERE id = ?", [String(b.body.id)])[0]
        ?.data,
    ).toContain('"tags"');
    const read = await admin.get<Record<string, unknown>>(`/records/umowy/${String(b.body.id)}`);
    expect(read.body).not.toHaveProperty("tags");
    expect((await admin.post(`/models/${umowy.id}/fields/tags/restore`)).status).toBe(200);
    void people;
  });

  test("unique over duplicates and an incompatible type change are refused with the conflict named; system names cannot be taken; a stale form does not save", async ({
    apiAs,
  }) => {
    const admin = await apiAs("admin");
    const model = await modelBySlug(admin, "umowy");
    // Two records share a city: unique on it is refused and says so.
    expect(
      (
        await admin.post(`/models/${umowy.id}/fields`, {
          name: "city",
          type: "text",
          label: "City",
        })
      ).status,
    ).toBe(201);
    const two = (
      await admin.get<{ records: { id: string }[] }>("/records/umowy", {
        limit: 2,
        sort: "created_at",
      })
    ).body.records;
    for (const record of two)
      expect(
        (await admin.patch(`/records/umowy/${record.id}`, { data: { city: "Łódź" } })).status,
      ).toBe(200);
    const unique = await admin.patch(`/models/${umowy.id}/fields/city`, { unique: true });
    expect(unique.status).toBe(409);
    expect((unique.body as { error: { message: string } }).error.message).toMatch(
      /duplicate|share|unique/i,
    );
    expect(
      (await modelBySlug(admin, "umowy")).fields.find((field) => field.name === "city")?.unique,
    ).toBe(false);
    // Titles are distinct: unique on title is applied.
    expect((await admin.patch(`/models/${umowy.id}/fields/title`, { unique: true })).status).toBe(
      200,
    );
    // "Second" exists: a second "Second" is refused.
    expect((await admin.post("/records/umowy", { data: { title: "Second" } })).status).toBe(409);

    // A type the stored values cannot take.
    const typed = await admin.patch(`/models/${umowy.id}/fields/title`, { type: "number" });
    expect(typed.status).toBe(409);
    expect(
      (await modelBySlug(admin, "umowy")).fields.find((field) => field.name === "title")?.type,
    ).toBe("text");

    // System names: not for a field of the user's, not even on Clients.
    for (const name of [
      "owner_id",
      "external_id",
      "lifecycle",
      "created_at",
      "id",
      "version",
      "archived_at",
    ]) {
      const answer = await admin.post(`/models/${umowy.id}/fields`, {
        name,
        type: "text",
        label: name,
      });
      expect(answer.status, name).toBe(422);
    }
    const clients = await modelBySlug(admin, "clients");
    expect((await admin.delete(`/models/${clients.id}/fields/name`)).status).toBeGreaterThanOrEqual(
      400,
    );
    expect(
      (await admin.patch(`/models/${clients.id}/fields/email`, { name: "mail" })).status,
    ).toBeGreaterThanOrEqual(400);
    expect((await admin.post(`/models/${clients.id}/archive`)).status).toBeGreaterThanOrEqual(400);

    // A form opened before the schema moved does not write by the old definition.
    const stale = await admin.post("/records/umowy", {
      data: { title: "From an old form" },
      schemaRevision: model.revision - 1,
    });
    expect(stale.status).toBe(409);
    expect(errorCode(stale)).toBe("schema_conflict");
    expect(
      count(
        "SELECT 1 FROM records WHERE model_id = ? AND json_extract(data, '$.title') = 'From an old form'",
        [umowy.id],
      ),
    ).toBe(0);
  });

  test("a relation never shows a salesperson what is not theirs; deleting a used target is refused until it is unlinked", async ({
    apiAs,
    people,
  }) => {
    const admin = await apiAs("admin");
    const anna = await apiAs("anna");
    const annas = await admin.post<Client>("/clients", {
      data: { name: "Umowy Anna", email: "umowy-anna@example.test" },
    });
    expect(
      (
        await admin.post("/allocations", {
          model: "clients",
          kind: "assign",
          to: people.anna.id,
          ids: [annas.body.id],
        })
      ).status,
    ).toBe(201);
    const pool = (
      await admin.get<{ records: Client[] }>("/clients", { search: "Umowy Client", limit: 1 })
    ).body.records[0] as Client;

    // Anna may link to her own client, not to the pool's; and a contract
    // of the administrator's that points at the pool's client shows her an
    // id, not a title.
    expect(
      (await anna.post("/records/umowy", { data: { title: "Anna's own", client: annas.body.id } }))
        .status,
    ).toBe(201);
    const refused = await anna.post("/records/umowy", {
      data: { title: "Not hers", client: pool.id },
    });
    expect(refused.status).toBe(422);
    const page = await anna.get<{
      records: Record<string, unknown>[];
      related: Record<string, unknown>;
    }>("/records/umowy", { limit: 100 });
    expect(page.body.related).not.toHaveProperty(pool.id);
    expect(JSON.stringify(page.body)).not.toContain("Umowy Client");
    // The relation picker's search is the same seal.
    const search = await anna.get<{ records: Client[] }>("/clients", { search: "Umowy Client" });
    expect(search.body.records).toEqual([]);

    // The used target: archive is fine, deleting for good is not while it is linked.
    expect((await admin.post(`/clients/${pool.id}/archive`)).status).toBe(200);
    const blocked = await admin.delete(`/clients/${pool.id}`);
    expect(blocked.status).toBe(409);
    expect(count("SELECT 1 FROM records WHERE id = ?", [pool.id])).toBe(1);
    expect((await admin.post(`/clients/${pool.id}/restore`)).status).toBe(200);
  });
});

test.describe("E2E-05 — a client by hand", () => {
  const made = { admins: "", annas: "" };

  test("the administrator's client lands in the pool; Anna's is hers whatever the payload says", async ({
    apiAs,
    people,
  }) => {
    const admin = await apiAs("admin");
    const anna = await apiAs("anna");
    const a = await admin.post<Client>("/clients", {
      data: { name: "Hand Admin", email: "hand-admin@example.test" },
    });
    expect(a.status).toBe(201);
    expect(a.body.owner_id).toBeNull();
    made.admins = a.body.id;
    const b = await anna.post<Client>("/clients", {
      data: { name: "Hand Anna", email: "hand-anna@example.test" },
    });
    expect(b.body.owner_id).toBe(people.anna.id);
    made.annas = b.body.id;
    expect(
      (await anna.post("/clients", { data: { name: "Hand Smuggled" }, owner_id: people.bartek.id }))
        .status,
    ).toBe(403);
    expect(
      (await anna.post("/clients", { data: { name: "Hand Smuggled" }, owner_id: null })).status,
    ).toBe(403);
  });

  test("the same validation in the form and in the API: a bad email, a missing name, a normalised duplicate; two empty emails are fine", async ({
    pageAs,
    apiAs,
  }) => {
    const admin = await apiAs("admin");
    expect((await admin.post("/clients", { data: { name: "No Email One" } })).status).toBe(201);
    expect((await admin.post("/clients", { data: { name: "No Email Two" } })).status).toBe(201);
    expect(
      (await admin.post("/clients", { data: { name: "Bad", email: "not-an-email" } })).status,
    ).toBe(422);
    expect(
      (await admin.post("/clients", { data: { email: "nameless@example.test" } })).status,
    ).toBe(422);
    expect(
      (await admin.post("/clients", { data: { name: "Dup", email: "  HAND-ADMIN@Example.TEST " } }))
        .status,
    ).toBe(409);

    const page = await pageAs("admin");
    await page.goto(`${panelPath}/clients/new`);
    await page.getByRole("textbox", { name: "Name" }).fill("Hand Form");
    await page.getByRole("textbox", { name: "Email" }).fill("hand-admin@example.test");
    await page.getByRole("button", { name: "Save" }).click();
    // The server's sentence, under the field; the draft is kept.
    await expect(page.getByText(/already|taken|unique|exists/i).first()).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Name" })).toHaveValue("Hand Form");
    await page.getByRole("textbox", { name: "Email" }).fill("hand-form@example.test");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Created.")).toBeVisible();
    await page.waitForURL(/\/clients\/rec_/);
  });

  test("Anna changes status, next contact and a note; lifecycle is read-only in the form and refused in PATCH; leaving unsaved work asks first @cross-browser", async ({
    pageAs,
    apiAs,
  }) => {
    const anna = await apiAs("anna");
    const page = await pageAs("anna");
    await page.goto(`${panelPath}/clients/${made.annas}`);
    // Read-only fields are values on the card, not controls.
    await expect(page.locator('output[aria-label="Lifecycle"]')).toBeVisible();
    await expect(page.getByRole("combobox", { name: "Lifecycle" })).toHaveCount(0);
    await expect(page.getByRole("textbox", { name: "External ID" })).toHaveCount(0);

    await page.getByRole("combobox", { name: "Status" }).click();
    await page.getByRole("option", { name: "in-contact" }).click();
    await page.getByRole("textbox", { name: "Notes" }).fill("Called on Monday.");
    await expect(page.getByText("unsaved")).toBeVisible();
    // Leaving asks first; staying keeps the draft.
    await page.getByRole("complementary").getByRole("link", { name: "My clients" }).click();
    const leave = page.getByRole("dialog", { name: "Leave without saving?" });
    await expect(leave).toBeVisible();
    await leave
      .getByRole("button", { name: "Cancel" })
      .or(leave.getByRole("button", { name: /Stay|Keep/ }))
      .first()
      .click();
    await expect(page.getByRole("textbox", { name: "Notes" })).toHaveValue("Called on Monday.");

    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Saved.")).toBeVisible();
    await page.reload();
    await expect(page.getByRole("textbox", { name: "Notes" })).toHaveValue("Called on Monday.");
    await expect(page.getByRole("combobox", { name: "Status" })).toContainText("in-contact");
    const row = query<{ data: string; lifecycle: string }>(
      "SELECT data, lifecycle FROM records WHERE id = ?",
      [made.annas],
    )[0];
    expect(JSON.parse(row?.data ?? "{}")).toMatchObject({
      status: "in-contact",
      notes: "Called on Monday.",
    });

    const current = await anna.get<Client>(`/clients/${made.annas}`);
    expect(
      (
        await anna.patch(`/clients/${made.annas}`, {
          data: { lifecycle: "paying" },
          version: current.body.version,
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await anna.patch(`/clients/${made.annas}`, {
          lifecycle: "paying",
          version: current.body.version,
        })
      ).status,
    ).toBe(422);
    expect(
      query<{ lifecycle: string }>("SELECT lifecycle FROM records WHERE id = ?", [made.annas])[0]
        ?.lifecycle,
    ).toBe("lead");
  });

  test("two edits of the same version: the second gets a conflict, the first stands", async ({
    apiAs,
  }) => {
    const admin = await apiAs("admin");
    const current = await admin.get<Client>(`/clients/${made.admins}`);
    const first = await admin.patch<Client>(`/clients/${made.admins}`, {
      data: { company: "First Co" },
      version: current.body.version,
    });
    const second = await admin.patch(`/clients/${made.admins}`, {
      data: { company: "Second Co" },
      version: current.body.version,
    });
    expect(first.status).toBe(200);
    expect(second.status).toBe(409);
    expect(errorCode(second)).toBe("version_conflict");
    expect(
      JSON.parse(
        query<{ data: string }>("SELECT data FROM records WHERE id = ?", [made.admins])[0]?.data ??
          "{}",
      ).company,
    ).toBe("First Co");
  });

  test("ticked clients are changed together, and a status is changed from its row, without opening a card", async ({
    pageAs,
  }) => {
    const status = (name: string) =>
      query<{ status: string }>(
        "SELECT json_extract(data, '$.status') AS status FROM records WHERE json_extract(data, '$.name') = ?",
        [name],
      )[0]?.status;
    const page = await pageAs("admin");
    await page.goto(`${panelPath}/clients?q=No%20Email`);
    await expect(page.getByText(/1–2 of 2/)).toBeVisible();

    // The ticks: one field, one value, every ticked record.
    await page.getByRole("checkbox", { name: "Select No Email One" }).check();
    await page.getByRole("checkbox", { name: "Select No Email Two" }).check();
    await expect(page.getByRole("button", { name: /^Allocate 2$/ })).toHaveCount(0);
    await page.getByRole("button", { name: "Change 2" }).click();
    const dialog = page.getByRole("dialog", { name: "Change 2 clients" });
    await expect(dialog.getByRole("combobox", { name: "Field 1" })).toContainText("Status");
    await dialog.getByRole("combobox", { name: "Status" }).click();
    await page.getByRole("option", { name: "interested" }).click();
    await dialog.getByRole("button", { name: "Apply to 2 clients" }).click();
    await expect(page.getByText("Changed Status on 2 clients.")).toBeVisible();
    expect([status("No Email One"), status("No Email Two")]).toEqual(["interested", "interested"]);

    // One row, in place: the table stays where it is.
    const inRow = page.getByRole("combobox", { name: "Status of No Email One" });
    await inRow.click();
    await page.getByRole("option", { name: "declined" }).click();
    await expect(inRow).toContainText("declined");
    // The row shows the pick at once; the database is what says it was saved.
    await expect.poll(() => status("No Email One")).toBe("declined");
    await expect(page).toHaveURL(/\/clients\?q=No/);
  });

  test("To contact shows Anna today's and the overdue, none of Bartek's; search, filter and sort run over the whole book", async ({
    pageAs,
    apiAs,
    people,
  }) => {
    const anna = await apiAs("anna");
    const bartek = await apiAs("bartek");
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const nextWeek = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
    const mine = async (name: string, due: string) => {
      const created = await anna.post<Client>("/clients", {
        data: {
          name,
          email: `${name.toLowerCase().replaceAll(" ", "-")}@example.test`,
          next_contact_at: due,
        },
      });
      expect(created.status).toBe(201);
      return created.body;
    };
    const dueToday = await mine("Due Today", today);
    const overdue = await mine("Due Yesterday", yesterday);
    const later = await mine("Due Next Week", nextWeek);
    const his = await bartek.post<Client>("/clients", {
      data: { name: "Bartek Due Today", email: "bartek-due@example.test", next_contact_at: today },
    });
    expect(his.status).toBe(201);

    const view = await anna.get<{ records: Client[] }>("/clients", {
      view: "to-contact",
      limit: 100,
    });
    const ids = view.body.records.map((record) => record.id);
    expect(ids).toContain(dueToday.id);
    expect(ids).toContain(overdue.id);
    expect(ids).not.toContain(later.id);
    expect(ids).not.toContain(his.body.id);

    const page = await pageAs("anna");
    await page.goto(`${panelPath}/clients/to-contact`);
    await expect(page.getByRole("row", { name: /Due Today/ })).toBeVisible();
    await expect(page.getByRole("row", { name: /Due Yesterday/ })).toBeVisible();
    await expect(page.getByRole("row", { name: /Due Next Week/ })).toHaveCount(0);
    await expect(page.getByRole("row", { name: /Bartek Due/ })).toHaveCount(0);

    // Her book has to be bigger than a page for this to mean anything;
    // when this file runs alone it is not yet, so it is made so.
    while (
      (await anna.get<{ total: number }>("/clients", { count: true, limit: 1 })).body.total <= 25
    ) {
      const n = count("SELECT 1 FROM records WHERE owner_id = ?", [people.anna.id]);
      expect(
        (
          await anna.post("/clients", {
            data: { name: `Filler ${n}`, email: `filler-${n}@example.test` },
          })
        ).status,
      ).toBe(201);
    }
    const total = (await anna.get<{ total: number }>("/clients", { count: true, limit: 1 })).body
      .total;
    expect(total).toBeGreaterThan(25);
    // Clients only: a record of another model she made is hers too, but it is not in this table.
    expect(total).toBe(
      count(
        "SELECT 1 FROM records WHERE owner_id = ? AND archived_at IS NULL AND model_id = (SELECT id FROM models WHERE slug = 'clients')",
        [people.anna.id],
      ),
    );
    const searched = await anna.get<{ records: Client[]; total: number }>("/clients", {
      search: "Due Next",
      count: true,
    });
    expect(searched.body.records.map((record) => record.id)).toEqual([later.id]);
    const sorted = await anna.get<{ records: { next_contact_at: string | null }[] }>("/clients", {
      sort: "next_contact_at",
      filter: JSON.stringify([{ field: "next_contact_at", op: "exists" }]),
      limit: 3,
    });
    expect(sorted.body.records.map((record) => record.next_contact_at)).toEqual([
      yesterday,
      today,
      nextWeek,
    ]);
    await page.goto(`${panelPath}/clients`);
    await page.getByRole("searchbox", { name: /Search clients/ }).fill("Due Next");
    await expect(page.getByRole("row", { name: /Due Next Week/ })).toBeVisible();
    await expect(page.getByText(/1–1 of 1/)).toBeVisible();
  });
});

test.describe("E2E-14 — selection scopes, the archive and deleting for good", () => {
  test.use({ storageState: storageStatePath("admin") });

  test("an overwrite touches existing clients without making any; a page's ticks and 'all matching' are different scopes; allocation from an import skips the owned", async ({
    page,
    apiAs,
    people,
  }) => {
    const admin = await apiAs("admin");
    const rows = Array.from(
      { length: 30 },
      (_, index) => `Scoped ${String(index + 1).padStart(2, "0")},scoped-${index + 1}@example.test`,
    );
    const first = await importCsv(admin, {
      csv: `name,email\n${rows.join("\n")}\n`,
      fileName: "e2e-14-first.csv",
    });
    expect(first).toMatchObject({ status: "completed", created: 30 });
    const ids = (
      await admin.get<{ records: { id: string }[] }>("/clients", {
        import: first.id,
        sort: "created_at",
        limit: 100,
      })
    ).body.records.map((record) => record.id);
    expect(ids).toHaveLength(30);
    // The second file overwrites the first ten and creates nothing: it
    // only corrects what exists, so its records are exactly those ten.
    const second = await importCsv(admin, {
      csv: `email,company\n${Array.from({ length: 10 }, (_, index) => `scoped-${index + 1}@example.test,Corrected`).join("\n")}\nscoped-nobody@example.test,Ghost\n`,
      fileName: "e2e-14-second.csv",
      policy: { duplicates: "update", matchField: "email", create: false },
    });
    expect(second).toMatchObject({ status: "completed", created: 0, updated: 10, skipped: 1 });
    expect(
      count(
        "SELECT 1 FROM records WHERE json_extract(data, '$.email') = 'scoped-nobody@example.test'",
      ),
    ).toBe(0);
    expect(
      count(
        "SELECT 1 FROM records WHERE json_extract(data, '$.company') = 'Corrected' AND json_extract(data, '$.name') LIKE 'Scoped %'",
      ),
    ).toBe(10);
    expect(count("SELECT 1 FROM records WHERE json_extract(data, '$.name') LIKE 'Scoped %'")).toBe(
      30,
    );

    // The page: 25 ticked; then "all 30 matching" as a second, explicit step.
    await page.goto(`${panelPath}/clients?import=${first.id}`);
    await expect(page.getByText(/1–25 of 30/)).toBeVisible();
    await page.getByRole("checkbox", { name: "Select every row on this page" }).check();
    await expect(page.getByText("25", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("selected", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Select all 30 matching" }).click();
    await expect(page.getByText("matching selected")).toBeVisible();
    await expect(page.getByText("30", { exact: true }).first()).toBeVisible();
    // Change and Archive work on the page's ticks and on "all matching" alike.
    await page.getByRole("button", { name: "Clear selection" }).click();

    // Five owned, then an allocation from the second import skips them.
    expect(
      (
        await admin.post("/allocations", {
          model: "clients",
          kind: "assign",
          to: people.anna.id,
          ids: ids.slice(0, 5),
          idempotencyKey: "e2e-14-five",
        })
      ).status,
    ).toBe(201);
    const preview = await admin.post<{ available: number }>("/allocations/preview", {
      model: "clients",
      kind: "assign",
      to: people.bartek.id,
      count: 1,
      scope: { import: second.id },
    });
    expect(preview.body.available).toBe(5);
    const named = await admin.post("/allocations", {
      model: "clients",
      kind: "assign",
      to: people.bartek.id,
      ids: ids.slice(0, 10),
      idempotencyKey: "e2e-14-named",
    });
    expect(named.status).toBe(409);
    expect(
      query<{ owner_id: string }>("SELECT owner_id FROM records WHERE id = ?", [
        ids[0] as string,
      ])[0]?.owner_id,
    ).toBe(people.anna.id);
    const rest = await admin.post<{ batch: { assigned: number } }>("/allocations", {
      model: "clients",
      kind: "assign",
      to: people.bartek.id,
      count: 5,
      scope: { import: second.id },
      idempotencyKey: "e2e-14-rest",
    });
    expect(rest.body.batch.assigned).toBe(5);
  });

  test("an archived client is out of allocation, the sales numbers and event matching; restoring makes no new record; archiving sends client.archived", async ({
    apiAs,
    playwright,
    harness,
    people,
  }) => {
    const admin = await apiAs("admin");
    const key = await admin.post<{ key: string }>("/auth/api-keys", {
      name: "e2e-14",
      scopes: ["events:write"],
    });
    const saas = await Saas.connect(playwright, harness.mainUrl, key.body.key);

    const created = await admin.post<Client>("/clients", {
      data: { name: "Archive Me", email: "archive-me@example.test" },
    });
    expect(
      (
        await admin.post("/allocations", {
          model: "clients",
          kind: "assign",
          to: people.anna.id,
          ids: [created.body.id],
        })
      ).status,
    ).toBe(201);
    const beforeSales = (
      await admin.get<{ team: { user: { id: string }; allocated: number }[] }>("/sales")
    ).body.team.find((row) => row.user.id === people.anna.id)?.allocated;
    const outbox = count("SELECT 1 FROM outbox WHERE type = 'client.archived'");
    expect((await admin.post(`/clients/${created.body.id}/archive`)).status).toBe(200);
    expect(count("SELECT 1 FROM outbox WHERE type = 'client.archived'")).toBe(outbox + 1);
    const afterSales = (
      await admin.get<{ team: { user: { id: string }; allocated: number }[] }>("/sales")
    ).body.team.find((row) => row.user.id === people.anna.id)?.allocated;
    expect(afterSales).toBe((beforeSales as number) - 1);

    const event = await saas.report({
      id: "e2e-14:archived",
      type: "registered",
      occurred_at: new Date().toISOString(),
      client: { email: "archive-me@example.test" },
    });
    expect(event.body.event.status).toBe("unmatched");
    const records = count("SELECT 1 FROM records");
    expect((await admin.post(`/clients/${created.body.id}/restore`)).status).toBe(200);
    expect(count("SELECT 1 FROM records")).toBe(records);
    expect(
      query<{ owner_id: string }>("SELECT owner_id FROM records WHERE id = ?", [created.body.id])[0]
        ?.owner_id,
    ).toBe(people.anna.id);
  });

  test("deleting for good is the administrator's, after archiving, and removes the personal data everywhere the policy says", async ({
    apiAs,
    people,
  }) => {
    const admin = await apiAs("admin");
    const anna = await apiAs("anna");
    const created = await admin.post<Client>("/clients", {
      data: { name: "Forget Me", email: "forget-me@example.test", notes: "Private." },
    });
    const id = created.body.id;
    expect(
      (
        await admin.post("/allocations", {
          model: "clients",
          kind: "assign",
          to: people.anna.id,
          ids: [id],
          idempotencyKey: "e2e-14-forget",
        })
      ).status,
    ).toBe(201);

    expect((await anna.delete(`/clients/${id}`)).status).toBe(403);
    expect((await admin.delete(`/clients/${id}`)).status, "not before archiving").toBe(409);
    expect((await admin.post(`/clients/${id}/archive`)).status).toBe(200);
    expect((await admin.delete(`/clients/${id}`)).status).toBeLessThan(300);

    expect(count("SELECT 1 FROM records WHERE id = ?", [id])).toBe(0);
    expect(count("SELECT 1 FROM record_values WHERE record_id = ?", [id])).toBe(0);
    expect(count("SELECT 1 FROM timeline WHERE record_id = ?", [id])).toBe(0);
    // The batch history keeps the reference, not the person.
    expect(count("SELECT 1 FROM allocation_items WHERE record_id = ?", [id])).toBe(1);
    expect(count("SELECT 1 FROM allocation_batches WHERE idempotency_key = 'e2e-14-forget'")).toBe(
      1,
    );
    const everywhere = query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM webhook_deliveries WHERE request_body LIKE '%forget-me@example.test%'",
    )[0]?.n;
    expect(everywhere).toBe(0);
    expect((await admin.get(`/clients/${id}`)).status).toBe(404);
  });
});
