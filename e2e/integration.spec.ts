import { expect, storageStatePath, test } from "./helpers/accounts";
import { Api, errorCode, panelPath, until } from "./helpers/api";
import { count, query } from "./helpers/db";
import { at, Saas } from "./helpers/saas";
import { readHarness } from "./helpers/starter";
import { verifyHeyoSignature, WebhookReceiver } from "./helpers/webhook-receiver";

/**
 * E2E-15 — the API for the SaaS: keys, events, matching; E2E-16 — the
 * webhooks out: signature, outbox, retry, dead state, replay, cron.
 *
 * The receiver is this process; the Worker reaches it over a real socket.
 * Retries are staged by telling the receiver how to answer and then asking
 * the engine to run its `webhook-retry` sweep — through `POST /jobs/run`,
 * which is what the cron calls, and once through the cron trigger itself
 * (`/cdn-cgi/handler/scheduled`, which `wrangler dev --test-scheduled`
 * exposes) so `crmScheduled` is the code path proven, not a stand-in.
 */
test.describe.configure({ mode: "serial" });

interface Delivery {
  id: string;
  eventId: string;
  eventType: string;
  status: "pending" | "delivered" | "failed";
  attempt: number;
  responseStatus: number | null;
  responseBody: string | null;
  error: string | null;
}
interface StoredEvent {
  id: string;
  externalId: string;
  type: string;
  status: string;
  reason: string | null;
  recordId: string | null;
  client: { externalId: string | null; email: string | null };
}

const receiver = new WebhookReceiver();
const secret = "integration-webhook-secret-32-chars!";
const state = { key: "", keyId: "", webhookId: "" };

test.beforeAll(async () => {
  await receiver.start();
});
test.afterAll(async () => {
  await receiver.stop();
});

/** The engine's retry sweep, as the cron runs it. */
async function sweep(admin: Api): Promise<void> {
  const ran = await admin.post("/jobs/run?only=webhook-retry");
  expect(ran.status).toBe(200);
}

/** An attempt that has been recorded, as opposed to one claimed and in flight. */
function settled(entry: Delivery): boolean {
  return entry.status === "delivered" || entry.responseStatus !== null || entry.error !== null;
}

async function deliveriesOf(admin: Api, webhookId: string): Promise<Delivery[]> {
  const answer = await admin.get<{ entries: Delivery[] }>(`/webhooks/${webhookId}/deliveries`, {
    limit: 200,
  });
  expect(answer.status).toBe(200);
  return answer.body.entries;
}

test.describe("E2E-15 — keys, events and matching", () => {
  test.use({ storageState: storageStatePath("admin") });

  test("a key is shown once, listed by prefix and last four, stored as a hash; rotation kills the old one at once", async ({
    apiAs,
    playwright,
    harness,
  }) => {
    const admin = await apiAs("admin");
    const issued = await admin.post<{ id: string; key: string; prefix: string; last4: string }>(
      "/auth/api-keys",
      { name: "integration SaaS", scopes: ["events:write", "clients:read", "clients:write"] },
    );
    expect(issued.status).toBe(201);
    state.key = issued.body.key;
    state.keyId = issued.body.id;
    const listed = await admin.get<{ keys: { id: string; prefix: string; last4: string }[] }>(
      "/auth/api-keys",
    );
    const mine = listed.body.keys.find((key) => key.id === issued.body.id);
    expect(mine).toMatchObject({ prefix: issued.body.prefix, last4: state.key.slice(-4) });
    expect(listed.text).not.toContain(state.key);
    const stored = query<{ key_hash: string; prefix: string; last4: string }>(
      "SELECT key_hash, prefix, last4 FROM api_keys WHERE id = ?",
      [issued.body.id],
    )[0];
    expect(stored?.key_hash).not.toContain(state.key);
    expect(stored?.key_hash.length).toBeGreaterThanOrEqual(32);
    expect(state.key.startsWith(stored?.prefix ?? "nope")).toBe(true);

    const first = await Saas.connect(playwright, harness.mainUrl, state.key);
    expect((await first.clientByEmail("nobody@example.test")).status).toBe(404);
    const rotated = await admin.post<{ id: string; key: string }>(
      `/auth/api-keys/${issued.body.id}/rotate`,
    );
    expect(rotated.status).toBe(201);
    expect((await first.clientByEmail("nobody@example.test")).status).toBe(401);
    state.key = rotated.body.key;
    state.keyId = rotated.body.id;
    const second = await Saas.connect(playwright, harness.mainUrl, state.key);
    expect((await second.clientByEmail("nobody@example.test")).status).toBe(404);
  });

  test("registered by external id: timeline, lifecycle, 202 with the client; the same id three times is one line", async ({
    apiAs,
    playwright,
    harness,
  }) => {
    const admin = await apiAs("admin");
    const saas = await Saas.connect(playwright, harness.mainUrl, state.key);
    // The external id is the SaaS's to set: through its own API, not the panel.
    const created = await saas.upsert("integra-1", {
      name: "Integra One",
      email: "integra-one@example.test",
    });
    expect(created.status).toBe(201);

    const event = {
      id: "integra:signup:1",
      type: "registered",
      occurred_at: at(0),
      client: { external_id: "integra-1" },
      data: { plan: "trial" },
    };
    const first = await saas.report(event);
    expect(first.status).toBe(202);
    expect(first.body).toMatchObject({
      replayed: false,
      event: { status: "processed" },
      client: { id: created.body.id, lifecycle: "registered" },
    });
    const again = await saas.report(event);
    const third = await saas.report(event);
    expect([again.status, third.status]).toEqual([200, 200]);
    expect(again.body).toMatchObject({ replayed: true, client: { id: created.body.id } });
    expect(third.body.client?.id).toBe(created.body.id);
    const timeline = await admin.get<{ entries: { type: string }[] }>(
      `/clients/${created.body.id}/timeline`,
    );
    expect(timeline.body.entries.filter((entry) => entry.type === "event")).toHaveLength(1);
    expect(count("SELECT 1 FROM events WHERE external_id = 'integra:signup:1'")).toBe(1);
  });

  test("by email, the external id is pinned; later events by that id reach the same client", async ({
    apiAs,
    playwright,
    harness,
  }) => {
    const admin = await apiAs("admin");
    const saas = await Saas.connect(playwright, harness.mainUrl, state.key);
    const created = await admin.post<{ id: string }>("/clients", {
      data: { name: "Integra Two", email: "Integra-Two@Example.test" },
    });
    const byEmail = await saas.report({
      id: "integra:2:a",
      type: "activated",
      occurred_at: at(0),
      client: { external_id: "integra-2", email: "integra-two@example.test" },
    });
    expect(byEmail.status).toBe(202);
    expect(byEmail.body.client?.id).toBe(created.body.id);
    expect(
      query<{ external_id: string }>("SELECT external_id FROM records WHERE id = ?", [
        created.body.id,
      ])[0]?.external_id,
    ).toBe("integra-2");
    const byId = await saas.report({
      id: "integra:2:b",
      type: "demo_booked",
      occurred_at: at(1),
      client: { external_id: "integra-2" },
    });
    expect(byId.body.client?.id).toBe(created.body.id);
    const looked = await saas.client("integra-2");
    expect(looked.body).toMatchObject({ id: created.body.id, lifecycle: "active", owner: null });
  });

  test("delivered out of order, the lifecycle follows the newest occurred_at; churned churns; a custom type is only a line", async ({
    apiAs,
    playwright,
    harness,
  }) => {
    const admin = await apiAs("admin");
    const saas = await Saas.connect(playwright, harness.mainUrl, state.key);
    const created = await saas.upsert("integra-3", {
      name: "Integra Three",
      email: "integra-three@example.test",
    });
    expect(created.status).toBe(201);
    const lifecycle = () =>
      query<{ lifecycle: string }>("SELECT lifecycle FROM records WHERE id = ?", [
        created.body.id,
      ])[0]?.lifecycle;

    // registered (t0) → subscribed (t20) → activated (t10), delivered as
    // subscribed, registered, activated: the newest by occurred_at wins.
    expect(
      (
        await saas.report({
          id: "integra:3:sub",
          type: "subscribed",
          occurred_at: at(20),
          client: { external_id: "integra-3" },
        })
      ).status,
    ).toBe(202);
    expect(lifecycle()).toBe("paying");
    expect(
      (
        await saas.report({
          id: "integra:3:reg",
          type: "registered",
          occurred_at: at(0),
          client: { external_id: "integra-3" },
        })
      ).status,
    ).toBe(202);
    expect(lifecycle()).toBe("paying");
    expect(
      (
        await saas.report({
          id: "integra:3:act",
          type: "activated",
          occurred_at: at(10),
          client: { external_id: "integra-3" },
        })
      ).status,
    ).toBe(202);
    expect(lifecycle()).toBe("paying");

    expect(
      (
        await saas.report({
          id: "integra:3:demo",
          type: "demo_booked",
          occurred_at: at(30),
          client: { external_id: "integra-3" },
          data: { when: "tomorrow" },
        })
      ).status,
    ).toBe(202);
    expect(lifecycle()).toBe("paying");
    expect(
      (
        await saas.report({
          id: "integra:3:churn",
          type: "churned",
          occurred_at: at(40),
          client: { external_id: "integra-3" },
        })
      ).status,
    ).toBe(202);
    expect(lifecycle()).toBe("churned");
    const timeline = await admin.get<{
      entries: { type: string; data: Record<string, unknown> }[];
    }>(`/clients/${created.body.id}/timeline`);
    expect(timeline.body.entries.filter((entry) => entry.type === "event")).toHaveLength(5);
  });

  test("no match creates a client in the pool from the SaaS; a conflict waits in Unmatched and is attached from the panel", async ({
    page,
    apiAs,
    playwright,
    harness,
  }) => {
    const admin = await apiAs("admin");
    const saas = await Saas.connect(playwright, harness.mainUrl, state.key);

    const unknown = await saas.report({
      id: "integra:new",
      type: "registered",
      occurred_at: at(0),
      client: { external_id: "integra-new", email: "integra-new@example.test" },
    });
    expect(unknown.status).toBe(202);
    expect(unknown.body.client).toMatchObject({ lifecycle: "registered", owner: null });
    const made = query<{ source: string; owner_id: string | null; external_id: string }>(
      "SELECT source, owner_id, external_id FROM records WHERE id = ?",
      [unknown.body.client?.id as string],
    )[0];
    expect(made).toEqual({ source: "saas", owner_id: null, external_id: "integra-new" });

    // A says one thing, B another: nothing is merged.
    const a = await saas.upsert("integra-a", {
      name: "Integra A",
      email: "integra-a@example.test",
    });
    const b = await admin.post<{ id: string; version: number }>("/clients", {
      data: { name: "Integra B", email: "integra-b@example.test" },
    });
    expect([a.status, b.status]).toEqual([201, 201]);
    const before = query(
      "SELECT id, data, lifecycle, external_id, version FROM records WHERE id IN (?, ?) ORDER BY id",
      [a.body.id, b.body.id],
    );
    const conflict = await saas.report({
      id: "integra:conflict",
      type: "registered",
      occurred_at: at(0),
      client: { external_id: "integra-a", email: "integra-b@example.test" },
    });
    expect(conflict.status).toBe(202);
    expect(conflict.body.event.status).toBe("unmatched");
    expect(conflict.body.client).toBeNull();
    expect(
      query(
        "SELECT id, data, lifecycle, external_id, version FROM records WHERE id IN (?, ?) ORDER BY id",
        [a.body.id, b.body.id],
      ),
    ).toEqual(before);
    const waiting = await admin.get<{ events: StoredEvent[] }>("/events/unmatched");
    const parked = waiting.body.events.find((event) => event.externalId === "integra:conflict");
    expect(parked).toMatchObject({ status: "unmatched", reason: "conflict" });

    // The panel: Settings → Events, what waits → Attach → find A → Attach.
    await page.goto(`${panelPath}/settings/events?status=unmatched`);
    const row = page.getByRole("row", { name: /integra-b@example\.test integra-a/ });
    await expect(row).toBeVisible();
    await expect(row.getByText("id and email disagree")).toBeVisible();
    await row.getByRole("button", { name: "Attach" }).click();
    const dialog = page.getByRole("dialog", { name: "Attach to a client" });
    await dialog.getByLabel("Find the client").fill("Integra A");
    await dialog.getByRole("button", { name: /Integra A/ }).click();
    await dialog.getByRole("button", { name: "Attach", exact: true }).click();
    await expect(page.getByText("Attached and processed.")).toBeVisible();
    // The panel moves to the client's card; the list no longer has the event.
    await expect(page.locator('output[aria-label="External ID"]')).toHaveText("integra-a");
    await page.goto(`${panelPath}/settings/events?status=unmatched`);
    await expect(page.getByRole("table")).toBeVisible();
    await expect(page.getByRole("row", { name: /integra-b@example\.test integra-a/ })).toHaveCount(
      0,
    );

    const afterA = query<{ lifecycle: string }>("SELECT lifecycle FROM records WHERE id = ?", [
      a.body.id,
    ])[0];
    expect(afterA?.lifecycle).toBe("registered");
    expect(
      query<{ lifecycle: string }>("SELECT lifecycle FROM records WHERE id = ?", [b.body.id])[0]
        ?.lifecycle,
    ).toBe("lead");
    const stored = query<{ status: string; record_id: string }>(
      "SELECT status, record_id FROM events WHERE external_id = 'integra:conflict'",
    )[0];
    expect(stored).toEqual({ status: "processed", record_id: a.body.id });

    // An archived-only match waits too, and is dismissed from the panel.
    expect((await admin.post(`/clients/${b.body.id}/archive`)).status).toBe(200);
    const archived = await saas.report({
      id: "integra:archived",
      type: "registered",
      occurred_at: at(0),
      client: { email: "integra-b@example.test" },
    });
    expect(archived.body.event.status).toBe("unmatched");
    await page.goto(`${panelPath}/settings/events?status=unmatched`);
    const archivedRow = page.getByRole("row", { name: /integra-b@example\.test/ }).first();
    await expect(archivedRow.getByRole("cell", { name: /archived/ })).toBeVisible();
    await archivedRow.getByRole("button", { name: "Dismiss event" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Dismiss", exact: true }).click();
    await expect(page.getByRole("row", { name: /integra-b@example\.test/ })).toHaveCount(0);
    await expect
      .poll(
        () =>
          query<{ status: string }>(
            "SELECT status FROM events WHERE external_id = 'integra:archived'",
          )[0]?.status,
      )
      .toBe("dismissed");
  });

  test("PUT writes only the allowed fields; GET answers owner and lifecycle; OpenAPI describes every /v1 route; bad bodies write nothing", async ({
    apiAs,
    playwright,
    harness,
    anonymous,
    people,
  }) => {
    const admin = await apiAs("admin");
    const saas = await Saas.connect(playwright, harness.mainUrl, state.key);

    const upserted = await saas.upsert("integra-put", {
      name: "Integra Put",
      email: "integra-put@example.test",
      phone: "+48 600 700 800",
      company: "Put Co",
    });
    expect(upserted.status).toBe(201);
    expect(upserted.body).toMatchObject({
      external_id: "integra-put",
      lifecycle: "lead",
      status: "new",
      owner: null,
    });
    expect(upserted.body).not.toHaveProperty("notes");
    const again = await saas.upsert("integra-put", { company: "Put & Sons" });
    expect(again.status).toBe(200);
    expect(again.body.company).toBe("Put & Sons");
    expect(count("SELECT 1 FROM records WHERE external_id = 'integra-put'")).toBe(1);

    // Allocated: the SaaS sees "your owner is Anna".
    expect(
      (
        await admin.post("/allocations", {
          model: "clients",
          kind: "assign",
          to: people.anna.id,
          ids: [upserted.body.id],
        })
      ).status,
    ).toBe(201);
    const looked = await saas.clientByEmail("integra-put@example.test");
    expect(looked.body.owner).toMatchObject({
      id: people.anna.id,
      name: "Anna",
      email: people.anna.email,
    });
    expect((await saas.clientByEmail("integra-new@example.test")).body.owner).toBeNull();

    // The document is generated from the router, so every route is in it.
    const openapi = await anonymous.get<{ paths: Record<string, Record<string, unknown>> }>(
      "/openapi.json",
    );
    expect(openapi.status).toBe(200);
    expect(openapi.body.paths["/v1/events"]).toHaveProperty("post");
    expect(openapi.body.paths["/v1/clients"]).toHaveProperty("get");
    expect(openapi.body.paths["/v1/clients/{external_id}"]).toHaveProperty("get");
    expect(openapi.body.paths["/v1/clients/{external_id}"]).toHaveProperty("put");
    expect(openapi.body.paths["/webhooks/deliveries/{id}/retry"]).toHaveProperty("post");

    // Nothing half-written for a bad body.
    const events = count("SELECT 1 FROM events");
    const records = count("SELECT 1 FROM records");
    for (const body of [
      {
        id: "integra:bad:1",
        type: "registered",
        client: { external_id: "integra-bad" },
      }, // no occurred_at
      {
        id: "integra:bad:2",
        type: "registered",
        occurred_at: "yesterday",
        client: { external_id: "integra-bad" },
      },
      {
        id: "integra:bad:3",
        occurred_at: at(0),
        client: { external_id: "integra-bad" },
      }, // no type
      { id: "integra:bad:4", type: "registered", occurred_at: at(0) }, // no client
      {
        type: "registered",
        occurred_at: at(0),
        client: { external_id: "integra-bad" },
      }, // no id
    ]) {
      const answer = await saas.api.post("/v1/events", body);
      expect(answer.status, JSON.stringify(body)).toBe(422);
      expect(errorCode(answer)).toBe("validation_failed");
    }
    // Over the body limit: a 413, or a connection the Worker closed before
    // the body had finished arriving — the client sees a reset. Either way
    // the proof is the database, not the status.
    const huge = await saas.api
      .post("/v1/events", {
        id: "integra:huge",
        type: "registered",
        occurred_at: at(0),
        client: { external_id: "integra-bad" },
        data: { blob: "x".repeat(2_000_000) },
      })
      .catch((error: Error) => ({ status: 0, body: null, text: error.message, headers: {} }));
    expect(
      huge.status === 413 || (huge.status === 0 && /ECONNRESET|EPIPE|socket/.test(huge.text)),
      `huge body: ${huge.status} ${huge.text.slice(0, 80)}`,
    ).toBe(true);
    expect(count("SELECT 1 FROM events WHERE external_id = 'integra:huge'")).toBe(0);
    expect(count("SELECT 1 FROM events")).toBe(events);
    expect(count("SELECT 1 FROM records")).toBe(records);
  });
});

test.describe("E2E-16 — webhooks out", () => {
  test.use({ storageState: storageStatePath("admin") });

  test("Send test from the panel reaches the receiver, signed; the log shows 200 and the receiver's own body", async ({
    page,
    apiAs,
  }) => {
    const admin = await apiAs("admin");
    await page.goto(`${panelPath}/settings/webhooks`);
    await page.getByRole("button", { name: "Subscribe receiver" }).click();
    const dialog = page.getByRole("dialog", { name: "New subscription" });
    await dialog.getByLabel("URL").fill(receiver.url);
    await dialog.getByLabel("Secret").fill(secret);
    // Only the three the main flow is about; `client.updated` would make
    // every edit elsewhere in the suite a delivery here.
    for (const event of ["client.updated", "client.archived"]) {
      const box = dialog.getByRole("checkbox", { name: event });
      if (await box.isChecked()) await box.uncheck();
    }
    await dialog.getByRole("button", { name: "Subscribe" }).click();
    await expect(page.getByText("Subscribed.")).toBeVisible();
    const hooks = await admin.get<{ webhooks: { id: string; url: string; events: string[] }[] }>(
      "/webhooks",
    );
    const mine = hooks.body.webhooks.find((hook) => hook.url === receiver.url);
    expect(mine?.events.sort()).toEqual([
      "client.assigned",
      "client.reassigned",
      "client.unassigned",
    ]);
    state.webhookId = mine?.id as string;
    // The secret is encrypted at rest.
    const stored = query<{ secret: string }>(
      "SELECT secret_encrypted AS secret FROM webhooks WHERE id = ?",
      [state.webhookId],
    )[0];
    expect(stored?.secret).not.toContain(secret);

    const row = page.getByRole("row", {
      name: new RegExp(receiver.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    });
    await row.getByRole("button", { name: "Send test" }).click();
    await expect(page.getByText(/Test delivered: the receiver answered 200/)).toBeVisible();
    const [test] = await receiver.waitFor(1);
    expect(verifyHeyoSignature(test?.headers["x-heyo-signature"], test?.body ?? "", secret)).toBe(
      true,
    );
    expect(
      verifyHeyoSignature(test?.headers["x-heyo-signature"], `${test?.body ?? ""} `, secret),
      "a changed body fails",
    ).toBe(false);
    expect(
      verifyHeyoSignature(
        test?.headers["x-heyo-signature"],
        test?.body ?? "",
        "another-secret-entirely",
      ),
      "another secret fails",
    ).toBe(false);
    expect(test?.headers["content-type"]).toContain("application/json");

    // The log: delivered, 200, and the body the receiver sent back.
    const logRow = page.getByRole("row", { name: /delivered.*200/ }).first();
    await expect(logRow).toBeVisible();
    await expect(logRow).toContainText('{"ok":true}');
  });

  test("500 twice, then 200: delivered at the third attempt, the log shows three attempts with backoff", async ({
    apiAs,
    people,
  }) => {
    const admin = await apiAs("admin");
    receiver.mode = "fail";
    const created = await admin.post<{ id: string }>("/clients", {
      data: { name: "Retry One", email: "retry-one@example.test" },
    });
    const allocated = await admin.post("/allocations", {
      model: "clients",
      kind: "assign",
      to: people.anna.id,
      ids: [created.body.id],
    });
    expect(allocated.status).toBe(201);

    const delivery = await until(
      async () =>
        (await deliveriesOf(admin, state.webhookId)).find(
          (entry) => entry.eventType === "client.assigned" && entry.attempt >= 1 && settled(entry),
        ),
      { what: "the first attempt" },
    );
    expect(delivery).toMatchObject({ status: "pending", attempt: 1, responseStatus: 500 });
    const firstAt = (receiver.received.at(-1) as { at: number }).at;

    // Backoff is 2s after the first failure, 4s after the second; the sweep
    // picks up what is due. Run it until the second attempt has happened.
    await until(
      async () => {
        await sweep(admin);
        return (await deliveriesOf(admin, state.webhookId)).find(
          (entry) => entry.id === delivery.id && entry.attempt >= 2 && settled(entry),
        );
      },
      { what: "the second attempt", every: 1_000 },
    );
    const secondAt = (receiver.received.at(-1) as { at: number }).at;
    expect(secondAt - firstAt).toBeGreaterThanOrEqual(1_900);

    receiver.mode = "ok";
    const done = await until(
      async () => {
        await sweep(admin);
        const found = (await deliveriesOf(admin, state.webhookId)).find(
          (entry) => entry.id === delivery.id,
        );
        return found?.status === "delivered" ? found : undefined;
      },
      { what: "the third attempt", every: 1_000 },
    );
    expect(done).toMatchObject({ status: "delivered", attempt: 3, responseStatus: 200 });
    const thirdAt = (receiver.received.at(-1) as { at: number }).at;
    expect(thirdAt - secondAt).toBeGreaterThanOrEqual(3_900);
    // The event arrived with the same id each time, and the receiver
    // deduplicates on it.
    const ids = new Set(receiver.ofType("client.assigned").map((entry) => entry.json?.id));
    expect(ids.size).toBe(1);
  });

  test("a receiver that is down for every attempt: failed, visible in the panel; Replay delivers it once it is back", async ({
    page,
    apiAs,
    people,
  }) => {
    test.setTimeout(240_000);
    const admin = await apiAs("admin");
    receiver.mode = "drop";
    const created = await admin.post<{ id: string }>("/clients", {
      data: { name: "Retry Two", email: "retry-two@example.test" },
    });
    expect(
      (
        await admin.post("/allocations", {
          model: "clients",
          kind: "assign",
          to: people.bartek.id,
          ids: [created.body.id],
        })
      ).status,
    ).toBe(201);

    const failed = await until(
      async () => {
        await sweep(admin);
        return (await deliveriesOf(admin, state.webhookId)).find(
          (entry) => entry.eventType === "client.assigned" && entry.status === "failed",
        );
      },
      { what: "the delivery to be parked as failed", timeoutMs: 180_000, every: 1_000 },
    );
    expect(failed.attempt).toBe(5);
    expect(failed.responseStatus).toBeNull();
    expect(failed.error).not.toBeNull();
    // Dead, and said so: the failure is a job failure the panel can list.
    const failures = await admin.get<{ failures: { type: string }[] }>("/jobs/failures", {
      type: "webhook-retry",
    });
    expect(failures.status).toBe(200);

    receiver.mode = "ok";
    const before = receiver.ofType("client.assigned").length;
    await page.goto(`${panelPath}/settings/webhooks`);
    const row = page.getByRole("row", { name: /failed/ }).first();
    await expect(row).toBeVisible();
    await row.getByRole("button", { name: "Replay" }).click();
    await expect(page.getByText("Replayed.")).toBeVisible();
    await receiver.waitFor(before + 1, (entry) => entry.json?.type === "client.assigned");
    const replayed = (await deliveriesOf(admin, state.webhookId)).filter(
      (entry) => entry.eventId === failed.eventId,
    );
    expect(replayed.some((entry) => entry.status === "delivered")).toBe(true);
    // The original attempt stays readable in the log, failed as it was.
    expect(replayed.some((entry) => entry.id === failed.id && entry.status === "failed")).toBe(
      true,
    );
    const last = receiver.received.at(-1);
    expect(last?.json?.id).toBe(failed.eventId);
    expect(verifyHeyoSignature(last?.headers["x-heyo-signature"], last?.body ?? "", secret)).toBe(
      true,
    );
  });

  test("the cron delivers what a request left behind: crmScheduled drains the outbox", async ({
    apiAs,
    people,
    anonymous,
  }) => {
    const admin = await apiAs("admin");
    // Stage a pending retry — the receiver refuses once — then let the
    // cron, not a request, finish it.
    receiver.mode = "fail";
    const created = await admin.post<{ id: string }>("/clients", {
      data: { name: "Cron One", email: "cron-one@example.test" },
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
    const pending = await until(
      async () =>
        (await deliveriesOf(admin, state.webhookId)).find(
          (entry) =>
            entry.status === "pending" &&
            entry.attempt === 1 &&
            entry.responseStatus === 500 &&
            settled(entry),
        ),
      { what: "a pending retry" },
    );
    receiver.mode = "ok";
    await new Promise((resolve) => setTimeout(resolve, 2_500));

    // `wrangler dev --test-scheduled`: the minute cron, exactly as Cloudflare would call it.
    const cron = await anonymous.request.get(
      `${readHarness().mainUrl}/cdn-cgi/handler/scheduled?cron=*+*+*+*+*`,
    );
    expect(cron.status()).toBe(200);
    const delivered = await until(
      async () =>
        (await deliveriesOf(admin, state.webhookId)).find(
          (entry) => entry.id === pending.id && entry.status === "delivered",
        ),
      { what: "the cron's delivery", timeoutMs: 30_000 },
    );
    expect(delivered.attempt).toBe(2);
  });

  test("a paused subscription gets nothing new and keeps its log; the payload never carries notes; http is refused outside the local allowance", async ({
    apiAs,
    people,
  }) => {
    const admin = await apiAs("admin");
    const logBefore = (await deliveriesOf(admin, state.webhookId)).length;
    expect((await admin.patch(`/webhooks/${state.webhookId}`, { active: false })).status).toBe(200);
    const created = await admin.post<{ id: string }>("/clients", {
      data: { name: "Paused One", email: "paused-one@example.test", notes: "Never in a webhook." },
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
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect((await deliveriesOf(admin, state.webhookId)).length).toBe(logBefore);
    expect((await admin.patch(`/webhooks/${state.webhookId}`, { active: true })).status).toBe(200);

    for (const entry of receiver.received) {
      expect(entry.body).not.toContain("notes");
      expect(entry.body).not.toContain("Never in a webhook");
    }

    const refused = await admin.post("/webhooks", {
      url: "http://hooks.example.com/crm",
      secret: "sixteen-characters-at-least",
      events: ["client.assigned"],
    });
    expect(refused.status).toBe(422);
    const accepted = await admin.post<{ id: string }>("/webhooks", {
      url: "https://hooks.example.com/crm",
      secret: "sixteen-characters-at-least",
      events: ["client.assigned"],
    });
    expect(accepted.status).toBe(201);
    expect((await admin.delete(`/webhooks/${accepted.body.id}`)).status).toBeLessThan(300);
  });
});
