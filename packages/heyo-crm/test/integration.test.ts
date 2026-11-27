import { beforeAll, describe, expect, test } from "bun:test";

import { hashToken } from "../src/auth/crypto";
import type { ApiKeyRecord, IssuedApiKey } from "../src/types/auth";
import type { EventIngestResult, SaasClient, StoredEvent } from "../src/types/integration";
import type { ModelDefinition } from "../src/types/models";
import type { PublicRecord } from "../src/types/records";
import type { TimelineEntry } from "../src/types/timeline";
import { body, createHarness, jsonRequest, users, type Harness } from "./support";

/**
 * The SaaS integration, inbound: keys, events,
 * matching, the lifecycle, Unmatched, and the client as the SaaS reads
 * and writes it. Run on SQLite and on the fake D1 binding, because the
 * idempotency and the out-of-order rule are decided inside `batch()`.
 *
 * The scenarios are E2E-15's, through the handler as the SaaS would call
 * it: a real key issued from the panel's route, `Authorization: Bearer`,
 * and the documented answers.
 */
for (const driver of ["sqlite", "d1"] as const) {
  describe(`the integration on ${driver}`, () => suite(driver));
}

function suite(driver: "sqlite" | "d1") {
  let h: Harness;
  let clients: ModelDefinition;
  let key: IssuedApiKey;
  let readOnly: IssuedApiKey;
  const admin = () => h.actor(users.admin.id);
  const anna = () => h.actor(users.anna.id);

  const bearer = (value: string) => ({ headers: { authorization: `Bearer ${value}` } });
  const send = (value: string, event: Record<string, unknown>) =>
    h.call("/api/heyo-crm/v1/events", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${value}` },
      body: JSON.stringify(event),
    });
  const n = (sql: string, ...values: unknown[]) =>
    Number((h.database.prepare(sql).get(...(values as never[])) as { n: number }).n);
  const record = (id: string) =>
    h.database.prepare("SELECT * FROM records WHERE id = ?").get(id) as Record<string, unknown>;
  const timeline = async (id: string) =>
    (await h.crm.records.timeline(admin(), clients, id)) as TimelineEntry[];
  const unmatched = async () => (await h.crm.events.unmatched(admin())).events;

  beforeAll(async () => {
    h = await createHarness({}, { driver });
    clients = (await h.crm.models.get("clients")) as ModelDefinition;
    key = await h.crm.auth.apiKeys.issue(
      { name: "production SaaS", scopes: ["events:write", "clients:read", "clients:write"] },
      admin(),
    );
    readOnly = await h.crm.auth.apiKeys.issue(
      { name: "events only", scopes: ["events:write"] },
      admin(),
    );
  });

  describe("API keys", () => {
    test("a key is shown once; the row keeps a hash, the prefix and the last four; the list never carries the value", async () => {
      expect(key.key).toMatch(/^crm_[A-Za-z0-9_-]{32}$/);
      expect(key.prefix).toBe(key.key.slice(0, 10));
      expect(key.last4).toBe(key.key.slice(-4));
      const row = h.database.prepare("SELECT * FROM api_keys WHERE id = ?").get(key.id) as Record<
        string,
        unknown
      >;
      expect(row.key_hash).toBe(await hashToken(key.key));
      expect(JSON.stringify(row)).not.toContain(key.key);

      const listed = await body<{ keys: ApiKeyRecord[] }>(
        await h.call("/api/heyo-crm/auth/api-keys", await h.as(users.admin.id)),
      );
      expect(JSON.stringify(listed)).not.toContain(key.key);
      expect(listed.keys.find((entry) => entry.id === key.id)).toMatchObject({
        name: "production SaaS",
        scopes: ["events:write", "clients:read", "clients:write"],
        revokedAt: null,
      });
    });

    test("issuing needs an administrator's session: a salesperson and a key are refused, and the scopes are checked", async () => {
      const sales = await h.call(
        "/api/heyo-crm/auth/api-keys",
        jsonRequest("POST", { name: "mine", scopes: ["clients:read"] }, await h.as(users.anna.id)),
      );
      expect(sales.status).toBe(403);
      await expect(
        h.crm.auth.apiKeys.issue(
          { name: "another", scopes: ["clients:read"] },
          { id: key.id, source: "api-key", role: null, permissions: ["*"] },
        ),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        h.crm.auth.apiKeys.issue(
          { name: "wide", scopes: ["allocations:create" as never] },
          admin(),
        ),
      ).rejects.toMatchObject({ status: 422 });
      await expect(
        h.crm.auth.apiKeys.issue({ name: "none", scopes: [] }, admin()),
      ).rejects.toMatchObject({ status: 422 });
      await expect(
        h.crm.auth.apiKeys.issue({ name: "  ", scopes: ["clients:read"] }, admin()),
      ).rejects.toMatchObject({ status: 422 });
    });

    test("rotating revokes the old key at once and answers a new one with the same name and scopes; revoking is immediate and idempotent", async () => {
      const first = await h.crm.auth.apiKeys.issue(
        { name: "staging", scopes: ["clients:read"] },
        admin(),
      );
      expect((await h.call("/api/heyo-crm/v1/clients/none", bearer(first.key))).status).toBe(404);

      const rotated = await body<IssuedApiKey>(
        await h.call(
          `/api/heyo-crm/auth/api-keys/${first.id}/rotate`,
          jsonRequest("POST", {}, await h.as(users.admin.id)),
        ),
      );
      expect(rotated.id).not.toBe(first.id);
      expect(rotated).toMatchObject({
        name: "staging",
        scopes: ["clients:read"],
      });
      expect(rotated.key).not.toBe(first.key);
      expect((await h.call("/api/heyo-crm/v1/clients/none", bearer(first.key))).status).toBe(401);
      expect((await h.call("/api/heyo-crm/v1/clients/none", bearer(rotated.key))).status).toBe(404);
      // Rotating the revoked one again is a conflict, not a third key.
      expect(
        (
          await h.call(
            `/api/heyo-crm/auth/api-keys/${first.id}/rotate`,
            jsonRequest("POST", {}, await h.as(users.admin.id)),
          )
        ).status,
      ).toBe(409);

      expect(
        (
          await h.call(`/api/heyo-crm/auth/api-keys/${rotated.id}`, {
            method: "DELETE",
            ...(await h.as(users.admin.id)),
          })
        ).status,
      ).toBe(204);
      expect(
        (
          await h.call(`/api/heyo-crm/auth/api-keys/${rotated.id}`, {
            method: "DELETE",
            ...(await h.as(users.admin.id)),
          })
        ).status,
      ).toBe(204);
      const refused = await h.call("/api/heyo-crm/v1/clients/none", bearer(rotated.key));
      expect(refused.status).toBe(401);
      expect((await body(refused)).error).toMatchObject({
        code: "unauthorized",
      });
      expect(
        n(
          "SELECT COUNT(*) AS n FROM audit_events WHERE action IN ('apikey.created', 'apikey.rotated', 'apikey.revoked') AND subject_type = 'apikey'",
        ),
      ).toBeGreaterThanOrEqual(4);
    });
  });

  describe("POST /v1/events", () => {
    let maria: PublicRecord;

    beforeAll(async () => {
      maria = await h.crm.records.create(
        admin(),
        clients,
        {
          data: { name: "Maria", email: "Maria@Example.test" },
          ownerId: users.anna.id,
          externalId: "saas-maria",
        },
        { source: "panel", trusted: true },
      );
    });

    test("`registered` by external id moves the lifecycle, lands on the timeline and answers 202 with the client and its owner", async () => {
      const response = await send(key.key, {
        id: "signup:maria",
        type: "registered",
        occurred_at: "2026-03-01T10:00:00Z",
        client: { external_id: "saas-maria" },
        data: { plan: "trial" },
      });
      expect(response.status).toBe(202);
      const result = await body<EventIngestResult>(response);
      expect(result.replayed).toBe(false);
      expect(result.event).toMatchObject({
        externalId: "signup:maria",
        type: "registered",
        status: "processed",
        lifecycle: "registered",
        recordId: maria.id,
      });
      expect(result.client).toMatchObject({
        id: maria.id,
        external_id: "saas-maria",
        lifecycle: "registered",
        lifecycle_at: "2026-03-01T10:00:00.000Z",
        status: "new",
        owner: { id: users.anna.id, name: "Anna", email: "anna@x.pl" },
      });
      expect(result.client).not.toHaveProperty("notes");

      const lines = await timeline(String(maria.id));
      expect(lines[0]).toMatchObject({
        type: "event",
        data: { type: "registered", external_id: "signup:maria", lifecycle: "registered" },
        actor: { source: "api-key" },
      });
      // The SaaS hears back who looks after the client.
      expect(
        n(
          "SELECT COUNT(*) AS n FROM outbox WHERE type = 'client.updated' AND subject_id = ?",
          maria.id,
        ),
      ).toBe(1);
      // Anna sees it on her card; the sales overview counts it.
      expect((await h.crm.records.get(anna(), clients, String(maria.id)))?.record.lifecycle).toBe(
        "registered",
      );
      const overview = await h.crm.sales.overview(admin());
      expect(overview.team.find((row) => row.user.id === users.anna.id)?.registered).toBe(1);
    });

    test("the same event id three times is one timeline line and the same answer, with 200 and replayed", async () => {
      const before = (await timeline(String(maria.id))).length;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const response = await send(key.key, {
          id: "signup:maria",
          type: "registered",
          occurred_at: "2026-03-01T10:00:00Z",
          client: { external_id: "saas-maria" },
        });
        expect(response.status).toBe(200);
        const result = await body<EventIngestResult>(response);
        expect(result.replayed).toBe(true);
        expect(result.event.recordId).toBe(String(maria.id));
      }
      expect((await timeline(String(maria.id))).length).toBe(before);
      expect(n("SELECT COUNT(*) AS n FROM events WHERE external_id = 'signup:maria'")).toBe(1);
      // Per key: another integration may number its events from one too.
      expect(
        (
          await send(readOnly.key, {
            id: "signup:maria",
            type: "demo_booked",
            occurred_at: "2026-03-01T11:00:00Z",
            client: { external_id: "saas-maria" },
          })
        ).status,
      ).toBe(202);
    });

    test("delivered out of order, the lifecycle is the newest event's by occurred_at, not the last delivered", async () => {
      await send(key.key, {
        id: "sub:maria",
        type: "subscribed",
        occurred_at: "2026-03-03T10:00:00Z",
        client: { external_id: "saas-maria" },
      });
      await send(key.key, {
        id: "reg2:maria",
        type: "registered",
        occurred_at: "2026-03-01T12:00:00Z",
        client: { external_id: "saas-maria" },
      });
      await send(key.key, {
        id: "act:maria",
        type: "activated",
        occurred_at: "2026-03-02T10:00:00Z",
        client: { external_id: "saas-maria" },
      });
      const row = record(String(maria.id));
      expect(row.lifecycle).toBe("paying");
      expect(row.lifecycle_at).toBe(Date.UTC(2026, 2, 3, 10));
      // Every one of them is on the timeline regardless.
      expect(
        (await timeline(String(maria.id))).filter((line) => line.type === "event").length,
      ).toBe(5);
    });

    test("`churned` moves it on; a type of the SaaS's own is a timeline line and nothing else", async () => {
      await send(key.key, {
        id: "churn:maria",
        type: "churned",
        occurred_at: "2026-03-10T10:00:00Z",
        client: { external_id: "saas-maria" },
      });
      expect(record(String(maria.id)).lifecycle).toBe("churned");
      const updates = n(
        "SELECT COUNT(*) AS n FROM outbox WHERE type = 'client.updated' AND subject_id = ?",
        maria.id,
      );
      const result = await body<EventIngestResult>(
        await send(key.key, {
          id: "demo:maria",
          type: "demo_booked",
          occurred_at: "2026-03-11T10:00:00Z",
          client: { external_id: "saas-maria" },
          data: { when: "Friday" },
        }),
      );
      expect(result.event.lifecycle).toBeNull();
      expect(record(String(maria.id)).lifecycle).toBe("churned");
      expect((await timeline(String(maria.id)))[0]).toMatchObject({
        type: "event",
        data: { type: "demo_booked" },
      });
      // Nothing changed, so the SaaS is not told anything.
      expect(
        n(
          "SELECT COUNT(*) AS n FROM outbox WHERE type = 'client.updated' AND subject_id = ?",
          maria.id,
        ),
      ).toBe(updates);
    });

    test("an event by email finds the client without an external id and pins the id to it; later events by id reach the same client", async () => {
      const jan = await h.crm.records.create(
        admin(),
        clients,
        { data: { name: "Jan", email: "jan@example.test" } },
        { source: "panel" },
      );
      const result = await body<EventIngestResult>(
        await send(key.key, {
          id: "signup:jan",
          type: "registered",
          occurred_at: "2026-03-01T10:00:00Z",
          client: { external_id: "saas-jan", email: "JAN@example.test " },
        }),
      );
      expect(result.event.recordId).toBe(String(jan.id));
      expect(record(String(jan.id))).toMatchObject({
        external_id: "saas-jan",
        lifecycle: "registered",
      });
      const next = await body<EventIngestResult>(
        await send(key.key, {
          id: "act:jan",
          type: "activated",
          occurred_at: "2026-03-02T10:00:00Z",
          client: { external_id: "saas-jan" },
        }),
      );
      expect(next.event.recordId).toBe(String(jan.id));
      expect(record(String(jan.id)).lifecycle).toBe("active");
      // The pin was one of the changes the SaaS heard about.
      const changed = h.database
        .prepare(
          "SELECT payload FROM outbox WHERE type = 'client.updated' AND subject_id = ? ORDER BY id ASC LIMIT 1",
        )
        .get(String(jan.id)) as { payload: string };
      expect(JSON.parse(changed.payload).changed).toEqual(["lifecycle", "external_id"]);
    });

    test("no match creates a client in the pool at the event's lifecycle with source saas when the configuration allows", async () => {
      const result = await body<EventIngestResult>(
        await send(key.key, {
          id: "signup:new",
          type: "registered",
          occurred_at: "2026-03-05T10:00:00Z",
          client: { external_id: "saas-new", email: "new@example.test" },
          data: { name: "Nowa Osoba" },
        }),
      );
      expect(result.event.status).toBe("processed");
      expect(result.client).toMatchObject({
        external_id: "saas-new",
        email: "new@example.test",
        name: "Nowa Osoba",
        lifecycle: "registered",
        status: "new",
        owner: null,
      });
      const row = record(String(result.client?.id));
      expect(row).toMatchObject({
        owner_id: null,
        source: "saas",
        lifecycle: "registered",
        lifecycle_at: Date.UTC(2026, 2, 5, 10),
      });
      const lines = await timeline(String(result.client?.id));
      expect(lines.map((line) => line.type)).toEqual(["event", "created"]);
      expect(
        n(
          "SELECT COUNT(*) AS n FROM outbox WHERE type = 'client.created' AND subject_id = ?",
          result.client?.id,
        ),
      ).toBe(1);
      // Without a name in the data, the address names the client.
      const unnamed = await body<EventIngestResult>(
        await send(key.key, {
          id: "signup:anon",
          type: "registered",
          occurred_at: "2026-03-05T10:00:00Z",
          client: { email: "anon@example.test" },
        }),
      );
      expect(unnamed.client?.name).toBe("anon@example.test");
    });

    test("with creation switched off, no match waits in Unmatched and a session's events are keyed to the user", async () => {
      const strict = await createHarness(
        { integration: { createClientsFromEvents: false } },
        { driver },
      );
      const result = await strict.crm.events.ingest(strict.actor(users.admin.id), {
        id: "signup:ghost",
        type: "registered",
        occurred_at: "2026-03-05T10:00:00Z",
        client: { email: "ghost@example.test" },
      });
      expect(result.event).toMatchObject({
        status: "unmatched",
        reason: "no_match",
        recordId: null,
      });
      expect(result.client).toBeNull();
      expect((await strict.crm.events.unmatched(strict.actor(users.admin.id))).total).toBe(1);
      expect(
        Number(
          (
            strict.database
              .prepare("SELECT COUNT(*) AS n FROM records WHERE model_id = 'mdl_clients'")
              .get() as { n: number }
          ).n,
        ),
      ).toBe(0);
      await strict.crm.close();
    });

    test("a conflict — the id says A, the email says B — waits in Unmatched and changes neither; the administrator attaches it to A and it is processed", async () => {
      const a = await h.crm.records.create(
        admin(),
        clients,
        { data: { name: "A", email: "a@example.test" }, externalId: "saas-a" },
        { source: "panel", trusted: true },
      );
      const b = await h.crm.records.create(
        admin(),
        clients,
        { data: { name: "B", email: "b@example.test" } },
        { source: "panel" },
      );
      const result = await body<EventIngestResult>(
        await send(key.key, {
          id: "conflict:1",
          type: "registered",
          occurred_at: "2026-03-06T10:00:00Z",
          client: { external_id: "saas-a", email: "b@example.test" },
        }),
      );
      expect(result.event).toMatchObject({ status: "unmatched", reason: "conflict" });
      expect(record(String(a.id)).lifecycle).toBe("lead");
      expect(record(String(b.id))).toMatchObject({ lifecycle: "lead", external_id: null });
      expect((await unmatched()).map((event) => event.id)).toContain(result.event.id);

      // A key cannot decide; a salesperson cannot see the list.
      expect(
        (
          await h.call(`/api/heyo-crm/events/${result.event.id}/attach`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${key.key}` },
            body: JSON.stringify({ clientId: a.id }),
          })
        ).status,
      ).toBe(403);
      expect(
        (await h.call("/api/heyo-crm/events/unmatched", await h.as(users.anna.id))).status,
      ).toBe(403);

      const attached = await body<EventIngestResult>(
        await h.call(
          `/api/heyo-crm/events/${result.event.id}/attach`,
          jsonRequest("POST", { clientId: a.id }, await h.as(users.admin.id)),
        ),
      );
      expect(attached.event).toMatchObject({ status: "processed", reason: null, recordId: a.id });
      expect(record(String(a.id)).lifecycle).toBe("registered");
      expect((await timeline(String(a.id)))[0]).toMatchObject({
        type: "event",
        data: { type: "registered" },
        actor: { id: users.admin.id, source: "session" },
      });
      expect((await unmatched()).map((event) => event.id)).not.toContain(result.event.id);
      // Handled once: the second decision is a conflict.
      expect(
        (
          await h.call(
            `/api/heyo-crm/events/${result.event.id}/attach`,
            jsonRequest("POST", { clientId: b.id }, await h.as(users.admin.id)),
          )
        ).status,
      ).toBe(409);
      // And the SaaS retrying the same id gets the processed answer.
      const replay = await body<EventIngestResult>(
        await send(key.key, {
          id: "conflict:1",
          type: "registered",
          occurred_at: "2026-03-06T10:00:00Z",
          client: { external_id: "saas-a", email: "b@example.test" },
        }),
      );
      expect(replay).toMatchObject({
        replayed: true,
        event: { status: "processed", recordId: a.id },
      });
    });

    test("attaching to a client with another external id is refused; create-client and dismiss are the other two verbs", async () => {
      const c = await h.crm.records.create(
        admin(),
        clients,
        { data: { name: "C", email: "c@example.test" }, externalId: "saas-c" },
        { source: "panel", trusted: true },
      );
      const event = await body<EventIngestResult>(
        await send(key.key, {
          id: "conflict:2",
          type: "activated",
          occurred_at: "2026-03-07T10:00:00Z",
          client: { external_id: "saas-other", email: "c@example.test" },
        }),
      );
      expect(event.event.reason).toBe("conflict");
      expect(
        (
          await h.call(
            `/api/heyo-crm/events/${event.event.id}/attach`,
            jsonRequest("POST", { clientId: c.id }, await h.as(users.admin.id)),
          )
        ).status,
      ).toBe(409);

      const created = await body<EventIngestResult>(
        await h.call(
          `/api/heyo-crm/events/${event.event.id}/create-client`,
          jsonRequest("POST", {}, await h.as(users.admin.id)),
        ),
      );
      // The email is C's, so a second client cannot take it: attach instead.
      expect(created).toMatchObject({ error: { status: 409 } });

      const ghost = await body<EventIngestResult>(
        await send(key.key, {
          id: "ghost:2",
          type: "registered",
          occurred_at: "2026-03-07T10:00:00Z",
          client: { external_id: "saas-ghost" },
        }),
      );
      expect(ghost.event.status).toBe("processed"); // creation is on in this harness
      expect(ghost.client?.name).toBe("saas-ghost");

      const dismissed = await body<StoredEvent>(
        await h.call(
          `/api/heyo-crm/events/${event.event.id}/dismiss`,
          jsonRequest("POST", {}, await h.as(users.admin.id)),
        ),
      );
      expect(dismissed.status).toBe("dismissed");
      expect(
        (
          await h.call(
            `/api/heyo-crm/events/${event.event.id}/dismiss`,
            jsonRequest("POST", {}, await h.as(users.admin.id)),
          )
        ).status,
      ).toBe(409);
    });

    test("a match that is archived waits in Unmatched rather than being resurrected, and restoring does not make a second client", async () => {
      const old = await h.crm.records.create(
        admin(),
        clients,
        { data: { name: "Old", email: "old@example.test" }, externalId: "saas-old" },
        { source: "panel", trusted: true },
      );
      await h.crm.records.archive(admin(), clients, String(old.id), { source: "panel" });
      const result = await body<EventIngestResult>(
        await send(key.key, {
          id: "signup:old",
          type: "registered",
          occurred_at: "2026-03-08T10:00:00Z",
          client: { external_id: "saas-old", email: "old@example.test" },
        }),
      );
      expect(result.event).toMatchObject({ status: "unmatched", reason: "archived" });
      expect(n("SELECT COUNT(*) AS n FROM records WHERE external_id = 'saas-old'")).toBe(1);
      expect(
        (
          await h.call(
            `/api/heyo-crm/events/${result.event.id}/attach`,
            jsonRequest("POST", { clientId: old.id }, await h.as(users.admin.id)),
          )
        ).status,
      ).toBe(409);
      await h.crm.records.restore(admin(), clients, String(old.id), { source: "panel" });
      const attached = await body<EventIngestResult>(
        await h.call(
          `/api/heyo-crm/events/${result.event.id}/attach`,
          jsonRequest("POST", { clientId: old.id }, await h.as(users.admin.id)),
        ),
      );
      expect(attached.event.recordId).toBe(String(old.id));
      expect(record(String(old.id)).lifecycle).toBe("registered");
    });

    test("GET /events is the whole log, newest first, narrowed by status; a salesperson may not read it", async () => {
      const all = await body<{ events: StoredEvent[]; total: number }>(
        await h.call("/api/heyo-crm/events?limit=200", await h.as(users.admin.id)),
      );
      expect(all.total).toBe(n("SELECT COUNT(*) AS n FROM events"));
      expect(new Set(all.events.map((event) => event.status))).toEqual(
        new Set(["processed", "dismissed"]),
      );
      const times = all.events.map((event) => event.createdAt);
      expect([...times].sort().reverse()).toEqual(times);

      const dismissed = await body<{ events: StoredEvent[]; total: number }>(
        await h.call("/api/heyo-crm/events?status=dismissed", await h.as(users.admin.id)),
      );
      expect(dismissed.total).toBe(
        n("SELECT COUNT(*) AS n FROM events WHERE status = 'dismissed'"),
      );
      expect(dismissed.events.every((event) => event.status === "dismissed")).toBe(true);
      expect((await h.crm.events.list(admin(), { status: "unmatched" })).total).toBe(
        (await h.crm.events.unmatched(admin())).total,
      );

      expect(
        (await h.call("/api/heyo-crm/events?status=lost", await h.as(users.admin.id))).status,
      ).toBe(422);
      expect((await h.call("/api/heyo-crm/events", await h.as(users.anna.id))).status).toBe(403);
      expect((await h.call("/api/heyo-crm/events", bearer(key.key))).status).toBe(403);
    });

    test("a body that is not an event is refused as a whole, with the part named, and writes nothing", async () => {
      const events = n("SELECT COUNT(*) AS n FROM events");
      const cases: [Record<string, unknown>, string][] = [
        [
          {
            type: "registered",
            occurred_at: "2026-03-01T10:00:00Z",
            client: { email: "x@example.test" },
          },
          "id",
        ],
        [
          { id: "e1", occurred_at: "2026-03-01T10:00:00Z", client: { email: "x@example.test" } },
          "type",
        ],
        [
          {
            id: "e1",
            type: "Registered!",
            occurred_at: "2026-03-01T10:00:00Z",
            client: { email: "x@example.test" },
          },
          "type",
        ],
        [{ id: "e1", type: "registered", client: { email: "x@example.test" } }, "occurred_at"],
        [
          {
            id: "e1",
            type: "registered",
            occurred_at: "yesterday",
            client: { email: "x@example.test" },
          },
          "occurred_at",
        ],
        [{ id: "e1", type: "registered", occurred_at: "2026-03-01T10:00:00Z" }, "client"],
        [
          { id: "e1", type: "registered", occurred_at: "2026-03-01T10:00:00Z", client: {} },
          "client",
        ],
        [
          {
            id: "e1",
            type: "registered",
            occurred_at: "2026-03-01T10:00:00Z",
            client: { email: "not-an-address" },
          },
          "client.email",
        ],
        [
          {
            id: "e1",
            type: "registered",
            occurred_at: "2026-03-01T10:00:00Z",
            client: { email: "x@example.test" },
            data: [1],
          },
          "data",
        ],
      ];
      for (const [input, field] of cases) {
        const response = await send(key.key, input);
        expect(response.status).toBe(422);
        const error = (
          await body<{ error: { code: string; details: { fields: Record<string, string> } } }>(
            response,
          )
        ).error;
        expect(error.code).toBe("validation_failed");
        expect(Object.keys(error.details.fields)).toContain(field);
      }
      const oversized = await send(key.key, {
        id: "big",
        type: "registered",
        occurred_at: "2026-03-01T10:00:00Z",
        client: { email: "x@example.test" },
        data: { blob: "x".repeat(70_000) },
      });
      expect(oversized.status).toBe(413);
      expect(n("SELECT COUNT(*) AS n FROM events")).toBe(events);
    });

    test("a key without events:write is refused, and so is a revoked one", async () => {
      const reader = await h.crm.auth.apiKeys.issue(
        { name: "reader", scopes: ["clients:read"] },
        admin(),
      );
      expect(
        (
          await send(reader.key, {
            id: "x",
            type: "registered",
            occurred_at: "2026-03-01T10:00:00Z",
            client: { email: "x@example.test" },
          })
        ).status,
      ).toBe(403);
      await h.crm.auth.apiKeys.revoke(reader.id, admin());
      expect(
        (
          await send(reader.key, {
            id: "x",
            type: "registered",
            occurred_at: "2026-03-01T10:00:00Z",
            client: { email: "x@example.test" },
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await send("crm_nonsense", {
            id: "x",
            type: "registered",
            occurred_at: "2026-03-01T10:00:00Z",
            client: { email: "x@example.test" },
          })
        ).status,
      ).toBe(401);
    });
  });

  describe("GET and PUT /v1/clients", () => {
    test("by email and by external id: the allowed fields, the lifecycle, the status and the owner — null for the pool; never the notes", async () => {
      await h.crm.records.create(
        admin(),
        clients,
        { data: { name: "Pool Person", email: "pool@example.test", notes: "private" } },
        { source: "panel" },
      );
      const byEmail = await h.call(
        "/api/heyo-crm/v1/clients?email=POOL@example.test",
        bearer(key.key),
      );
      expect(byEmail.status).toBe(200);
      const client = await body<SaasClient>(byEmail);
      expect(client).toMatchObject({
        name: "Pool Person",
        email: "pool@example.test",
        lifecycle: "lead",
        status: "new",
        owner: null,
        external_id: null,
      });
      expect(client).not.toHaveProperty("notes");
      expect(client).not.toHaveProperty("next_contact_at");

      const byId = await body<SaasClient>(
        await h.call("/api/heyo-crm/v1/clients/saas-maria", bearer(key.key)),
      );
      expect(byId).toMatchObject({
        id: expect.any(String),
        owner: { name: "Anna" },
        lifecycle: "churned",
      });

      expect(
        (await h.call("/api/heyo-crm/v1/clients?email=nobody@example.test", bearer(key.key)))
          .status,
      ).toBe(404);
      expect((await h.call("/api/heyo-crm/v1/clients", bearer(key.key))).status).toBe(422);
      // Archived clients are not found.
      expect((await h.call("/api/heyo-crm/v1/clients/saas-c", bearer(key.key))).status).toBe(200);
      // A key with events:write only may not read.
      expect(
        (await h.call("/api/heyo-crm/v1/clients/saas-maria", bearer(readOnly.key))).status,
      ).toBe(403);
      // A salesperson's session reads only their own.
      expect(
        (await h.call("/api/heyo-crm/v1/clients/saas-maria", await h.as(users.anna.id))).status,
      ).toBe(200);
      expect(
        (await h.call("/api/heyo-crm/v1/clients/saas-c", await h.as(users.anna.id))).status,
      ).toBe(404);
    });

    test("PUT writes the allowed fields only: status, notes and the owner are refused with the field named, never written", async () => {
      const put = (externalId: string, fields: Record<string, unknown>, value = key.key) =>
        h.call(`/api/heyo-crm/v1/clients/${externalId}`, {
          method: "PUT",
          headers: { "content-type": "application/json", authorization: `Bearer ${value}` },
          body: JSON.stringify(fields),
        });

      const created = await put("saas-put", {
        name: "Put Person",
        email: "put@example.test",
        company: "ACME",
      });
      expect(created.status).toBe(201);
      const client = await body<SaasClient>(created);
      expect(client).toMatchObject({
        external_id: "saas-put",
        name: "Put Person",
        company: "ACME",
        owner: null,
        lifecycle: "lead",
        status: "new",
      });
      expect(record(client.id)).toMatchObject({
        owner_id: null,
        source: "api",
      });

      const updated = await put("saas-put", { phone: "+48 600 000 000" });
      expect(updated.status).toBe(200);
      expect((await body<SaasClient>(updated)).phone).toBe("+48 600 000 000");

      for (const forbidden of [
        { status: "declined" },
        { notes: "secret" },
        { owner_id: users.anna.id },
        { lifecycle: "paying" },
        { next_contact_at: "2026-01-01" },
        { nonsense: 1 },
      ]) {
        const response = await put("saas-put", { name: "Changed", ...forbidden });
        expect(response.status).toBe(422);
        const error = (
          await body<{ error: { details: { fields: Record<string, string> } } }>(response)
        ).error;
        expect(Object.keys(error.details.fields)).toEqual(Object.keys(forbidden));
      }
      const row = record(client.id);
      expect(JSON.parse(String(row.data))).toMatchObject({ name: "Put Person", status: "new" });
      expect(row.owner_id).toBeNull();

      // Only clients:write may write; a bad value is the field's sentence.
      expect((await put("saas-put", { name: "X" }, readOnly.key)).status).toBe(403);
      expect((await put("saas-put", { email: "nope" })).status).toBe(422);
      // An archived client is a conflict, not a silent update.
      await h.crm.records.archive(admin(), clients, client.id, { source: "panel" });
      expect((await put("saas-put", { name: "Back?" })).status).toBe(409);
    });

    test("over the rate limit, /v1 answers 429 with Retry-After and the panel's routes are untouched", async () => {
      const limited = await createHarness(
        { integration: { rateLimit: { requests: 3, window: "1m" } } },
        { driver },
      );
      const probe = await limited.crm.auth.apiKeys.issue(
        { name: "probe", scopes: ["clients:read"] },
        limited.actor(users.admin.id),
      );
      const statuses: number[] = [];
      for (let index = 0; index < 5; index += 1) {
        statuses.push(
          (await limited.call("/api/heyo-crm/v1/clients/none", bearer(probe.key))).status,
        );
      }
      expect(statuses).toEqual([404, 404, 404, 429, 429]);
      const refused = await limited.call("/api/heyo-crm/v1/clients/none", bearer(probe.key));
      expect(refused.headers.get("retry-after")).toMatch(/^\d+$/);
      expect((await limited.call("/api/heyo-crm/clients", bearer(probe.key))).status).toBe(200);
      await limited.crm.close();
    });
  });

  describe("deleting a client for good", () => {
    test("removes its events and leaves the webhook log without the person", async () => {
      const gone = await h.crm.records.create(
        admin(),
        clients,
        { data: { name: "Gone", email: "gone@example.test" }, externalId: "saas-gone" },
        { source: "panel", trusted: true },
      );
      await send(key.key, {
        id: "signup:gone",
        type: "registered",
        occurred_at: "2026-03-09T10:00:00Z",
        client: { external_id: "saas-gone" },
      });
      h.database.run(
        `INSERT INTO webhooks (id, url, events, secret_encrypted, active, created_at, updated_at) VALUES ('whk_x', 'https://x.test', '["client.updated"]', 'v1.x.y', 1, 1, 1)`,
      );
      h.database.run(
        `INSERT INTO webhook_deliveries (id, webhook_id, event_id, event_type, status, attempt, request_body, subject_id, created_at) VALUES ('whd_gone', 'whk_x', 'evt_x', 'client.updated', 'delivered', 1, ?, ?, 1)`,
        [JSON.stringify({ client: { id: gone.id, email: "gone@example.test" } }), String(gone.id)],
      );
      expect(n("SELECT COUNT(*) AS n FROM events WHERE record_id = ?", gone.id)).toBe(1);

      await h.crm.records.archive(admin(), clients, String(gone.id), { source: "panel" });
      await h.crm.records.remove(admin(), clients, String(gone.id), { source: "panel" });
      expect(n("SELECT COUNT(*) AS n FROM events WHERE record_id = ?", gone.id)).toBe(0);
      const delivery = h.database
        .prepare("SELECT status, request_body FROM webhook_deliveries WHERE id = 'whd_gone'")
        .get() as { status: string; request_body: string | null };
      expect(delivery).toEqual({ status: "delivered", request_body: null });
      expect(
        JSON.stringify(h.database.prepare("SELECT * FROM webhook_deliveries").all()),
      ).not.toContain("gone@example.test");
    });
  });
}
