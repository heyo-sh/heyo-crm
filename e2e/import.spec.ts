import { expect, storageStatePath, test } from "./helpers/accounts";
import { errorCode, panelPath, type Api } from "./helpers/api";
import { count, query } from "./helpers/db";
import {
  clients250,
  clients262,
  clientsUpdate,
  csvCells,
  importCsv,
  importThroughPanel,
  semicolonBom,
  waitForImport,
  waitForResultScreen,
  type ImportJob,
} from "./helpers/imports";
import { Saas } from "./helpers/saas";

/**
 * E2E-06 — 250 clients through the panel; E2E-07 — bad rows, duplicates,
 * the odd CSV, the schema moving under a draft; E2E-08 — an update import
 * that changes one field and nothing else. The file lands in the local R2,
 * the batches go through the local queue consumer and the results are read
 * back from D1: the whole pipeline, on workerd.
 */
test.describe.configure({ mode: "serial" });

interface Row {
  row: number;
  status: string;
  recordId: string | null;
  reason: string | null;
}

async function rows(api: Api, id: string, status: string): Promise<Row[]> {
  const answer = await api.get<{ rows: Row[]; total: number }>(`/imports/${id}/rows`, {
    status,
    limit: 200,
  });
  expect(answer.status).toBe(200);
  return answer.body.rows;
}

test.describe("E2E-06 — 250 clients, through the panel", () => {
  test.use({ storageState: storageStatePath("admin") });
  const state = { id: "" };

  test("upload from the table, map, preview, run; the screen can be closed; the result is 250 in the pool @cross-browser", async ({
    page,
    apiAs,
    anonymous,
  }) => {
    const admin = await apiAs("admin");
    expect(
      await admin
        .get<{ total: number }>("/clients", { search: "Client imp", count: true, limit: 1 })
        .then((answer) => answer.body.total),
    ).toBe(0);

    // Import is a button on the table it fills, not a place of its own.
    await page.goto(`${panelPath}/clients`);
    await expect(page.locator('[data-slot="sidebar"]').first()).toContainText("Data");
    await page.getByRole("button", { name: "Import", exact: true }).click();
    await expect(page).toHaveURL(/\/clients\/import$/);
    await page.locator('input[type="file"]').setInputFiles({
      name: "clients-250.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(clients250("imp"), "utf8"),
    });
    await page.waitForURL(/\/clients\/import\/imp_/);
    state.id = /\/import\/(imp_[A-Za-z0-9]+)/.exec(page.url())?.[1] as string;

    // The mapping the engine guessed from the header, external id included.
    await expect(page.getByText("5 of 5 mapped")).toBeVisible();
    await expect(page.getByRole("combobox", { name: "Field for external_id" })).toHaveText(
      /External ID/,
    );
    await expect(page.getByRole("combobox", { name: "Field for email" })).toHaveText(/Email/);
    // The preview reads the file through the mapping and writes nothing.
    await expect(page.getByText("10 of 250 rows shown")).toBeVisible();
    await expect(
      page.getByRole("cell", { name: "imp-001@example.test" }).last(),
      "the preview shows the first row through the mapping",
    ).toBeVisible();
    expect(
      await admin
        .get<{ total: number }>("/clients", { search: "Client imp", count: true, limit: 1 })
        .then((answer) => answer.body.total),
      "nothing is written before Run",
    ).toBe(0);
    expect(
      count("SELECT 1 FROM records WHERE json_extract(data, '$.name') LIKE 'Client imp%'"),
    ).toBe(0);

    await page.getByRole("button", { name: "Run import" }).click();
    await expect(page.getByText(/Import started/)).toBeVisible();
    // Leave: the job does not depend on the screen.
    await page.goto(`${panelPath}/clients`);
    const job = await waitForImport(admin, state.id);
    expect(job).toMatchObject({
      status: "completed",
      created: 250,
      updated: 0,
      skipped: 0,
      invalid: 0,
      rowCount: 250,
    });
    expect(job).not.toHaveProperty("listId");

    // Back: the same job, finished, under the table it filled.
    await page.goto(`${panelPath}/clients/import/${state.id}`);
    await expect(page.getByText("completed", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Download the report" })).toBeVisible();
    await page.getByRole("button", { name: "Show the 250 imported" }).click();
    await expect(page).toHaveURL(new RegExp(`/clients\\?import=${state.id}$`));
    await expect(page.getByText("1–25 of 250")).toBeVisible();

    const imported = query<{
      owner_id: string | null;
      lifecycle: string;
      external_id: string | null;
      source: string;
    }>(
      "SELECT owner_id, lifecycle, external_id, source FROM records WHERE id IN (SELECT record_id FROM import_rows WHERE import_id = ? AND status = 'created')",
      [state.id],
    );
    expect(imported).toHaveLength(250);
    expect(
      imported.every(
        (row) => row.owner_id === null && row.lifecycle === "lead" && row.source === "import",
      ),
    ).toBe(true);
    expect(imported.filter((row) => row.external_id !== null)).toHaveLength(50);
    expect(count("SELECT 1 FROM import_rows WHERE import_id = ?", [state.id])).toBe(250);

    // The file and the report are private: nobody without a session, no
    // salesperson, however the id was learnt.
    expect((await anonymous.get(`/imports/${state.id}/report`)).status).toBe(401);
    expect((await anonymous.get(`/imports/${state.id}`)).status).toBe(401);
    const anna = await apiAs("anna");
    expect((await anna.get(`/imports/${state.id}/report`)).status).toBe(403);
  });

  test("an imported client behaves like one made by hand: the card, the filters, the validation", async ({
    page,
    apiAs,
    people,
  }) => {
    const admin = await apiAs("admin");
    const first = await admin.get<{ records: { id: string; name: string; version: number }[] }>(
      "/clients",
      { import: state.id, limit: 1, sort: "created_at" },
    );
    const client = first.body.records[0] as { id: string; name: string; version: number };
    await page.goto(`${panelPath}/clients/${client.id}`);
    await expect(page.getByRole("textbox", { name: "Name" })).toHaveValue(client.name);
    await expect(page.getByRole("listitem").filter({ hasText: /Imported/ })).toBeVisible();
    // The same validation as a hand-made record: a duplicate email is refused.
    const duplicate = await admin.patch(`/clients/${client.id}`, {
      data: { email: "imp-002@example.test" },
      version: client.version,
    });
    expect(duplicate.status).toBe(409);
    const filtered = await admin.get<{ total: number }>("/clients", {
      import: state.id,
      filter: JSON.stringify([{ field: "company", op: "eq", value: "Beta" }]),
      count: true,
      limit: 1,
    });
    expect(filtered.body.total).toBe(130);
    // Allocation from the import's records works like any other scope.
    const given = await admin.post<{ batch: { assigned: number } }>("/allocations", {
      model: "clients",
      kind: "assign",
      to: people.bartek.id,
      count: 5,
      scope: { import: state.id },
      idempotencyKey: "imp-five",
    });
    expect(given.status).toBe(201);
    expect(given.body.batch.assigned).toBe(5);
  });
});

test.describe("E2E-07 — bad rows, duplicates, the odd file, the moving schema", () => {
  test.use({ storageState: storageStatePath("admin") });

  test("clients-262.csv: exactly 250 created / 0 updated / 8 skipped / 4 invalid, with the row numbers and the reasons in the report", async ({
    apiAs,
  }) => {
    const admin = await apiAs("admin");
    const job = await importCsv(admin, { csv: clients262("dup"), fileName: "clients-262.csv" });
    expect(job).toMatchObject({
      status: "completed_with_errors",
      created: 250,
      updated: 0,
      skipped: 8,
      invalid: 4,
      rowCount: 262,
    });

    const skipped = await rows(admin, job.id, "skipped");
    expect(skipped.map((row) => row.row)).toEqual([251, 252, 253, 254, 255, 256, 257, 258]);
    expect(skipped.every((row) => /email/i.test(row.reason ?? ""))).toBe(true);
    const invalid = await rows(admin, job.id, "invalid");
    expect(invalid.map((row) => row.row)).toEqual([259, 260, 261, 262]);
    expect(invalid[0]?.reason).toMatch(/name/i);
    expect(invalid[1]?.reason).toMatch(/email/i);
    // Reasons name fields and rules, never values from the file.
    for (const row of [...skipped, ...invalid]) expect(row.reason).not.toContain("@");

    const report = await admin.get<string>(`/imports/${job.id}/report`);
    expect(report.status).toBe(200);
    expect(report.headers["content-type"]).toContain("text/csv");
    const lines = report.text.trim().split(/\r?\n/);
    expect(lines[0]).toBe("row,status,record_id,reason");
    expect(lines).toHaveLength(263);
    expect(report.text).not.toContain("example.test");
    const statuses = lines.slice(1).map((line) => csvCells(line)[1]);
    expect(statuses.filter((status) => status === "created")).toHaveLength(250);
    expect(statuses.filter((status) => status === "skipped")).toHaveLength(8);
    expect(statuses.filter((status) => status === "invalid")).toHaveLength(4);

    // Case and whitespace do not get a duplicate past the unique index.
    expect(count("SELECT 1 FROM records WHERE json_extract(data, '$.email') LIKE 'dup-%'")).toBe(
      250,
    );
  });

  test("the same file again in skip mode makes no second set; a duplicate external id is skipped too", async ({
    apiAs,
  }) => {
    const admin = await apiAs("admin");
    const before = count("SELECT 1 FROM records");
    const again = await importCsv(admin, {
      csv: clients250("dup"),
      fileName: "clients-250-again.csv",
    });
    expect(again).toMatchObject({
      status: "completed",
      created: 0,
      updated: 0,
      skipped: 250,
      invalid: 0,
    });
    expect(count("SELECT 1 FROM records")).toBe(before);
    expect(
      (await admin.get<{ total: number }>("/clients", { import: again.id, count: true, limit: 1 }))
        .body.total,
      "an import that made nothing has no records",
    ).toBe(0);

    // The same external id under a new email: the id is the key that matches.
    const byId = await importCsv(admin, {
      csv: "name,email,external_id\nNew Email,dup-newmail@example.test,dup-saas-001\n",
      fileName: "dup-id.csv",
    });
    expect(byId).toMatchObject({ created: 0, skipped: 1 });
    expect(count("SELECT 1 FROM records")).toBe(before);
  });

  test("a BOM, semicolons, Polish letters, a quoted comma, an escaped quote and a newline in a cell all survive", async ({
    apiAs,
  }) => {
    const admin = await apiAs("admin");
    const job = await importCsv(admin, {
      csv: semicolonBom("bom"),
      fileName: "clients-semicolon-bom.csv",
    });
    expect(job).toMatchObject({ status: "completed", created: 2, delimiter: ";" });
    expect(job.columns).toEqual(["name", "email", "company", "notes"]);
    const first = query<{ data: string }>(
      "SELECT data FROM records WHERE json_extract(data, '$.email') = 'bom-zolc@example.test'",
    )[0];
    const data = JSON.parse(first?.data ?? "{}") as Record<string, string>;
    expect(data.name).toBe("Żółć, Gęślą i Jaźń");
    expect(data.company).toBe('Firma "Łódź" Sp. z o.o.');
    expect(data.notes).toBe("Pierwsza linia\nDruga linia");
    const second = query<{ data: string }>(
      "SELECT data FROM records WHERE json_extract(data, '$.email') = 'bom-lukasz@example.test'",
    )[0];
    expect(JSON.parse(second?.data ?? "{}")).toMatchObject({
      name: "Łukasz Śmiały",
      company: "Źródło",
    });
  });

  test("a schema that moved under a draft stops the run until the mapping is saved again", async ({
    page,
    apiAs,
  }) => {
    const admin = await apiAs("admin");
    const uploaded = await admin.upload<{ import: ImportJob }>("/imports", {
      model: "clients",
      file: {
        name: "clients-drift.csv",
        mimeType: "text/csv",
        buffer: Buffer.from("name,email\nDrift One,drift-one@example.test\n"),
      },
    });
    const draft = uploaded.body.import;
    const models = await admin.get<{ models: { id: string; slug: string }[] }>("/models");
    const clients = models.body.models.find((model) => model.slug === "clients") as { id: string };
    const added = await admin.post(`/models/${clients.id}/fields`, {
      name: "drift_field",
      type: "text",
      label: "Drift",
    });
    expect(added.status).toBe(201);

    const refused = await admin.post(`/imports/${draft.id}/run`);
    expect(refused.status).toBe(409);
    expect(errorCode(refused)).toBe("schema_conflict");
    expect(
      count("SELECT 1 FROM records WHERE json_extract(data, '$.email') = 'drift-one@example.test'"),
    ).toBe(0);

    // The panel says so and offers the fix: save the mapping against the
    // current fields, then run.
    await page.goto(`${panelPath}/clients/import/${draft.id}`);
    await page.getByRole("button", { name: "Run import" }).click();
    await expect(page.getByRole("alert")).toContainText(/Save/);
    const remapped = await admin.patch(`/imports/${draft.id}`, { mapping: draft.mapping });
    expect(remapped.status).toBe(200);
    const ran = await admin.post(`/imports/${draft.id}/run`);
    expect(ran.status).toBe(200);
    expect((await waitForImport(admin, draft.id)).created).toBe(1);
    expect((await admin.post(`/models/${clients.id}/fields/drift_field/archive`)).status).toBe(200);
  });

  test("resume is for a failed job, not a finished one; the limits refuse a file that is too large before anything is stored", async ({
    apiAs,
  }) => {
    const admin = await apiAs("admin");
    const finished = query<{ id: string }>(
      "SELECT id FROM imports WHERE status = 'completed' LIMIT 1",
    )[0];
    expect((await admin.post(`/imports/${finished?.id}/resume`)).status).toBeGreaterThanOrEqual(
      400,
    );

    const tooMany = `name,email\n${Array.from({ length: 10_001 }, (_, index) => `Many ${index},many-${index}@example.test`).join("\n")}\n`;
    const imports = count("SELECT 1 FROM imports");
    const refused = await admin.upload("/imports", {
      model: "clients",
      file: { name: "too-many.csv", mimeType: "text/csv", buffer: Buffer.from(tooMany) },
    });
    expect([413, 422]).toContain(refused.status);
    expect(count("SELECT 1 FROM imports")).toBe(imports);
    expect(count("SELECT 1 FROM records WHERE json_extract(data, '$.email') LIKE 'many-%'")).toBe(
      0,
    );
  });
});

test.describe("E2E-08 — an update import changes the mapped field and nothing else", () => {
  test.use({ storageState: storageStatePath("admin") });

  test("owner, lifecycle, status and the unmapped notes stay; an archived match is skipped with a reason; a new row lands in the pool; owner is not a column", async ({
    page,
    apiAs,
    playwright,
    harness,
    people,
  }) => {
    const admin = await apiAs("admin");
    const key = await admin.post<{ key: string }>("/auth/api-keys", {
      name: "import update",
      scopes: ["events:write"],
    });
    const saas = await Saas.connect(playwright, harness.mainUrl, key.body.key);

    const assigned = await admin.post<{ id: string; version: number }>("/clients", {
      data: {
        name: "Upd Assigned",
        email: "upd-assigned@example.test",
        company: "Old Co",
        notes: "Keep me",
        status: "interested",
      },
    });
    expect(
      (
        await admin.post("/allocations", {
          model: "clients",
          kind: "assign",
          to: people.anna.id,
          ids: [assigned.body.id],
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await saas.report({
          id: "upd:reg",
          type: "registered",
          occurred_at: new Date().toISOString(),
          client: { email: "upd-assigned@example.test" },
        })
      ).status,
    ).toBe(202);
    const pooled = await admin.post<{ id: string }>("/clients", {
      data: { name: "Upd Pool", email: "upd-pool@example.test", company: "Old Co" },
    });
    const archived = await admin.post<{ id: string }>("/clients", {
      data: { name: "Upd Archived", email: "upd-archived@example.test", company: "Old Co" },
    });
    expect((await admin.post(`/clients/${archived.body.id}/archive`)).status).toBe(200);

    const before = query<{ id: string; owner_id: string | null; lifecycle: string; data: string }>(
      "SELECT id, owner_id, lifecycle, data FROM records WHERE id IN (?, ?, ?) ORDER BY id",
      [assigned.body.id, pooled.body.id, archived.body.id],
    );

    // Through the panel: update mode, matched by email, company mapped.
    // The names are the ones the records already have, so "only the
    // company changed" is literally what the rows ask for; the fresh row
    // needs a name because the model does.
    const csv = clientsUpdate([
      { email: "upd-assigned@example.test", company: "New Co", name: "Upd Assigned" },
      { email: "upd-pool@example.test", company: "New Co", name: "Upd Pool" },
      { email: "upd-archived@example.test", company: "New Co", name: "Upd Archived" },
      { email: "upd-fresh@example.test", company: "New Co", name: "Upd Fresh" },
    ]);
    const id = await importThroughPanel(page, {
      csv,
      fileName: "clients-update.csv",
      policy: "update",
      matchBy: "Email",
    });
    const job = await waitForResultScreen(page, admin, id);
    expect(job).toMatchObject({
      status: "completed",
      created: 1,
      updated: 2,
      skipped: 1,
      invalid: 0,
    });
    await expect(page.getByText("completed", { exact: true })).toBeVisible();

    const after = query<{ id: string; owner_id: string | null; lifecycle: string; data: string }>(
      "SELECT id, owner_id, lifecycle, data FROM records WHERE id IN (?, ?, ?) ORDER BY id",
      [assigned.body.id, pooled.body.id, archived.body.id],
    );
    const byId = (rows: typeof after, which: string) =>
      rows.find((row) => row.id === which) as (typeof after)[0];
    // Assigned: company changed; owner, lifecycle, status and notes did not.
    expect(byId(after, assigned.body.id).owner_id).toBe(people.anna.id);
    expect(byId(after, assigned.body.id).lifecycle).toBe("registered");
    expect(JSON.parse(byId(after, assigned.body.id).data)).toMatchObject({
      company: "New Co",
      notes: "Keep me",
      status: "interested",
      name: "Upd Assigned",
    });
    expect(JSON.parse(byId(after, pooled.body.id).data).company).toBe("New Co");
    expect(byId(after, pooled.body.id).owner_id).toBeNull();
    // Archived: untouched, not restored, skipped with a reason that says so.
    expect(byId(after, archived.body.id)).toEqual(byId(before, archived.body.id));
    const skipped = await rows(admin, id, "skipped");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.reason).toMatch(/archiv/i);
    // Fresh: created, in the pool.
    const fresh = query<{ owner_id: string | null; lifecycle: string }>(
      "SELECT owner_id, lifecycle FROM records WHERE json_extract(data, '$.email') = 'upd-fresh@example.test'",
    )[0];
    expect(fresh).toEqual({ owner_id: null, lifecycle: "lead" });

    // A column cannot be mapped to the owner, from the API any more than
    // from the wizard, whose list of targets does not offer it.
    const uploaded = await admin.upload<{ import: ImportJob }>("/imports", {
      model: "clients",
      file: {
        name: "owner.csv",
        mimeType: "text/csv",
        buffer: Buffer.from(
          `name,email,owner_id\nSmuggled,smuggled@example.test,${people.anna.id}\n`,
        ),
      },
    });
    const smuggled = await admin.patch(`/imports/${uploaded.body.import.id}`, {
      mapping: { name: "name", email: "email", owner_id: "owner_id" },
    });
    expect(smuggled.status).toBe(422);
    expect(uploaded.body.import.mapping).not.toHaveProperty("owner_id");
    const ran = await importCsv(admin, {
      csv: `name,email,owner_id\nSmuggled,smuggled@example.test,${people.anna.id}\n`,
      fileName: "owner-2.csv",
    });
    expect(ran.created).toBe(1);
    expect(
      query<{ owner_id: string | null }>(
        "SELECT owner_id FROM records WHERE json_extract(data, '$.email') = 'smuggled@example.test'",
      )[0]?.owner_id,
    ).toBeNull();
  });
});
