import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import type { ModelDefinition } from "../src/types/models";
import type { WebhookDelivery, WebhookPayload, WebhookSubscription } from "../src/types/webhooks";
import { decryptSecret, encryptSecret } from "../src/webhooks/crypto";
import { verifySignature } from "../src/webhooks/sign";
import { body, createHarness, jsonRequest, users, type Harness } from "./support";

/**
 * Outgoing webhooks: the subscription, the signed
 * delivery through the outbox, retry with backoff, the dead-letter state,
 * replay and test — E2E-16, with a receiver that is a function.
 *
 * The receiver is `globalThis.fetch`, replaced for the suite: the service
 * resolves `fetch` per call, so what the test installs is what a delivery
 * uses, and nothing in the engine knows it is being watched.
 */
const encryptionKey = "test-encryption-key-of-32-characters!";
const secret = "whsec_a_secret_of_at_least_sixteen";

interface Received {
  url: string;
  headers: Record<string, string>;
  body: string;
}

let h: Harness;
let clients: ModelDefinition;
let received: Received[] = [];
let answer: (request: Received) => Response | Promise<Response> = () =>
  new Response('{"received":true}', { status: 200 });
const realFetch = globalThis.fetch;

const admin = () => h.actor(users.admin.id);
const n = (sql: string, ...values: unknown[]) =>
  Number((h.database.prepare(sql).get(...(values as never[])) as { n: number }).n);
const deliveries = (webhookId?: string) =>
  h.crm.webhooks.deliveries(admin(), {
    ...(webhookId ? { webhookId } : {}),
    limit: 200,
    includeBody: true,
  });

beforeAll(async () => {
  h = await createHarness({ integration: { encryptionKey: () => encryptionKey } });
  clients = (await h.crm.models.get("clients")) as ModelDefinition;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request: Received = {
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === "string" ? init.body : "",
    };
    received.push(request);
    return answer(request);
  }) as typeof fetch;
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await h.crm.close();
});

beforeEach(() => {
  received = [];
  answer = () => new Response('{"received":true}', { status: 200 });
});

describe("secrets at rest", () => {
  test("round-trip under the key, unreadable under another, and never stored in the clear", async () => {
    const stored = await encryptSecret(secret, encryptionKey);
    expect(stored).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(stored).not.toContain(secret);
    expect(await decryptSecret(stored, encryptionKey)).toBe(secret);
    await expect(decryptSecret(stored, "another-key-of-32-characters-xxxx")).rejects.toThrow(
      /ENCRYPTION_KEY/,
    );
    await expect(decryptSecret("garbage", encryptionKey)).rejects.toThrow(/format/);
    // Two encryptions of one secret differ: the IV is fresh each time.
    expect(await encryptSecret(secret, encryptionKey)).not.toBe(stored);
  });

  test("without ENCRYPTION_KEY a subscription cannot be made, and the panel is told so", async () => {
    const bare = await createHarness();
    expect(await bare.crm.webhooks.enabled()).toBe(false);
    const response = await bare.call(
      "/api/heyo-crm/webhooks",
      jsonRequest(
        "POST",
        { url: "https://app.example.test/hooks", secret, events: ["client.assigned"] },
        await bare.as(users.admin.id),
      ),
    );
    expect(response.status).toBe(503);
    expect((await body(response)).error).toMatchObject({ code: "encryption_key_missing" });
    const panel = await body<{ webhooks: { enabled: boolean } }>(
      await bare.call("/api/heyo-crm/panel", await bare.as(users.admin.id)),
    );
    expect(panel.webhooks.enabled).toBe(false);
    await bare.crm.close();
  });
});

describe("subscriptions", () => {
  test("are made by an administrator's session with an https URL and known events; the row holds the secret encrypted and the API never returns it", async () => {
    expect(await h.crm.webhooks.enabled()).toBe(true);
    const as = await h.as(users.admin.id);
    const bad: [Record<string, unknown>, number][] = [
      [{ url: "http://evil.example.test/hooks", secret, events: ["client.assigned"] }, 422],
      [{ url: "not a url", secret, events: ["client.assigned"] }, 422],
      [{ url: "https://app.example.test/hooks", secret, events: ["client.deleted"] }, 422],
      [{ url: "https://app.example.test/hooks", secret, events: [] }, 422],
      [
        { url: "https://app.example.test/hooks", secret: "short", events: ["client.assigned"] },
        422,
      ],
      [{ url: "https://user:pw@app.example.test/hooks", secret, events: ["client.assigned"] }, 422],
    ];
    for (const [input, status] of bad) {
      expect((await h.call("/api/heyo-crm/webhooks", jsonRequest("POST", input, as))).status).toBe(
        status,
      );
    }
    expect(
      (
        await h.call(
          "/api/heyo-crm/webhooks",
          jsonRequest(
            "POST",
            { url: "https://app.example.test/hooks", secret, events: ["client.assigned"] },
            await h.as(users.anna.id),
          ),
        )
      ).status,
    ).toBe(403);
    const key = await h.crm.auth.apiKeys.issue({ name: "k", scopes: ["clients:read"] }, admin());
    expect(
      (
        await h.call("/api/heyo-crm/webhooks", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${key.key}` },
          body: JSON.stringify({
            url: "https://app.example.test/hooks",
            secret,
            events: ["client.assigned"],
          }),
        })
      ).status,
    ).toBe(403);

    const created = await h.call(
      "/api/heyo-crm/webhooks",
      jsonRequest(
        "POST",
        {
          url: "https://app.example.test/hooks/crm",
          secret,
          events: [
            "client.assigned",
            "client.reassigned",
            "client.unassigned",
            "client.updated",
            "client.archived",
          ],
        },
        as,
      ),
    );
    expect(created.status).toBe(201);
    const subscription = await body<WebhookSubscription>(created);
    expect(subscription).toMatchObject({
      url: "https://app.example.test/hooks/crm",
      active: true,
      createdBy: users.admin.id,
    });
    expect(JSON.stringify(subscription)).not.toContain(secret);
    const row = h.database
      .prepare("SELECT secret_encrypted FROM webhooks WHERE id = ?")
      .get(subscription.id) as { secret_encrypted: string };
    expect(row.secret_encrypted).toMatch(/^v1\./);
    expect(row.secret_encrypted).not.toContain(secret);
    // A local receiver is allowed by default.
    const local = await h.crm.webhooks.create(admin(), {
      url: "http://127.0.0.1:4010/hooks",
      secret,
      events: ["client.assigned"],
    });
    await h.crm.webhooks.remove(admin(), local.id);
    expect(
      n(
        "SELECT COUNT(*) AS n FROM audit_events WHERE action IN ('webhook.created', 'webhook.removed')",
      ),
    ).toBe(3);
  });

  test("Send test delivers a signed webhook.test at once; the receiver verifies it with the secret and nothing else", async () => {
    const [subscription] = await h.crm.webhooks.list(admin());
    const response = await h.call(
      `/api/heyo-crm/webhooks/${subscription?.id}/test`,
      jsonRequest("POST", {}, await h.as(users.admin.id)),
    );
    expect(response.status).toBe(201);
    const delivery = await body<WebhookDelivery>(response);
    expect(delivery).toMatchObject({
      status: "delivered",
      attempt: 1,
      responseStatus: 200,
      responseBody: '{"received":true}',
      eventType: "webhook.test",
    });

    expect(received).toHaveLength(1);
    const [request] = received;
    expect(request?.url).toBe("https://app.example.test/hooks/crm");
    expect(request?.headers["content-type"]).toBe("application/json");
    expect(request?.headers["x-heyo-event-type"]).toBe("webhook.test");
    expect(request?.headers["x-heyo-delivery-id"]).toBe(delivery.id);
    expect(request?.headers["x-heyo-attempt"]).toBe("1");
    const header = request?.headers["x-heyo-signature"] ?? "";
    expect(header).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(await verifySignature({ body: request?.body ?? "", header, secret })).toBe(true);
    expect(
      await verifySignature({
        body: request?.body ?? "",
        header,
        secret: "whsec_a_different_secret_xxxxxx",
      }),
    ).toBe(false);
    expect(await verifySignature({ body: `${request?.body} `, header, secret })).toBe(false);
    const payload = JSON.parse(request?.body ?? "{}") as WebhookPayload;
    expect(payload).toMatchObject({
      type: "webhook.test",
      client: null,
      owner: null,
      previous_owner: null,
      data: { webhook_id: subscription?.id },
    });
    expect(payload.id).toBe(delivery.eventId);
  });
});

describe("delivery through the outbox", () => {
  let subscription: WebhookSubscription;
  let clientId: string;

  beforeAll(async () => {
    [subscription] = (await h.crm.webhooks.list(admin())) as [WebhookSubscription];
    const made = await h.crm.records.create(
      admin(),
      clients,
      {
        data: { name: "Kasia", email: "kasia@example.test", notes: "never sent" },
        externalId: "saas-kasia",
      },
      { source: "panel", trusted: true },
    );
    clientId = String(made.id);
    // `client.created` is not a subscribable event: drained, nothing sent.
    await h.crm.drainEvents();
  });

  test("an allocation becomes one signed delivery per client with the documented payload — the client, the owner, no notes — and nothing for events nobody subscribed to", async () => {
    expect(received).toHaveLength(0);
    await h.crm.allocations.run(admin(), { kind: "assign", to: users.anna.id, ids: [clientId] });
    expect(await h.crm.drainEvents()).toBe(1);

    expect(received).toHaveLength(1);
    const payload = JSON.parse(received[0]?.body ?? "{}") as WebhookPayload;
    expect(payload).toMatchObject({
      type: "client.assigned",
      client: {
        id: clientId,
        external_id: "saas-kasia",
        email: "kasia@example.test",
        name: "Kasia",
        lifecycle: "lead",
      },
      owner: { id: users.anna.id, name: "Anna", email: "anna@x.pl" },
      previous_owner: null,
    });
    expect((payload.data as { batch_id?: string }).batch_id).toMatch(/^alb_/);
    expect(received[0]?.body).not.toContain("never sent");
    expect(
      await verifySignature({
        body: received[0]?.body ?? "",
        header: received[0]?.headers["x-heyo-signature"] ?? "",
        secret,
      }),
    ).toBe(true);

    const log = await deliveries(subscription.id);
    const delivered = log.find((entry) => entry.eventType === "client.assigned");
    expect(delivered).toMatchObject({
      status: "delivered",
      attempt: 1,
      responseStatus: 200,
      eventId: payload.id,
    });
    expect(delivered?.requestBody).toMatchObject({ client: { id: clientId } });
    // The subject is kept for the purge; the person is not duplicated elsewhere.
    expect(
      h.database
        .prepare("SELECT subject_id FROM webhook_deliveries WHERE id = ?")
        .get(String(delivered?.id)),
    ).toEqual({ subject_id: clientId });
    // Draining again sends nothing twice.
    expect(await h.crm.drainEvents()).toBe(0);
    expect(received).toHaveLength(1);
  });

  test("a reassignment names the previous owner; a receiver that answers 500 twice gets the delivery on the third attempt, with backoff", async () => {
    let calls = 0;
    answer = () => new Response("try later", { status: calls++ < 2 ? 500 : 200 });
    await h.crm.allocations.run(admin(), {
      kind: "reassign",
      from: users.anna.id,
      to: users.bartek.id,
      ids: [clientId],
    });
    expect(await h.crm.drainEvents()).toBe(1);
    expect(received).toHaveLength(1);
    const payload = JSON.parse(received[0]?.body ?? "{}") as WebhookPayload;
    expect(payload).toMatchObject({
      type: "client.reassigned",
      owner: { id: users.bartek.id, name: "Bartek" },
      previous_owner: { id: users.anna.id, name: "Anna" },
    });

    let delivery = (await deliveries(subscription.id)).find(
      (entry) => entry.eventId === payload.id,
    ) as WebhookDelivery;
    expect(delivery).toMatchObject({
      status: "pending",
      attempt: 1,
      responseStatus: 500,
      responseBody: "try later",
      error: "Responded 500.",
    });
    const next = new Date(delivery.nextAttemptAt as string).getTime();
    expect(next - new Date(delivery.createdAt).getTime()).toBeGreaterThanOrEqual(2000);

    // The sweep, before the backoff has passed: nothing is due.
    await h.crm.jobs.run({ only: ["webhook-retry"], now: new Date(next - 1000) });
    expect(received).toHaveLength(1);
    // After it: the second attempt, which fails too and backs off longer.
    await h.crm.jobs.run({ only: ["webhook-retry"], now: new Date(next + 1) });
    expect(received).toHaveLength(2);
    delivery = (await deliveries(subscription.id)).find(
      (entry) => entry.eventId === payload.id,
    ) as WebhookDelivery;
    expect(delivery).toMatchObject({ status: "pending", attempt: 2 });
    expect(received[1]?.headers["x-heyo-attempt"]).toBe("2");
    expect(received[1]?.headers["x-heyo-event-id"]).toBe(payload.id);

    await h.crm.jobs.run({
      only: ["webhook-retry"],
      now: new Date(new Date(delivery.nextAttemptAt as string).getTime() + 1),
    });
    expect(received).toHaveLength(3);
    delivery = (await deliveries(subscription.id)).find(
      (entry) => entry.eventId === payload.id,
    ) as WebhookDelivery;
    expect(delivery).toMatchObject({ status: "delivered", attempt: 3, responseStatus: 200 });
  });

  test("a receiver that never answers exhausts the five attempts into `failed`; Replay is a new delivery of the same event and succeeds once the receiver is back", async () => {
    answer = () => {
      throw new Error("connection refused");
    };
    await h.crm.allocations.run(admin(), {
      kind: "release",
      from: users.bartek.id,
      ids: [clientId],
    });
    await h.crm.drainEvents();
    let delivery = (await deliveries(subscription.id)).find(
      (entry) => entry.eventType === "client.unassigned",
    ) as WebhookDelivery;
    expect(delivery).toMatchObject({
      status: "pending",
      attempt: 1,
      responseStatus: null,
      error: "connection refused",
    });
    let at = new Date(delivery.nextAttemptAt as string).getTime() + 1;
    for (let attempt = 2; attempt <= 5; attempt += 1) {
      await h.crm.jobs.run({ only: ["webhook-retry"], now: new Date(at) });
      delivery = (await deliveries(subscription.id)).find(
        (entry) => entry.id === delivery.id,
      ) as WebhookDelivery;
      expect(delivery.attempt).toBe(attempt);
      if (delivery.nextAttemptAt) at = new Date(delivery.nextAttemptAt).getTime() + 1;
    }
    expect(delivery).toMatchObject({ status: "failed", attempt: 5, nextAttemptAt: null });
    expect(received).toHaveLength(5);
    // Parked: the sweep leaves it alone.
    await h.crm.jobs.run({ only: ["webhook-retry"], now: new Date(at + 3_600_000) });
    expect(received).toHaveLength(5);

    answer = () => new Response("ok", { status: 200 });
    const replayed = await body<WebhookDelivery>(
      await h.call(
        `/api/heyo-crm/webhooks/deliveries/${delivery.id}/retry`,
        jsonRequest("POST", {}, await h.as(users.admin.id)),
      ),
    );
    expect(replayed.id).not.toBe(delivery.id);
    expect(replayed).toMatchObject({
      status: "delivered",
      attempt: 1,
      eventId: delivery.eventId,
      responseBody: "ok",
    });
    expect(received).toHaveLength(6);
    expect(received[5]?.headers["x-heyo-event-id"]).toBe(delivery.eventId);
    // The original stays in the log as it was.
    expect(
      (await deliveries(subscription.id)).find((entry) => entry.id === delivery.id),
    ).toMatchObject({ status: "failed", attempt: 5 });
  });

  test("the SaaS's `registered` event comes back as client.updated with the owner — the main flow's last step", async () => {
    await h.crm.allocations.run(admin(), { kind: "assign", to: users.anna.id, ids: [clientId] });
    const key = await h.crm.auth.apiKeys.issue({ name: "saas", scopes: ["events:write"] }, admin());
    await h.crm.drainEvents();
    received = [];
    await h.crm.events.ingest(
      { id: key.id, source: "api-key", role: null, permissions: ["events:write"] },
      {
        id: "signup:kasia",
        type: "registered",
        occurred_at: "2026-03-01T10:00:00Z",
        client: { external_id: "saas-kasia" },
      },
    );
    expect(await h.crm.drainEvents()).toBe(1);
    const payload = JSON.parse(received[0]?.body ?? "{}") as WebhookPayload;
    expect(payload).toMatchObject({
      type: "client.updated",
      client: { id: clientId, lifecycle: "registered" },
      owner: { id: users.anna.id, name: "Anna" },
      data: { changed: ["lifecycle"] },
    });
  });

  test("pausing stops new deliveries and keeps the log; a second receiver gets its own copy with the same event id; deleting takes the log with it", async () => {
    const second = await h.crm.webhooks.create(admin(), {
      url: "https://other.example.test/hooks",
      secret,
      events: ["client.archived"],
    });
    await h.crm.webhooks.update(admin(), subscription.id, { active: false });
    received = [];
    await h.crm.records.archive(admin(), clients, clientId, { source: "panel" });
    await h.crm.drainEvents();
    expect(received).toHaveLength(1);
    expect(received[0]?.url).toBe("https://other.example.test/hooks");
    expect(JSON.parse(received[0]?.body ?? "{}")).toMatchObject({
      type: "client.archived",
      client: { id: clientId },
    });
    const before = (await deliveries(subscription.id)).length;
    expect(before).toBeGreaterThan(0);

    await h.crm.webhooks.update(admin(), subscription.id, { active: true });
    await h.crm.records.restore(admin(), clients, clientId, { source: "panel" });
    await h.crm.records.archive(admin(), clients, clientId, { source: "panel" });
    received = [];
    await h.crm.drainEvents();
    // One event, two receivers, two deliveries, one id.
    expect(received).toHaveLength(2);
    const ids = new Set(received.map((request) => request.headers["x-heyo-event-id"]));
    expect(ids.size).toBe(1);

    expect(
      (
        await h.call(`/api/heyo-crm/webhooks/${second.id}`, {
          method: "DELETE",
          ...(await h.as(users.admin.id)),
        })
      ).status,
    ).toBe(204);
    expect(n("SELECT COUNT(*) AS n FROM webhook_deliveries WHERE webhook_id = ?", second.id)).toBe(
      0,
    );
    expect(
      (await h.call(`/api/heyo-crm/webhooks/${second.id}/deliveries`, await h.as(users.admin.id)))
        .status,
    ).toBe(404);
  });

  test("deleting the client for good leaves the log without the person, and a replay of it is refused", async () => {
    await h.crm.records.remove(admin(), clients, clientId, { source: "panel" });
    const log = await deliveries(subscription.id);
    const about = log.filter((entry) => entry.eventType.startsWith("client."));
    expect(about.length).toBeGreaterThan(3);
    for (const entry of about) expect(entry.requestBody).toBeNull();
    // The test delivery was about nobody and keeps its body.
    expect(log.find((entry) => entry.eventType === "webhook.test")?.requestBody).not.toBeNull();
    expect(
      JSON.stringify(h.database.prepare("SELECT * FROM webhook_deliveries").all()),
    ).not.toContain("kasia@example.test");
    const response = await h.call(
      `/api/heyo-crm/webhooks/deliveries/${about[0]?.id}/retry`,
      jsonRequest("POST", {}, await h.as(users.admin.id)),
    );
    expect(response.status).toBe(409);
  });
});
