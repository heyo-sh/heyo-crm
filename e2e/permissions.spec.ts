import { expect, readAccounts, storageStatePath, test, type Account } from "./helpers/accounts";
import { Api, errorCode, panelPath } from "./helpers/api";
import { query } from "./helpers/db";
import { Saas } from "./helpers/saas";
import { readHarness } from "./helpers/starter";

/**
 * E2E-13 — the seal between two books, and around the SaaS's key.
 *
 * Anna tries every door to Bartek's client and to one in the pool: the
 * card's address, GET and PATCH by id, the owner filter, the search, the
 * palette, the counts, the timeline, the views, a bulk with a mixture of
 * ids, a direct write to `owner_id` and `lifecycle`, and every
 * administrative endpoint. The SaaS's key tries to do what a key may not.
 * Expected everywhere: a foreign record is 404, an administrative verb 403,
 * a key without the scope 403, a revoked key 401 — and nothing of the
 * other book in any body, HTML or count. The UI is not the lock.
 */
interface Client {
  id: string;
  name: string;
  email: string | null;
  owner_id: string | null;
  lifecycle: string;
  version: number;
}

const marker = "perm";
const fixtures: { bartek: Client; pool: Client; anna: Client; adminKey: string } = {
  bartek: {} as Client,
  pool: {} as Client,
  anna: {} as Client,
  adminKey: "",
};

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ playwright }) => {
  const site = readHarness().mainUrl;
  const people = readAccounts();
  const admin = new Api(
    await playwright.request.newContext({ baseURL: site, storageState: storageStatePath("admin") }),
    site,
  );
  const make = async (name: string, owner: Account | null) => {
    const created = await admin.post<Client>("/clients", {
      data: {
        name,
        email: `${name.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-")}@example.test`,
        notes: `Secret note of ${name}`,
      },
    });
    expect(created.status).toBe(201);
    if (owner)
      expect(
        (
          await admin.post("/allocations", {
            model: "clients",
            kind: "assign",
            to: owner.id,
            ids: [created.body.id],
          })
        ).status,
      ).toBe(201);
    const fresh = await admin.get<Client>(`/clients/${created.body.id}`);
    return fresh.body;
  };
  fixtures.bartek = await make(`${marker} Bartek Secret`, people.bartek);
  fixtures.pool = await make(`${marker} Pool Secret`, null);
  fixtures.anna = await make(`${marker} Anna Own`, people.anna);
  await admin.request.dispose();
});

test.describe("Anna against Bartek's client and the pool", () => {
  test.use({ storageState: storageStatePath("anna") });

  test("by id: the card, GET, PATCH and the timeline answer 404, and nothing of the record is in the HTML", async ({
    page,
    apiAs,
  }) => {
    const anna = await apiAs("anna");
    for (const foreign of [fixtures.bartek, fixtures.pool]) {
      expect((await anna.get(`/clients/${foreign.id}`)).status).toBe(404);
      expect((await anna.get(`/clients/${foreign.id}/timeline`)).status).toBe(404);
      const patched = await anna.patch(`/clients/${foreign.id}`, {
        data: { notes: "pwned" },
        version: foreign.version,
      });
      expect(patched.status).toBe(404);
      expect((await anna.post(`/clients/${foreign.id}/archive`)).status).toBeGreaterThanOrEqual(
        403,
      );
      expect(
        query<{ data: string }>("SELECT data FROM records WHERE id = ?", [foreign.id])[0]?.data,
      ).toContain("Secret note");

      await page.goto(`${panelPath}/clients/${foreign.id}`);
      await expect(page.getByText(/not found|no such|404|Nothing here/i).first()).toBeVisible();
      const html = await page.content();
      expect(html).not.toContain("Secret note");
      expect(html).not.toContain(foreign.email as string);
    }
    // Her own, for contrast.
    expect((await anna.get(`/clients/${fixtures.anna.id}`)).status).toBe(200);
  });

  test("the list: an owner filter, a dropped 'mine', an offset, a search and the views never show another book", async ({
    apiAs,
    people,
  }) => {
    const anna = await apiAs("anna");
    const ids = (answer: { body: { records: Client[] } }) =>
      answer.body.records.map((client) => client.id);
    const foreign = [fixtures.bartek.id, fixtures.pool.id];

    const byOwner = await anna.get<{ records: Client[]; total: number }>("/clients", {
      owner: people.bartek.id,
      count: true,
      limit: 100,
    });
    expect(byOwner.status === 403 || ids(byOwner).every((id) => !foreign.includes(id))).toBe(true);
    const pool = await anna.get<{ records: Client[] }>("/clients", { owner: "none", limit: 100 });
    expect(pool.status === 403 || ids(pool).every((id) => !foreign.includes(id))).toBe(true);
    const everyone = await anna.get<{ records: Client[]; total: number }>("/clients", {
      count: true,
      limit: 100,
      offset: 0,
    });
    expect(everyone.status).toBe(200);
    expect(everyone.body.records.every((client) => client.owner_id === people.anna.id)).toBe(true);
    expect(everyone.body.total).toBe(
      query<{ n: number }>(
        "SELECT COUNT(*) AS n FROM records WHERE owner_id = ? AND archived_at IS NULL AND model_id = (SELECT id FROM models WHERE slug = 'clients')",
        [people.anna.id],
      )[0]?.n,
    );
    const paged = await anna.get<{ records: Client[] }>("/clients", {
      limit: 100,
      offset: 100_000,
    });
    expect(paged.status).toBe(200);
    expect(paged.body.records).toEqual([]);

    const searched = await anna.get<{ records: Client[] }>("/clients", {
      search: `${marker} Bartek`,
    });
    expect(searched.body.records).toEqual([]);
    const own = await anna.get<{ records: Client[] }>("/clients", { search: `${marker} Anna` });
    expect(ids(own)).toEqual([fixtures.anna.id]);
    for (const view of ["to-contact", "registered"]) {
      const viewed = await anna.get<{ records: Client[] }>("/clients", { view, limit: 100 });
      expect(viewed.status).toBe(200);
      expect(ids(viewed).some((id) => foreign.includes(id))).toBe(false);
    }
    // A filter on the owner column, smuggled through `filter`.
    const filtered = await anna.get<{ records: Client[] }>("/clients", {
      filter: JSON.stringify([{ field: "owner_id", op: "eq", value: people.bartek.id }]),
      limit: 100,
    });
    expect(filtered.status >= 400 || ids(filtered).every((id) => !foreign.includes(id))).toBe(true);
  });

  test("the command palette and the sales overview know nothing of the other book", async ({
    page,
    apiAs,
    people,
  }) => {
    await page.goto(`${panelPath}/clients`);
    await page
      .getByRole("complementary")
      .getByRole("button", { name: /Search/ })
      .click();
    const palette = page.getByRole("dialog");
    await expect(palette).toBeVisible();
    const input = palette.getByPlaceholder(/Search clients/);
    await input.fill(`${marker} Bartek`);
    await expect(palette.getByText("Nothing matches.")).toBeVisible();
    await expect(palette.getByText(fixtures.bartek.name)).toHaveCount(0);
    await input.fill(`${marker} Anna`);
    await expect(palette.getByText(fixtures.anna.name)).toBeVisible();
    await page.keyboard.press("Escape");

    const anna = await apiAs("anna");
    const overview = await anna.get<{ pool: number | null; team: { user: { id: string } }[] }>(
      "/sales",
    );
    expect(overview.status).toBe(200);
    expect(overview.body.pool).toBeNull();
    expect(overview.body.team.map((row) => row.user.id)).toEqual([people.anna.id]);
  });

  test("a bulk with a foreign id writes nothing, not even the half that was hers", async ({
    apiAs,
  }) => {
    const anna = await apiAs("anna");
    const before = query<{ data: string; archived_at: number | null }>(
      "SELECT data, archived_at FROM records WHERE id IN (?, ?) ORDER BY id",
      [fixtures.anna.id, fixtures.bartek.id],
    );
    const mixed = await anna.post("/clients/bulk", {
      action: "archive",
      ids: [fixtures.anna.id, fixtures.bartek.id],
    });
    expect(mixed.status).toBeGreaterThanOrEqual(403);
    const narrowed = await anna.post("/clients/bulk", {
      action: "restore",
      all: { import: "imp_nope" },
    });
    expect(narrowed.status).toBe(403);
    expect(
      query("SELECT data, archived_at FROM records WHERE id IN (?, ?) ORDER BY id", [
        fixtures.anna.id,
        fixtures.bartek.id,
      ]),
    ).toEqual(before);
  });

  test("owner_id, lifecycle and external_id are not hers to write, even on her own client", async ({
    apiAs,
    people,
  }) => {
    const anna = await apiAs("anna");
    const current = await anna.get<Client>(`/clients/${fixtures.anna.id}`);
    for (const body of [
      { owner_id: people.bartek.id },
      { owner_id: null },
      { data: { lifecycle: "paying" } },
      { lifecycle: "paying" },
      { data: { external_id: "stolen" } },
      { external_id: "stolen" },
    ]) {
      const answer = await anna.patch(`/clients/${fixtures.anna.id}`, {
        ...body,
        version: current.body.version,
      });
      expect(answer.status, JSON.stringify(body)).toBeGreaterThanOrEqual(400);
      expect(answer.status).toBeLessThan(500);
    }
    const row = query<{ owner_id: string; lifecycle: string; external_id: string | null }>(
      "SELECT owner_id, lifecycle, external_id FROM records WHERE id = ?",
      [fixtures.anna.id],
    )[0];
    expect(row).toEqual({ owner_id: people.anna.id, lifecycle: "lead", external_id: null });
    // What is hers to write still is.
    const ok = await anna.patch<Client>(`/clients/${fixtures.anna.id}`, {
      data: { status: "in-contact", notes: "Called her." },
      version: current.body.version,
    });
    expect(ok.status).toBe(200);
  });

  test("every administrative endpoint is 403; a file or a report is not fetched by guessing an id", async ({
    apiAs,
    people,
  }) => {
    const anna = await apiAs("anna");
    const refused: [string, Promise<{ status: number }>][] = [
      ["an import", anna.get("/imports/imp_nope")],
      [
        "imports upload",
        anna.upload("/imports", {
          model: "clients",
          file: { name: "x.csv", mimeType: "text/csv", buffer: Buffer.from("name\\nX\\n") },
        }),
      ],
      ["narrow by an import", anna.get("/clients", { import: "imp_nope" })],
      ["allocations", anna.get("/allocations")],
      [
        "allocate",
        anna.post("/allocations", {
          model: "clients",
          kind: "assign",
          to: people.anna.id,
          ids: [fixtures.pool.id],
        }),
      ],
      ["api keys", anna.get("/auth/api-keys")],
      ["issue key", anna.post("/auth/api-keys", { name: "x", scopes: ["clients:read"] })],
      ["webhooks", anna.get("/webhooks")],
      [
        "subscribe",
        anna.post("/webhooks", {
          url: "https://example.test/x",
          secret: "sixteen-characters-long",
          events: ["client.assigned"],
        }),
      ],
      ["deliveries", anna.get("/webhooks/deliveries")],
      ["unmatched", anna.get("/events/unmatched")],
      ["models", anna.post("/models", { singular: "X", plural: "Xs" })],
      ["users", anna.get("/users")],
      ["jobs", anna.post("/jobs/run")],
    ];
    for (const [what, pending] of refused) {
      const answer = await pending;
      expect(answer.status, what).toBe(403);
    }
    const imports = query<{ id: string }>("SELECT id FROM imports LIMIT 1");
    if (imports[0]) {
      expect((await anna.get(`/imports/${imports[0].id}/report`)).status).toBe(403);
      expect((await anna.get(`/imports/${imports[0].id}`)).status).toBe(403);
    }
  });
});

test.describe("the SaaS's key against what a key may not do", () => {
  test.use({ storageState: storageStatePath("admin") });

  test("a key does what its scopes say and nothing else; revoked is 401; the query string is not a place for a key", async ({
    playwright,
    harness,
    apiAs,
    people,
  }) => {
    const admin = await apiAs("admin");
    const issued = await admin.post<{ id: string; key: string }>("/auth/api-keys", {
      name: "perm events-only",
      scopes: ["events:write"],
    });
    expect(issued.status).toBe(201);
    const eventsOnly = await Saas.connect(playwright, harness.mainUrl, issued.body.key);

    // Reading needs clients:read.
    const read = await eventsOnly.clientByEmail(fixtures.pool.email as string);
    expect(read.status).toBe(403);
    // Writing contact fields needs clients:write.
    const write = await eventsOnly.upsert("perm-ext-1", { name: "X" });
    expect(write.status).toBe(403);
    // An event is what this key is for.
    const event = await eventsOnly.report({
      id: "perm:1",
      type: "demo_booked",
      occurred_at: new Date().toISOString(),
      client: { email: fixtures.pool.email as string },
    });
    expect(event.status).toBe(202);

    // A key never allocates, never touches the team, never reads another key.
    const bearer = eventsOnly.api;
    expect(
      (
        await bearer.post("/allocations", {
          model: "clients",
          kind: "assign",
          to: people.anna.id,
          ids: [fixtures.pool.id],
        })
      ).status,
    ).toBe(403);
    expect((await bearer.get("/users")).status).toBe(403);
    expect((await bearer.patch(`/users/${people.anna.id}`, { role: "admin" })).status).toBe(403);
    expect((await bearer.get("/auth/api-keys")).status).toBe(403);
    expect((await bearer.get("/webhooks")).status).toBe(403);
    expect((await bearer.get("/clients")).status).toBe(403);

    // A full key may not write the owner, the status or the notes.
    const full = await admin.post<{ id: string; key: string }>("/auth/api-keys", {
      name: "perm full",
      scopes: ["clients:read", "clients:write", "events:write"],
    });
    const saas = await Saas.connect(playwright, harness.mainUrl, full.body.key);
    const pinned = await saas.report({
      id: "perm:pin",
      type: "demo_booked",
      occurred_at: new Date().toISOString(),
      client: { external_id: "perm-pool", email: fixtures.pool.email as string },
    });
    expect(pinned.status).toBe(202);
    for (const body of [
      { owner_id: people.anna.id },
      { status: "declined" },
      { notes: "from the saas" },
      { lifecycle: "paying" },
    ]) {
      const answer = await saas.upsert("perm-pool", body);
      // Refused with the field named (422 validation_failed), never written.
      expect(answer.status, JSON.stringify(body)).toBe(422);
      expect(errorCode(answer)).toBe("validation_failed");
    }
    const row = query<{ owner_id: string | null; data: string; lifecycle: string }>(
      "SELECT owner_id, data, lifecycle FROM records WHERE id = ?",
      [fixtures.pool.id],
    )[0];
    expect(row?.owner_id).toBeNull();
    expect(row?.lifecycle).toBe("lead");
    expect(JSON.parse(row?.data ?? "{}")).toMatchObject({
      status: "new",
      notes: `Secret note of ${fixtures.pool.name}`,
    });
    const allowed = await saas.upsert("perm-pool", {
      company: "From the SaaS",
    });
    expect(allowed.status).toBe(200);
    expect(allowed.body).not.toHaveProperty("notes");

    // In the query string: refused, and not a credential.
    const inQuery = await bearer
      .with({ authorization: "" })
      .get(
        `/v1/clients?email=${encodeURIComponent(fixtures.pool.email as string)}&api_key=${full.body.key}`,
      );
    expect(inQuery.status).toBe(401);

    // Revoked: 401 at once.
    expect((await admin.delete(`/auth/api-keys/${issued.body.id}`)).status).toBeLessThan(300);
    const afterRevoke = await eventsOnly.report({
      id: "perm:2",
      type: "demo_booked",
      occurred_at: new Date().toISOString(),
      client: { email: fixtures.pool.email as string },
    });
    expect(afterRevoke.status).toBe(401);
    expect(errorCode(afterRevoke)).not.toBe("500");

    // Rotated: the old value is dead, the new one lives.
    const rotated = await admin.post<{ key: string }>(`/auth/api-keys/${full.body.id}/rotate`);
    expect(rotated.status).toBe(201);
    expect((await saas.client("perm-pool")).status).toBe(401);
    const next = await Saas.connect(playwright, harness.mainUrl, rotated.body.key);
    expect((await next.client("perm-pool")).status).toBe(200);
    expect(
      query<{ n: number }>("SELECT COUNT(*) AS n FROM api_keys WHERE key_hash LIKE ?", [
        `%${rotated.body.key.slice(-12)}%`,
      ])[0]?.n,
      "the value is not stored",
    ).toBe(0);
  });

  test("the rate limit answers 429 with Retry-After and loses nothing it accepted", async ({
    playwright,
    harness,
    apiAs,
  }) => {
    const admin = await apiAs("admin");
    const issued = await admin.post<{ id: string; key: string }>("/auth/api-keys", {
      name: "perm burst",
      scopes: ["events:write", "clients:read"],
    });
    const saas = await Saas.connect(playwright, harness.mainUrl, issued.body.key);
    // 600 per minute per key is the template's limit; 650 inside the
    // minute must end in some 429s and no 5xx, and every accepted event is
    // in the database. Forty in flight at a time: the limit is the
    // engine's per-key window, not how many sockets `wrangler dev`'s proxy
    // can hold open at once, and 650 at once is a test of the latter.
    const answers: Awaited<ReturnType<typeof saas.report>>[] = [];
    for (let start = 0; start < 650; start += 40) {
      const wave = Array.from({ length: Math.min(40, 650 - start) }, (_, offset) =>
        saas.report({
          id: `perm:burst:${start + offset}`,
          type: "demo_booked",
          occurred_at: new Date().toISOString(),
          client: { email: fixtures.pool.email as string },
        }),
      );
      answers.push(...(await Promise.all(wave)));
    }
    const accepted = answers.filter((answer) => answer.status === 202 || answer.status === 200);
    const limited = answers.filter((answer) => answer.status === 429);
    expect(answers.some((answer) => answer.status >= 500)).toBe(false);
    expect(limited.length).toBeGreaterThan(0);
    expect(limited.every((answer) => Number(answer.headers["retry-after"]) > 0)).toBe(true);
    expect(accepted.length + limited.length).toBe(650);
    expect(
      query<{ n: number }>(
        "SELECT COUNT(*) AS n FROM events WHERE external_id LIKE 'perm:burst:%'",
      )[0]?.n,
    ).toBe(accepted.length);
    await admin.delete(`/auth/api-keys/${issued.body.id}`);
  });
});
