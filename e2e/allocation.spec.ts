import type { Page, PlaywrightWorkerArgs } from "@playwright/test";
import { join } from "node:path";

import {
  expect,
  noState,
  signedInContext,
  storageStatePath,
  test,
  type Account,
} from "./helpers/accounts";
import { Api, errorCode, panelPath } from "./helpers/api";
import { count, query } from "./helpers/db";
import { clients250, importCsv, importThroughPanel, waitForResultScreen } from "./helpers/imports";
import { Saas } from "./helpers/saas";
import { readHarness, stateDirectory } from "./helpers/starter";
import { verifyHeyoSignature, WebhookReceiver } from "./helpers/webhook-receiver";

/**
 * E2E-09 — the main flow: 250 → Anna 100 / Bartek 100 / pool 50 → a
 * registration in the SaaS. Then E2E-10 (the number, the filter,
 * idempotency, no partial allocation), E2E-11 (two administrators at once)
 * and E2E-12 (release, reassign). Every step of the main flow that is in
 * the administrator's hands goes through the panel: the
 * import, the API key, the webhook, the two allocations. The rest is the
 * SaaS (a key) and the database (a file), which have no screen.
 *
 * Serial, and one receiver for the whole file: the allocations of E2E-09
 * are what E2E-12 releases and reassigns, and the receiver has to have
 * been listening since before the first batch to count 200.
 */
test.describe.configure({ mode: "serial" });

interface ClientRow {
  id: string;
  name: string;
  email: string | null;
  owner_id: string | null;
  lifecycle: string;
  external_id: string | null;
}
interface Page_ {
  records: ClientRow[];
  total: number | null;
}
interface Batch {
  id: string;
  kind: string;
  requested: number;
  assigned: number;
  to: { id: string } | null;
  from: { id: string } | null;
  createdBy: { id: string } | null;
  scope: Record<string, unknown>;
  items?: { recordId: string; previousOwnerId: string | null }[];
}
interface AllocationAnswer {
  batch: Batch;
  replayed: boolean;
}

const receiver = new WebhookReceiver();

/** An administrator's request context, for `beforeAll`, where fixtures are not available. */
async function adminApi(
  playwright: PlaywrightWorkerArgs["playwright"],
  state = storageStatePath("admin"),
): Promise<Api> {
  const site = readHarness().mainUrl;
  return new Api(await playwright.request.newContext({ baseURL: site, storageState: state }), site);
}
const webhookSecret = "main-flow-webhook-secret-of-32-characters";
const main = {
  import: "",
  ids: new Set<string>(),
  keyValue: "",
  webhookId: "",
  anna: [] as string[],
  bartek: [] as string[],
  batches: { anna: "", bartek: "" },
};

/** How many of the main flow's 250 the person can see. Narrowing by an import is the administrator's, so a salesperson's book is intersected by id. */
async function inMain(api: Api): Promise<number> {
  return (await allClients(api)).filter((client) => main.ids.has(client.id)).length;
}

test.beforeAll(async () => {
  await receiver.start();
});
test.afterAll(async () => {
  await receiver.stop();
});

/** Every client the page can see, following `Next` until there is none. */
async function allClients(
  api: Api,
  query: Record<string, string | number | boolean> = {},
): Promise<ClientRow[]> {
  const rows: ClientRow[] = [];
  for (let offset = 0; ; offset += 100) {
    const page = await api.get<Page_ & { hasNextPage: boolean }>("/clients", {
      limit: 100,
      offset,
      sort: "created_at",
      ...query,
    });
    expect(page.status).toBe(200);
    rows.push(...page.body.records);
    if (!page.body.hasNextPage) return rows;
  }
}

async function total(
  api: Api,
  query: Record<string, string | number | boolean> = {},
): Promise<number> {
  const page = await api.get<Page_>("/clients", { limit: 1, count: true, ...query });
  expect(page.status).toBe(200);
  return page.body.total ?? 0;
}

/** The allocation dialog on the table the page shows, filled and confirmed. */
async function allocateThroughDialog(
  page: Page,
  options: { to: string; count: number; expectAvailable: number },
): Promise<void> {
  await page.getByRole("button", { name: "Allocate", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: /Allocate clients/ });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("combobox", { name: "To" }).click();
  await page.getByRole("option", { name: options.to, exact: true }).click();
  await expect(dialog.getByText(String(options.expectAvailable), { exact: true })).toBeVisible();
  await expect(dialog.getByText(/eligible right now in the pool/)).toBeVisible();
  // Base UI's number field commits what was typed on blur or Enter.
  const howMany = dialog.getByLabel("How many");
  await howMany.fill(String(options.count));
  await howMany.press("Tab");
  const confirm = dialog.getByRole("button", {
    name: `Allocate ${options.count} clients to ${options.to}`,
  });
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(page.getByText(`Allocated ${options.count} to ${options.to}.`)).toBeVisible();
}

test.describe("E2E-09 — 250 → Anna 100 / Bartek 100 / pool 50 → a registration in the SaaS", () => {
  test.use({ storageState: storageStatePath("admin") });

  test("1. the key, the webhook and the 250 clients, all through the panel", async ({
    page,
    apiAs,
  }) => {
    const admin = await apiAs("admin");

    // Settings → API: a key for the SaaS with events:write and clients:read.
    await page.goto(`${panelPath}/settings/api`);
    await page.getByRole("button", { name: "New API key" }).first().click();
    const keyDialog = page.getByRole("dialog", { name: "New API key" });
    await keyDialog.getByRole("textbox", { name: /^Name/ }).fill("E2E SaaS simulator");
    await expect(keyDialog.getByRole("checkbox", { name: /events:write/ })).toBeChecked();
    await expect(keyDialog.getByRole("checkbox", { name: /clients:read/ })).toBeChecked();
    await keyDialog.getByRole("button", { name: "Issue key" }).click();
    const shown = page.getByRole("dialog", { name: "Copy this key" });
    main.keyValue = await shown.getByLabel("API key").inputValue();
    expect(main.keyValue).toMatch(/^crm_/);
    await page.keyboard.press("Escape");
    // Shown once: the list has the prefix and the last four, never the value.
    await expect(page.getByText(`${main.keyValue.slice(0, 8)}`).first()).toBeVisible();
    const keys = await admin.get<{ keys: { prefix: string; last4: string }[] }>("/auth/api-keys");
    expect(keys.text).not.toContain(main.keyValue);
    expect(keys.body.keys.some((key) => main.keyValue.endsWith(key.last4))).toBe(true);

    // Settings → Webhooks: the receiver, every event type.
    await page.goto(`${panelPath}/settings/webhooks`);
    await page.getByRole("button", { name: "Subscribe receiver" }).click();
    const hookDialog = page.getByRole("dialog", { name: "New subscription" });
    await hookDialog.getByLabel("URL").fill(receiver.url);
    await hookDialog.getByLabel("Secret").fill(webhookSecret);
    for (const event of [
      "client.assigned",
      "client.unassigned",
      "client.reassigned",
      "client.updated",
      "client.archived",
    ]) {
      const box = hookDialog.getByRole("checkbox", { name: event });
      if (!(await box.isChecked())) await box.check();
    }
    await hookDialog.getByRole("button", { name: "Subscribe" }).click();
    await expect(page.getByText("Subscribed.")).toBeVisible();
    const hooks = await admin.get<{ webhooks: { id: string; url: string }[] }>("/webhooks");
    main.webhookId = hooks.body.webhooks.find((hook) => hook.url === receiver.url)?.id ?? "";
    expect(main.webhookId).not.toBe("");

    // Clients → Import → the wizard → Run. Nothing exists before the run.
    const before = await total(admin, { search: "Client main" });
    expect(before).toBe(0);
    const id = await importThroughPanel(page, {
      csv: clients250("main"),
      fileName: "clients-250.csv",
    });
    const job = await waitForResultScreen(page, admin, id);
    expect(job).toMatchObject({
      status: "completed",
      created: 250,
      updated: 0,
      skipped: 0,
      invalid: 0,
    });
    main.import = job.id;
    await expect(page.getByText("250", { exact: true }).first()).toBeVisible();

    // Every one in the pool, at lead; fifty with an external id.
    const imported = await allClients(admin, { import: main.import });
    expect(imported).toHaveLength(250);
    main.ids = new Set(imported.map((client) => client.id));
    expect(
      imported.every((client) => client.owner_id === null && client.lifecycle === "lead"),
    ).toBe(true);
    expect(imported.filter((client) => client.external_id !== null)).toHaveLength(50);
  });

  test("2–5. the dialog on the imported clients allocates exactly 100 to Anna, then 100 to Bartek", async ({
    page,
    apiAs,
    people,
  }) => {
    const admin = await apiAs("admin");
    const anna = await apiAs("anna");
    const bartek = await apiAs("bartek");

    await page.goto(`${panelPath}/clients?import=${main.import}`);
    // A page of 25: the allocation reaches past it to the whole import.
    await expect(page.getByText(/1–25 of 250/)).toBeVisible();
    await allocateThroughDialog(page, { to: "Anna", count: 100, expectAvailable: 250 });

    main.anna = (await allClients(anna, {})).map((client) => client.id);
    expect(main.anna, "Anna sees exactly 100").toHaveLength(100);
    expect(await total(bartek, {}), "Bartek sees none").toBe(0);
    expect(await total(admin, { import: main.import })).toBe(250);
    expect(
      await total(admin, { import: main.import, owner: "none" }),
      "150 remain in the pool",
    ).toBe(150);
    await expect(page.getByText(/1–25 of 250/)).toBeVisible();

    await allocateThroughDialog(page, { to: "Bartek", count: 100, expectAvailable: 150 });
    main.bartek = (await allClients(bartek, {})).map((client) => client.id);
    expect(main.bartek).toHaveLength(100);
    expect(new Set([...main.anna, ...main.bartek]).size, "the two books are disjoint").toBe(200);
    expect(await total(admin, { import: main.import, owner: "none" })).toBe(50);
    expect(await total(anna, {})).toBe(100);

    // Oldest first: Anna's hundred are the first hundred of the file.
    const inOrder = await allClients(admin, { import: main.import });
    expect(
      inOrder
        .slice(0, 100)
        .map((client) => client.id)
        .sort(),
    ).toEqual([...main.anna].sort());

    const batches = await admin.get<{ batches: Batch[] }>("/allocations", { model: "clients" });
    const toAnna = batches.body.batches.find(
      (batch) => batch.to?.id === people.anna.id && batch.requested === 100,
    );
    const toBartek = batches.body.batches.find(
      (batch) => batch.to?.id === people.bartek.id && batch.requested === 100,
    );
    expect(toAnna && toBartek).toBeTruthy();
    main.batches = { anna: (toAnna as Batch).id, bartek: (toBartek as Batch).id };
    for (const batch of [toAnna as Batch, toBartek as Batch]) {
      expect(batch).toMatchObject({
        kind: "assign",
        assigned: 100,
        createdBy: { id: people.admin.id },
        from: null,
      });
      expect(batch.scope).toMatchObject({ kind: "query", import: main.import });
    }
    expect(count("SELECT 1 FROM allocation_items WHERE batch_id = ?", [main.batches.anna])).toBe(
      100,
    );
  });

  test("6. the receiver got exactly 200 signed client.assigned deliveries, each with its owner, no id twice", async ({
    people,
  }) => {
    const assigned = await receiver.waitFor(
      200,
      (entry) => entry.json?.type === "client.assigned",
      120_000,
    );
    await receiver.settled(3_000);
    expect(receiver.ofType("client.assigned")).toHaveLength(200);

    const ids = new Set<string>();
    for (const entry of assigned) {
      expect(
        verifyHeyoSignature(entry.headers["x-heyo-signature"], entry.body, webhookSecret),
        "a valid signature",
      ).toBe(true);
      expect(
        verifyHeyoSignature(entry.headers["x-heyo-signature"], entry.body, "not-the-secret"),
      ).toBe(false);
      const payload = entry.json as {
        id: string;
        type: string;
        client: { id: string; email: string; lifecycle: string };
        owner: { id: string; email: string } | null;
        previous_owner: unknown;
      };
      ids.add(payload.id);
      expect(payload.previous_owner).toBeNull();
      expect(payload.client).not.toHaveProperty("notes");
      const expectedOwner = main.anna.includes(payload.client.id)
        ? people.anna
        : main.bartek.includes(payload.client.id)
          ? people.bartek
          : null;
      expect(
        expectedOwner,
        `client ${payload.client.id} is in one of the two books`,
      ).not.toBeNull();
      expect(payload.owner?.id).toBe((expectedOwner as Account).id);
      expect(payload.owner?.email).toBe((expectedOwner as Account).email);
    }
    expect(ids.size, "every delivery id appears once").toBe(200);
  });

  test("7–8. the SaaS reports two registrations; each salesperson sees only their own", async ({
    playwright,
    harness,
    apiAs,
    pageAs,
  }) => {
    const admin = await apiAs("admin");
    const saas = await Saas.connect(playwright, harness.mainUrl, main.keyValue);
    const annaClients = await allClients(await apiAs("anna"), {});
    const bartekClients = await allClients(await apiAs("bartek"), {});
    const ofAnna = annaClients.find((client) => client.external_id !== null) as ClientRow;
    const ofBartek = bartekClients.find(
      (client) => client.external_id === null && client.email,
    ) as ClientRow;

    // Anna's by external id; Bartek's by email, which pins the id.
    const first = await saas.report({
      id: "signup:main-anna",
      type: "registered",
      occurred_at: new Date().toISOString(),
      client: { external_id: ofAnna.external_id as string },
      data: { plan: "trial" },
    });
    expect(first.status).toBe(202);
    expect(first.body.client).toMatchObject({ id: ofAnna.id, lifecycle: "registered" });
    const second = await saas.report({
      id: "signup:main-bartek",
      type: "registered",
      occurred_at: new Date().toISOString(),
      client: { external_id: "main-saas-bartek", email: ofBartek.email as string },
    });
    expect(second.status).toBe(202);
    expect(second.body.client?.id).toBe(ofBartek.id);
    const pinned = await admin.get<ClientRow>(`/clients/${ofBartek.id}`);
    expect(pinned.body.external_id).toBe("main-saas-bartek");

    // Anna's card: the event on the timeline and the lifecycle moved.
    const anna = await pageAs("anna");
    await anna.goto(`${panelPath}/clients/${ofAnna.id}`);
    await expect(anna.getByRole("textbox", { name: "Name" })).toHaveValue(ofAnna.name);
    // Read-only on the card: the value, drawn as a value, never a control.
    await expect(anna.locator('output[aria-label="Lifecycle"]')).toContainText("registered");
    await expect(anna.getByRole("combobox", { name: "Lifecycle" })).toHaveCount(0);
    await expect(
      anna.getByRole("listitem").filter({ hasText: /Event from the SaaS: registered/ }),
    ).toBeVisible();
    await expect(anna.getByRole("listitem").filter({ hasText: /Allocated to you/ })).toBeVisible();
    await expect(anna.getByRole("listitem").filter({ hasText: /Imported/ })).toBeVisible();
    const timeline = await (
      await apiAs("anna")
    ).get<{ entries: { type: string; data: { type?: string } }[] }>(
      `/clients/${ofAnna.id}/timeline`,
    );
    expect(timeline.body.entries.filter((entry) => entry.type === "event")).toHaveLength(1);

    // New registrations: hers, and not Bartek's.
    await anna.goto(`${panelPath}/clients/registered`);
    await expect(anna.getByRole("row", { name: new RegExp(ofAnna.name) })).toBeVisible();
    await expect(anna.getByRole("row", { name: new RegExp(ofBartek.name) })).toHaveCount(0);
    const registered = await (
      await apiAs("anna")
    ).get<Page_>("/clients", { view: "registered", count: true });
    expect(registered.body.total).toBe(1);
    expect(registered.body.records[0]?.id).toBe(ofAnna.id);
    const bartekSees = await (
      await apiAs("bartek")
    ).get<Page_>("/clients", { view: "registered", count: true });
    expect(bartekSees.body.records.map((client) => client.id)).toEqual([ofBartek.id]);
  });

  test("9–10. the sales team screen, the SaaS's view of the owner and the batch history agree with the database", async ({
    page,
    playwright,
    harness,
    apiAs,
    people,
  }) => {
    const admin = await apiAs("admin");

    // Home is the team's numbers: the first table is the sales team.
    await page.goto(panelPath);
    const team = page.getByRole("table").first();
    const annaRow = team.getByRole("row", { name: /^Anna\b/ });
    const bartekRow = team.getByRole("row", { name: /^Bartek\b/ });
    await expect(annaRow).toBeVisible();
    await expect(annaRow.getByRole("cell").nth(1)).toHaveText("100");
    await expect(annaRow.getByRole("cell").nth(3)).toHaveText("1");
    await expect(bartekRow.getByRole("cell").nth(1)).toHaveText("100");
    await expect(bartekRow.getByRole("cell").nth(3)).toHaveText("1");

    const overview = await admin.get<{
      pool: number;
      team: { user: { id: string }; allocated: number; registered: number }[];
    }>("/sales");
    const fromDb = (owner: string) => ({
      allocated: count("SELECT 1 FROM records WHERE owner_id = ? AND archived_at IS NULL", [owner]),
      registered: count(
        "SELECT 1 FROM records WHERE owner_id = ? AND archived_at IS NULL AND lifecycle IS NOT NULL AND lifecycle <> 'lead'",
        [owner],
      ),
    });
    for (const who of [people.anna, people.bartek]) {
      const row = overview.body.team.find((entry) => entry.user.id === who.id);
      expect(row).toMatchObject({ allocated: 100, registered: 1 });
      expect(row).toMatchObject(fromDb(who.id));
    }
    expect(overview.body.pool).toBe(
      count(
        "SELECT 1 FROM records WHERE owner_id IS NULL AND archived_at IS NULL AND model_id = (SELECT id FROM models WHERE slug = 'clients')",
      ),
    );

    // The SaaS asks who looks after its user: Anna.
    const saas = await Saas.connect(playwright, harness.mainUrl, main.keyValue);
    const annaClient = (await allClients(await apiAs("anna"), {})).find(
      (client) => client.external_id !== null,
    ) as ClientRow;
    const looked = await saas.client(annaClient.external_id as string);
    expect(looked.status).toBe(200);
    expect(looked.body.owner).toMatchObject({
      id: people.anna.id,
      name: "Anna",
      email: people.anna.email,
    });
    expect(looked.body.lifecycle).toBe("registered");
    expect(looked.body).not.toHaveProperty("notes");

    // The history: both batches, with who, whom, the source and the count.
    for (const [who, id] of Object.entries(main.batches)) {
      const one = await admin.get<{ batch: Batch }>(`/allocations/${id}`);
      expect(one.status).toBe(200);
      expect(one.body.batch).toMatchObject({
        kind: "assign",
        requested: 100,
        assigned: 100,
        createdBy: { id: people.admin.id },
        to: { id: people[who as "anna" | "bartek"].id },
      });
      expect(one.body.batch.scope).toMatchObject({ import: main.import });
      expect(one.body.batch.items).toHaveLength(100);
      await page.goto(`${panelPath}/allocations/${id}`);
      await expect(page.getByText(/1–25 of 100/)).toBeVisible();
    }
  });
});

test.describe("E2E-10 — the number, the filter, idempotency and no partial allocation", () => {
  const scope = { import: "" };

  test.beforeAll(async ({ playwright }) => {
    const admin = await adminApi(playwright);
    const job = await importCsv(admin, {
      csv: clients250("ten"),
      fileName: "clients-250-e2e-10.csv",
    });
    expect(job).toMatchObject({ status: "completed", created: 250 });
    scope.import = job.id;
    await admin.request.dispose();
  });

  test("the number is a whole positive integer within the limit, to an active recipient", async ({
    apiAs,
    people,
  }) => {
    const admin = await apiAs("admin");
    const request = (count: unknown) => ({
      model: "clients",
      kind: "assign",
      to: people.anna.id,
      count,
      scope: { import: scope.import },
    });
    for (const bad of [0, -5, 2.5, "12", null, 1001]) {
      const answer = await admin.post("/allocations", request(bad));
      expect(answer.status, `count ${String(bad)} is refused`).toBeGreaterThanOrEqual(400);
      expect(answer.status).toBeLessThan(500);
    }
    const missing = await admin.post("/allocations", {
      model: "clients",
      kind: "assign",
      to: people.anna.id,
      scope: { import: scope.import },
    });
    expect(missing.status).toBeGreaterThanOrEqual(400);

    // An invited account has not joined; a deactivated one has left.
    const invited = await admin.post<{ user: { id: string } }>("/users/invite", {
      email: "ten-invited@example.test",
      role: "sales",
    });
    expect(invited.status).toBe(201);
    const toInvited = await admin.post("/allocations", { ...request(1), to: invited.body.user.id });
    expect(toInvited.status).toBeGreaterThanOrEqual(400);
    expect(toInvited.status).toBeLessThan(500);
    expect(
      await admin.delete(`/users/${invited.body.user.id}`).then((answer) => answer.status),
    ).toBeLessThan(300);
    expect(
      count(
        "SELECT 1 FROM records WHERE owner_id IS NOT NULL AND id IN (SELECT record_id FROM import_rows WHERE import_id = ? AND status = 'created')",
        [scope.import],
      ),
      "nothing was allocated by a refused request",
    ).toBe(0);
  });

  test("a filter narrows the pool: 100 of the 120 Alpha clients, none of the Beta ones", async ({
    apiAs,
    people,
  }) => {
    const admin = await apiAs("admin");
    const filter = [{ field: "company", op: "eq", value: "Alpha" }];
    const preview = await admin.post<{ available: number }>("/allocations/preview", {
      model: "clients",
      kind: "assign",
      to: people.anna.id,
      count: 1,
      scope: { import: scope.import, filter },
    });
    expect(preview.body.available).toBe(120);
    const answer = await admin.post<AllocationAnswer>("/allocations", {
      model: "clients",
      kind: "assign",
      to: people.anna.id,
      count: 100,
      scope: { import: scope.import, filter },
      idempotencyKey: "e2e-10-alpha",
    });
    expect(answer.status).toBe(201);
    expect(answer.body.batch.assigned).toBe(100);
    const moved = query<{ company: string }>(
      "SELECT json_extract(data, '$.company') AS company FROM records WHERE id IN (SELECT record_id FROM allocation_items WHERE batch_id = ?)",
      [answer.body.batch.id],
    );
    expect(moved).toHaveLength(100);
    expect(moved.every((row) => row.company === "Alpha")).toBe(true);
  });

  test("50 in the pool, 100 asked: 409, and nothing — no owner, no batch, no timeline line, no outbox row", async ({
    apiAs,
    people,
  }) => {
    const admin = await apiAs("admin");
    // 150 remain unallocated in this import; a further 100 leaves 50.
    const narrow = await admin.post<AllocationAnswer>("/allocations", {
      model: "clients",
      kind: "assign",
      to: people.bartek.id,
      count: 100,
      scope: { import: scope.import },
      idempotencyKey: "e2e-10-bartek",
    });
    expect(narrow.status).toBe(201);
    const inPool = () =>
      count(
        "SELECT 1 FROM records WHERE owner_id IS NULL AND archived_at IS NULL AND id IN (SELECT record_id FROM import_rows WHERE import_id = ? AND status = 'created')",
        [scope.import],
      );
    expect(inPool()).toBe(50);

    const batches = count("SELECT 1 FROM allocation_batches");
    const outbox = count("SELECT 1 FROM outbox");
    const timeline = count("SELECT 1 FROM timeline");
    const owners = query<{ id: string; owner_id: string | null }>(
      "SELECT id, owner_id FROM records WHERE id IN (SELECT record_id FROM import_rows WHERE import_id = ? AND status = 'created') ORDER BY id",
      [scope.import],
    );

    const short = await admin.post("/allocations", {
      model: "clients",
      kind: "assign",
      to: people.anna.id,
      count: 100,
      scope: { import: scope.import },
      idempotencyKey: "e2e-10-short",
    });
    expect(short.status).toBe(409);
    expect(errorCode(short)).toBe("allocation_short");
    expect(
      (short.body as { error: { details?: { available?: number } } }).error.details?.available,
    ).toBe(50);

    expect(inPool()).toBe(50);
    expect(count("SELECT 1 FROM allocation_batches")).toBe(batches);
    expect(count("SELECT 1 FROM outbox")).toBe(outbox);
    expect(count("SELECT 1 FROM timeline")).toBe(timeline);
    expect(
      query(
        "SELECT id, owner_id FROM records WHERE id IN (SELECT record_id FROM import_rows WHERE import_id = ? AND status = 'created') ORDER BY id",
        [scope.import],
      ),
    ).toEqual(owners);
    expect(count("SELECT 1 FROM allocation_batches WHERE idempotency_key = 'e2e-10-short'")).toBe(
      0,
    );
  });

  test("the same key and request again answers the same batch; the same key with another request is a conflict", async ({
    apiAs,
    people,
  }) => {
    const admin = await apiAs("admin");
    const request = {
      model: "clients",
      kind: "assign",
      to: people.anna.id,
      count: 10,
      scope: { import: scope.import },
      idempotencyKey: "e2e-10-replay",
    };
    const first = await admin.post<AllocationAnswer>("/allocations", request);
    expect(first.status).toBe(201);
    expect(first.body.replayed).toBe(false);
    const batches = count("SELECT 1 FROM allocation_batches");
    // The outbox rows are written in the allocation's own batch, so they
    // are the honest count; deliveries are made from them asynchronously.
    const outbox = count("SELECT 1 FROM outbox");
    const audit = count("SELECT 1 FROM audit_events");

    const again = await admin.post<AllocationAnswer>("/allocations", request);
    expect(again.status).toBe(200);
    expect(again.body.replayed).toBe(true);
    expect(again.body.batch.id).toBe(first.body.batch.id);
    const items = (batch: string) =>
      query<{ record_id: string }>(
        "SELECT record_id FROM allocation_items WHERE batch_id = ? ORDER BY record_id",
        [batch],
      );
    expect(items(again.body.batch.id)).toEqual(items(first.body.batch.id));
    expect(count("SELECT 1 FROM allocation_batches"), "no second batch").toBe(batches);
    expect(count("SELECT 1 FROM outbox"), "no second webhook").toBe(outbox);
    expect(count("SELECT 1 FROM audit_events"), "no second audit line").toBe(audit);

    const other = await admin.post("/allocations", { ...request, to: people.bartek.id });
    expect(other.status).toBe(409);
    const otherCount = await admin.post("/allocations", { ...request, count: 11 });
    expect(otherCount.status).toBe(409);
    expect(count("SELECT 1 FROM allocation_batches")).toBe(batches);
  });

  test("a salesperson cannot allocate, and cannot smuggle an owner into a write", async ({
    apiAs,
    people,
  }) => {
    const anna = await apiAs("anna");
    const refused = await anna.post("/allocations", {
      model: "clients",
      kind: "assign",
      to: people.anna.id,
      count: 1,
      scope: { import: scope.import },
    });
    expect(refused.status).toBe(403);
    const preview = await anna.post("/allocations/preview", {
      model: "clients",
      kind: "assign",
      to: people.anna.id,
      count: 1,
    });
    expect(preview.status).toBe(403);
    const mine = await anna.get<Page_>("/clients", { limit: 1 });
    const client = mine.body.records[0] as ClientRow;
    const smuggled = await anna.patch(`/clients/${client.id}`, {
      data: { company: "Mine" },
      owner_id: people.bartek.id,
      version: 1,
    });
    expect([400, 403, 409, 422]).toContain(smuggled.status);
    expect(
      query<{ owner_id: string }>("SELECT owner_id FROM records WHERE id = ?", [client.id])[0]
        ?.owner_id,
    ).toBe(people.anna.id);
  });
});

test.describe("E2E-11 — two administrators at once", () => {
  const second: { account: Omit<Account, "id"> & { id?: string }; state: string } = {
    account: {
      who: "admin",
      email: "admin-two@example.test",
      name: "Second Admin",
      password: "second-admin-password-2026",
      role: "admin",
    },
    state: "",
  };

  test.beforeAll(async ({ playwright, browser }) => {
    const site = readHarness().mainUrl;
    const admin = await adminApi(playwright);
    const invited = await admin.post<{ token: string; user: { id: string } }>("/users/invite", {
      email: second.account.email,
      role: "admin",
      name: second.account.name,
    });
    expect(invited.status).toBe(201);
    // Accepted from an anonymous context: accepting signs the context in
    // as the invitee, and the administrator's own session must stay theirs.
    const visitor = new Api(
      await playwright.request.newContext({ baseURL: site, storageState: noState }),
      site,
    );
    const accepted = await visitor.post("/auth/invite/accept", {
      token: invited.body.token,
      password: second.account.password,
    });
    expect(accepted.status).toBe(200);
    await visitor.request.dispose();
    second.account.id = invited.body.user.id;
    // A session of their own, through the form, saved for the race.
    const { context } = await signedInContext(browser, site, second.account);
    second.state = join(stateDirectory, "admin-two.json");
    await context.storageState({ path: second.state });
    await context.close();
  });

  const fresh250 = async (playwright: PlaywrightWorkerArgs["playwright"], prefix: string) => {
    const admin = await adminApi(playwright);
    const job = await importCsv(admin, {
      csv: clients250(prefix),
      fileName: `clients-250-${prefix}.csv`,
    });
    expect(job.created).toBe(250);
    return job.id;
  };

  test("a pool of 250: two concurrent batches of 100 both succeed, share no id and leave 50", async ({
    playwright,
    people,
  }) => {
    const source = await fresh250(playwright, "race-a");
    const one = await adminApi(playwright);
    const two = await adminApi(playwright, second.state);

    const [toAnna, toBartek] = await Promise.all([
      one.post<AllocationAnswer>("/allocations", {
        model: "clients",
        kind: "assign",
        to: people.anna.id,
        count: 100,
        scope: { import: source },
        idempotencyKey: "race-a-anna",
      }),
      two.post<AllocationAnswer>("/allocations", {
        model: "clients",
        kind: "assign",
        to: people.bartek.id,
        count: 100,
        scope: { import: source },
        idempotencyKey: "race-a-bartek",
      }),
    ]);
    expect([toAnna.status, toBartek.status]).toEqual([201, 201]);
    expect(toAnna.body.batch.assigned).toBe(100);
    expect(toBartek.body.batch.assigned).toBe(100);
    const owned = (owner: string) =>
      query<{ id: string }>(
        "SELECT id FROM records WHERE owner_id = ? AND id IN (SELECT record_id FROM import_rows WHERE import_id = ? AND status = 'created')",
        [owner, source],
      ).map((row) => row.id);
    const annas = owned(people.anna.id);
    const barteks = owned(people.bartek.id);
    expect(annas).toHaveLength(100);
    expect(barteks).toHaveLength(100);
    expect(annas.filter((id) => barteks.includes(id))).toEqual([]);
    expect(
      count(
        "SELECT 1 FROM records WHERE owner_id IS NULL AND id IN (SELECT record_id FROM import_rows WHERE import_id = ? AND status = 'created')",
        [source],
      ),
    ).toBe(50);
    expect(toAnna.body.batch.createdBy?.id).toBe(people.admin.id);
    expect(toBartek.body.batch.createdBy?.id).toBe(second.account.id);
  });

  test("a pool of 150: exactly one of two concurrent batches of 100 succeeds, the other is 409, 50 stay free", async ({
    playwright,
    people,
  }) => {
    const source = await fresh250(playwright, "race-b");
    const one = await adminApi(playwright);
    const two = await adminApi(playwright, second.state);
    const first = await one.post<AllocationAnswer>("/allocations", {
      model: "clients",
      kind: "assign",
      to: people.anna.id,
      count: 100,
      scope: { import: source },
      idempotencyKey: "race-b-first",
    });
    expect(first.status).toBe(201);

    const answers = await Promise.all([
      one.post<AllocationAnswer>("/allocations", {
        model: "clients",
        kind: "assign",
        to: people.anna.id,
        count: 100,
        scope: { import: source },
        idempotencyKey: "race-b-anna",
      }),
      two.post<AllocationAnswer>("/allocations", {
        model: "clients",
        kind: "assign",
        to: people.bartek.id,
        count: 100,
        scope: { import: source },
        idempotencyKey: "race-b-bartek",
      }),
    ]);
    const statuses = answers.map((answer) => answer.status).sort();
    expect(statuses).toEqual([201, 409]);
    const winner = answers.find((answer) => answer.status === 201) as (typeof answers)[0];
    expect(winner.body.batch.assigned).toBe(100);
    const loser = answers.find((answer) => answer.status === 409) as (typeof answers)[0];
    expect(errorCode(loser)).toBe("allocation_short");
    expect(
      count(
        "SELECT 1 FROM records WHERE owner_id IS NULL AND id IN (SELECT record_id FROM import_rows WHERE import_id = ? AND status = 'created')",
        [source],
      ),
    ).toBe(50);
    expect(
      count(
        "SELECT 1 FROM allocation_batches WHERE idempotency_key IN ('race-b-anna', 'race-b-bartek')",
      ),
    ).toBe(1);
  });

  test("two concurrent requests with one idempotency key make one batch", async ({
    playwright,
    people,
  }) => {
    const source = await fresh250(playwright, "race-c");
    const one = await adminApi(playwright);
    const request = {
      model: "clients",
      kind: "assign",
      to: people.anna.id,
      count: 40,
      scope: { import: source },
      idempotencyKey: "race-c-same",
    };
    const answers = await Promise.all([
      one.post<AllocationAnswer>("/allocations", request),
      one.post<AllocationAnswer>("/allocations", request),
    ]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 201]);
    expect(answers[0].body.batch.id).toBe(answers[1].body.batch.id);
    expect(count("SELECT 1 FROM allocation_batches WHERE idempotency_key = 'race-c-same'")).toBe(1);
    expect(
      count(
        "SELECT 1 FROM records WHERE owner_id = ? AND id IN (SELECT record_id FROM import_rows WHERE import_id = ? AND status = 'created')",
        [people.anna.id, source],
      ),
    ).toBe(40);
  });

  test("a preview reserves nothing: the commit sees the pool as it is", async ({
    playwright,
    people,
  }) => {
    const source = await fresh250(playwright, "race-d");
    const one = await adminApi(playwright);
    const two = await adminApi(playwright, second.state);
    const preview = await one.post<{ available: number }>("/allocations/preview", {
      model: "clients",
      kind: "assign",
      to: people.anna.id,
      count: 200,
      scope: { import: source },
    });
    expect(preview.body.available).toBe(250);
    const meanwhile = await two.post<AllocationAnswer>("/allocations", {
      model: "clients",
      kind: "assign",
      to: people.bartek.id,
      count: 100,
      scope: { import: source },
      idempotencyKey: "race-d-meanwhile",
    });
    expect(meanwhile.status).toBe(201);
    const commit = await one.post("/allocations", {
      model: "clients",
      kind: "assign",
      to: people.anna.id,
      count: 200,
      scope: { import: source },
      idempotencyKey: "race-d-commit",
    });
    expect(commit.status).toBe(409);
    expect(
      count(
        "SELECT 1 FROM records WHERE owner_id = ? AND id IN (SELECT record_id FROM import_rows WHERE import_id = ? AND status = 'created')",
        [people.bartek.id, source],
      ),
      "Bartek's hundred were not overwritten",
    ).toBe(100);
  });
});

test.describe("E2E-12 — release, reassign, and what a leaver leaves behind", () => {
  test.use({ storageState: storageStatePath("admin") });

  test("releasing 20 of Anna's: she loses them, the pool grows by 20, the import's record of them and the timeline stay, 20 × client.unassigned", async ({
    apiAs,
    people,
  }) => {
    const admin = await apiAs("admin");
    const anna = await apiAs("anna");
    const before = receiver.ofType("client.unassigned").length;
    const poolBefore = await total(admin, {
      import: main.import,
      owner: "none",
    });
    const twenty = main.anna.slice(0, 20);

    const released = await admin.post<AllocationAnswer>("/allocations", {
      model: "clients",
      kind: "release",
      from: people.anna.id,
      ids: twenty,
      idempotencyKey: "e2e-12-release",
    });
    expect(released.status).toBe(201);
    expect(released.body.batch).toMatchObject({
      kind: "release",
      assigned: 20,
      from: { id: people.anna.id },
      to: null,
    });

    // Scoped to the main flow's 250: E2E-10 and E2E-11 gave her more.
    expect(await inMain(anna)).toBe(80);
    expect((await anna.get(`/clients/${twenty[0]}`)).status).toBe(404);
    expect(await total(admin, { import: main.import, owner: "none" })).toBe(poolBefore + 20);
    expect(
      count("SELECT 1 FROM import_rows WHERE import_id = ? AND record_id = ?", [
        main.import,
        twenty[0] as string,
      ]),
    ).toBe(1);
    const timeline = await admin.get<{ entries: { type: string }[] }>(
      `/clients/${twenty[0]}/timeline`,
    );
    expect(timeline.body.entries.map((entry) => entry.type)).toEqual(
      expect.arrayContaining(["imported", "assigned", "unassigned"]),
    );

    const unassigned = await receiver.waitFor(
      before + 20,
      (entry) => entry.json?.type === "client.unassigned",
    );
    for (const entry of unassigned.slice(before)) {
      const payload = entry.json as {
        client: { id: string };
        owner: unknown;
        previous_owner: { id: string };
      };
      expect(twenty).toContain(payload.client.id);
      expect(payload.owner).toBeNull();
      expect(payload.previous_owner.id).toBe(people.anna.id);
    }
    main.anna = main.anna.slice(20);
  });

  test("reassigning 10 of Anna's to Bartek, through the dialog on her book: both books right, 10 × client.reassigned naming Anna", async ({
    page,
    apiAs,
    people,
  }) => {
    const admin = await apiAs("admin");
    const anna = await apiAs("anna");
    const bartek = await apiAs("bartek");
    const before = receiver.ofType("client.reassigned").length;
    const ten = main.anna.slice(0, 10);

    // The import's records filtered to Anna open the dialog on "reassign from Anna".
    await page.goto(`${panelPath}/clients?import=${main.import}&owner=${people.anna.id}`);
    await expect(page.getByText(/1–25 of 80/)).toBeVisible();
    // By count, oldest first — which is exactly the first ten of her book.
    await page.getByRole("button", { name: "Allocate", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: /Reassign clients/ });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("combobox", { name: "From" })).toHaveText(/Anna/);
    await dialog.getByRole("combobox", { name: "To" }).click();
    await page.getByRole("option", { name: "Bartek", exact: true }).click();
    await expect(dialog.getByText("80", { exact: true })).toBeVisible();
    await dialog.getByLabel("How many").fill("10");
    await dialog.getByLabel("How many").press("Tab");
    await dialog.getByRole("button", { name: "Reassign 10 clients to Bartek" }).click();
    await expect(page.getByText("Reassigned 10 from Anna to Bartek.")).toBeVisible();

    expect(await inMain(anna)).toBe(70);
    expect(await inMain(bartek)).toBe(110);
    const batches = await admin.get<{ batches: Batch[] }>("/allocations", {
      model: "clients",
      limit: 5,
    });
    const reassigned = batches.body.batches.find((batch) => batch.kind === "reassign") as Batch;
    expect(reassigned).toMatchObject({
      assigned: 10,
      from: { id: people.anna.id },
      to: { id: people.bartek.id },
    });
    const moved = query<{ record_id: string; previous_owner_id: string }>(
      "SELECT record_id, previous_owner_id FROM allocation_items WHERE batch_id = ?",
      [reassigned.id],
    );
    expect(moved).toHaveLength(10);
    expect(moved.every((item) => item.previous_owner_id === people.anna.id)).toBe(true);
    // Oldest of Anna's first: the ten are the first ten of what she had.
    expect(moved.map((item) => item.record_id).sort()).toEqual([...ten].sort());

    const deliveries = await receiver.waitFor(
      before + 10,
      (entry) => entry.json?.type === "client.reassigned",
    );
    for (const entry of deliveries.slice(before)) {
      const payload = entry.json as {
        owner: { id: string };
        previous_owner: { id: string; name: string };
      };
      expect(payload.owner.id).toBe(people.bartek.id);
      expect(payload.previous_owner).toMatchObject({ id: people.anna.id, name: "Anna" });
    }
    main.anna = main.anna.slice(10);
    main.bartek = [...main.bartek, ...ten];
  });

  test("the pool's allocation never takes what is already somebody's", async ({
    apiAs,
    people,
  }) => {
    const admin = await apiAs("admin");
    const preview = await admin.post<{ available: number }>("/allocations/preview", {
      model: "clients",
      kind: "assign",
      to: people.anna.id,
      count: 1,
      scope: { import: main.import },
    });
    expect(preview.body.available).toBe(70);
    const all = await admin.post<AllocationAnswer>("/allocations", {
      model: "clients",
      kind: "assign",
      to: people.anna.id,
      count: 70,
      scope: { import: main.import },
      idempotencyKey: "e2e-12-rest",
    });
    expect(all.status).toBe(201);
    const items = query<{ record_id: string; previous_owner_id: string | null }>(
      "SELECT record_id, previous_owner_id FROM allocation_items WHERE batch_id = ?",
      [all.body.batch.id],
    );
    expect(items.every((item) => item.previous_owner_id === null)).toBe(true);
    expect(items.map((item) => item.record_id).some((id) => main.bartek.includes(id))).toBe(false);
    expect(await total(admin, { import: main.import, owner: "none" })).toBe(0);
    main.anna = [...main.anna, ...items.map((item) => item.record_id)];
  });

  test("a deactivated salesperson keeps their book until the administrator moves it; a deactivated recipient refuses a batch", async ({
    apiAs,
    anonymous,
    people,
  }) => {
    const admin = await apiAs("admin");
    const leaving = await admin.post<{ token: string; user: { id: string } }>("/users/invite", {
      email: "leaver@example.test",
      role: "sales",
      name: "Leaver",
    });
    expect(
      (
        await anonymous.post("/auth/invite/accept", {
          token: leaving.body.token,
          password: "leaver-leaver-leaver",
        })
      ).status,
    ).toBe(200);
    const leaver = leaving.body.user.id;
    const given = await admin.post<AllocationAnswer>("/allocations", {
      model: "clients",
      kind: "reassign",
      from: people.bartek.id,
      to: leaver,
      ids: main.bartek.slice(0, 5),
      idempotencyKey: "e2e-12-leaver",
    });
    expect(given.status).toBe(201);

    const preview = await admin.post<{ available: number }>("/allocations/preview", {
      model: "clients",
      kind: "assign",
      to: leaver,
      count: 1,
      scope: { import: main.import },
    });
    expect(preview.status).toBe(200);
    const deactivated = await admin.patch(`/users/${leaver}`, { status: "disabled" });
    expect(deactivated.status).toBe(200);
    // The preview was before; the commit checks the recipient again.
    const late = await admin.post("/allocations", {
      model: "clients",
      kind: "assign",
      to: leaver,
      count: 1,
      scope: { import: main.import },
      idempotencyKey: "e2e-12-late",
    });
    expect(late.status).toBeGreaterThanOrEqual(400);
    expect(late.status).toBeLessThan(500);

    // Nothing vanished: the five are still the leaver's, with their history.
    expect(count("SELECT 1 FROM records WHERE owner_id = ?", [leaver])).toBe(5);
    expect(count("SELECT 1 FROM allocation_batches WHERE to_user_id = ?", [leaver])).toBe(1);
    const back = await admin.post<AllocationAnswer>("/allocations", {
      model: "clients",
      kind: "reassign",
      from: leaver,
      to: people.bartek.id,
      ids: main.bartek.slice(0, 5),
      idempotencyKey: "e2e-12-back",
    });
    expect(back.status).toBe(201);
    expect(back.body.batch.assigned).toBe(5);
    expect(count("SELECT 1 FROM records WHERE owner_id = ?", [leaver])).toBe(0);
  });

  test("an administrator demoted after opening the dialog cannot confirm the batch", async ({
    playwright,
    harness,
    apiAs,
    people,
  }) => {
    const admin = await apiAs("admin");
    const invited = await admin.post<{ token: string; user: { id: string } }>("/users/invite", {
      email: "demoted@example.test",
      role: "admin",
      name: "Demoted",
    });
    const context = await playwright.request.newContext({
      baseURL: harness.mainUrl,
      storageState: noState,
    });
    const demoted = new Api(context, harness.mainUrl);
    // Accepting the invitation signs this context in as the new administrator.
    expect(
      (
        await demoted.post("/auth/invite/accept", {
          token: invited.body.token,
          password: "demoted-demoted-demoted",
        })
      ).status,
    ).toBe(200);

    // The dialog is open: the preview answered this administrator.
    const preview = await demoted.post<{ available: number }>("/allocations/preview", {
      model: "clients",
      kind: "release",
      from: people.anna.id,
      ids: [main.anna[0]],
    });
    expect(preview.status).toBe(200);
    expect(preview.body.available).toBe(1);

    expect((await admin.patch(`/users/${invited.body.user.id}`, { role: "sales" })).status).toBe(
      200,
    );
    const confirm = await demoted.post("/allocations", {
      model: "clients",
      kind: "release",
      from: people.anna.id,
      ids: [main.anna[0]],
      idempotencyKey: "e2e-12-demoted",
    });
    expect(confirm.status).toBe(403);
    expect(count("SELECT 1 FROM allocation_batches WHERE idempotency_key = 'e2e-12-demoted'")).toBe(
      0,
    );
    expect(
      query<{ owner_id: string }>("SELECT owner_id FROM records WHERE id = ?", [
        main.anna[0] as string,
      ])[0]?.owner_id,
    ).toBe(people.anna.id);
    await context.dispose();
  });
});
