import { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { hashToken, randomToken } from "../src/auth/crypto";
import { heyoCrm } from "../src/config";
import { sqlite } from "../src/db/sqlite";
import { CrmError } from "../src/errors";
import type { AdminAssets } from "../src/types/panel";
import type { CrmInstance } from "../src/types/instance";

/**
 * The HTTP pipeline, from the outside: base path, origin check, actor
 * resolution, hooks, routing, the error envelope, the panel description and
 * the health check. A request is the only interface the panel and the SaaS
 * have, so this is where the contract is proven.
 */
const assets: AdminAssets = {
  id: "fake-panel@1",
  async asset(path) {
    if (path === "")
      return {
        body: "<!doctype html><title>panel</title>",
        contentType: "text/html; charset=utf-8",
      };
    if (path === "assets/app-0123456789ab.js")
      return { body: "console.log(1)", contentType: "text/javascript", etag: '"js1"' };
    if (path === "assets/main-qmngv8n7.js")
      return { body: "console.log(2)", contentType: "text/javascript" };
    if (path === "assets/logo.svg") return { body: "<svg/>", contentType: "image/svg+xml" };
    return null;
  },
};

let crm: CrmInstance;
let database: Database;

const call = (path: string, init: RequestInit = {}) =>
  crm.handler(new Request(`http://crm.test${path}`, init));

async function migrate(instance: CrmInstance): Promise<void> {
  const adapter = await instance.database();
  const directory = join(import.meta.dirname, "../migrations");
  const files = (await Array.fromAsync(new Bun.Glob("*.sql").scan(directory))).sort();
  for (const file of files) {
    await adapter.applyMigration({
      id: file.replace(/\.sql$/, ""),
      content: await readFile(join(directory, file), "utf8"),
    });
  }
}

beforeAll(async () => {
  database = new Database(":memory:");
  crm = heyoCrm({
    database: sqlite(database),
    admin: { title: "Acme CRM", assets },
    hooks: {
      before: [
        {
          matcher: ({ path }) => path === "/blocked",
          handler: () => new Response("blocked by hook", { status: 429 }),
        },
      ],
      after: [
        {
          matcher: () => true,
          handler: ({ headers }) => {
            headers.set("x-after", "1");
          },
        },
      ],
    },
  });
  await migrate(crm);
});

describe("the handler", () => {
  test("refuses a request outside basePath with a sentence", async () => {
    const response = await call("/api/heyo-crm-staging/health");
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("outside_base_path");
  });

  test("answers 404 and 405 with the error envelope and Allow", async () => {
    const missing = await call("/api/heyo-crm/nope");
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: { code: string } }).error.code).toBe("not_found");

    const wrong = await call("/api/heyo-crm/health", { method: "POST" });
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get("allow")).toBe("GET, OPTIONS");

    const preflight = await call("/api/heyo-crm/whatever", { method: "OPTIONS" });
    expect(preflight.status).toBe(204);
  });

  test("HEAD is answered by GET without a body", async () => {
    const response = await call("/api/heyo-crm/health", { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
  });

  test("health says setup is pending until a user exists", async () => {
    const pending = (await (await call("/api/heyo-crm/health")).json()) as Record<string, string>;
    expect(pending).toEqual({ status: "ok", setup: "pending", database: "ok" });
    expect((await call("/api/heyo-crm/health")).headers.get("cache-control")).toBe("no-store");
  });

  test("health degrades to 503 when the database does not answer", async () => {
    const broken = heyoCrm({
      database: () => {
        throw new Error("binding missing");
      },
    });
    const response = await broken.handler(new Request("http://crm.test/api/heyo-crm/health"));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      status: "degraded",
      setup: "unknown",
      database: "error",
    });
  });

  test("GET /panel describes the installation for an anonymous caller", async () => {
    const panel = (await (await call("/api/heyo-crm/panel")).json()) as Record<string, unknown>;
    expect(panel).toMatchObject({
      title: "Acme CRM",
      basePath: "/api/heyo-crm",
      panelPath: "/api/heyo-crm/admin",
      auth: {
        setupRequired: true,
        apiKeys: true,
        apiKeyScopes: ["clients:read", "clients:write", "events:write"],
      },
      webhooks: {
        events: [
          "client.assigned",
          "client.unassigned",
          "client.reassigned",
          "client.updated",
          "client.archived",
        ],
      },
      navigation: [],
      role: null,
      models: [],
    });
  });

  test("GET /auth/session is { actor: null, user: null } for a stranger", async () => {
    const session = await (await call("/api/heyo-crm/auth/session")).json();
    expect(session).toEqual({ actor: null, user: null });
  });

  test("resolves a session cookie into an actor with the role's permissions", async () => {
    const now = Date.now();
    const token = randomToken();
    database.run(
      `INSERT INTO users (id, email, role, status, created_at, updated_at) VALUES ('usr_anna', 'anna@x.pl', 'sales', 'active', ?, ?)`,
      [now, now],
    );
    database.run(
      `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES ('ses_1', 'usr_anna', ?, ?, ?)`,
      [await hashToken(token), now + 60_000, now],
    );

    const response = await call("/api/heyo-crm/auth/session", {
      headers: { cookie: `heyo_crm_session=${token}` },
    });
    const session = (await response.json()) as {
      actor: { id: string; role: string; permissions: string[] };
      user: { email: string };
    };
    expect(session.actor.id).toBe("usr_anna");
    expect(session.actor.role).toBe("sales");
    expect(session.actor.permissions).toContain("clients:read");
    expect(session.actor.permissions).not.toContain("*");
    expect(session.user.email).toBe("anna@x.pl");

    // The panel's navigation follows the role.
    const panel = (await (
      await call("/api/heyo-crm/panel", { headers: { cookie: `heyo_crm_session=${token}` } })
    ).json()) as {
      role: string;
      navigation: { key: string }[];
      auth: { setupRequired: boolean };
      models: {
        slug: string;
        system: boolean;
        titleField: string;
        fields: { name: string; readOnly: boolean }[];
        can: Record<string, boolean>;
      }[];
    };
    expect(panel.role).toBe("sales");
    expect(panel.navigation.map((item) => item.key)).toEqual([
      "my-clients",
      "to-contact",
      "new-registrations",
    ]);
    expect(panel.auth.setupRequired).toBe(false);

    // The built-in model is read from the rows the migration seeded and
    // described with the caller's own flags: a salesperson edits clients
    // and never archives one.
    const [clients] = panel.models;
    expect(clients?.slug).toBe("clients");
    expect(clients?.system).toBe(true);
    expect(clients?.titleField).toBe("name");
    expect(clients?.fields.map((field) => field.name)).toEqual([
      "name",
      "email",
      "phone",
      "company",
      "status",
      "next_contact_at",
      "notes",
      "owner_id",
      "lifecycle",
      "external_id",
    ]);
    expect(clients?.fields.find((field) => field.name === "lifecycle")?.readOnly).toBe(true);
    // The owner is a field she reads and cannot change.
    expect(clients?.fields.find((field) => field.name === "owner_id")?.readOnly).toBe(true);
    expect(clients?.can).toEqual({ read: true, create: true, update: true, archive: false });

    // Health flips once an account exists.
    const health = (await (await call("/api/heyo-crm/health")).json()) as { setup: string };
    expect(health.setup).toBe("done");
  });

  test("a disabled account is a 403, not an anonymous visit", async () => {
    const token = randomToken();
    const now = Date.now();
    database.run(`UPDATE users SET status = 'disabled' WHERE id = 'usr_anna'`);
    database.run(
      `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES ('ses_2', 'usr_anna', ?, ?, ?)`,
      [await hashToken(token), now + 60_000, now],
    );
    const response = await call("/api/heyo-crm/auth/session", {
      headers: { cookie: `heyo_crm_session=${token}` },
    });
    expect(response.status).toBe(403);
    database.run(`UPDATE users SET status = 'active' WHERE id = 'usr_anna'`);
  });

  test("an unknown or expired credential is anonymous", async () => {
    const response = await call("/api/heyo-crm/auth/session", {
      headers: { authorization: "Bearer nope" },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ actor: null, user: null });
  });

  test("resolves an API key into an actor limited to its scopes", async () => {
    const key = `crm_${randomToken()}`;
    const now = Date.now();
    database.run(
      `INSERT INTO api_keys (id, name, prefix, last4, key_hash, scopes, created_at) VALUES ('key_1', 'saas', 'crm_', ?, ?, ?, ?)`,
      [key.slice(-4), await hashToken(key), JSON.stringify(["events:write", "clients:read"]), now],
    );
    const response = await call("/api/heyo-crm/auth/session", {
      headers: { authorization: `Bearer ${key}` },
    });
    const session = (await response.json()) as {
      actor: { source: string; role: null; permissions: string[] };
      user: null;
    };
    expect(session.actor.source).toBe("api-key");
    expect(session.actor.role).toBeNull();
    expect(session.actor.permissions).toEqual(["clients:read", "events:write"]);
    expect(session.user).toBeNull();

    database.run(`UPDATE api_keys SET revoked_at = ? WHERE id = 'key_1'`, [now]);
    const revoked = await call("/api/heyo-crm/auth/session", {
      headers: { authorization: `Bearer ${key}` },
    });
    // Revoked degrades to anonymous (401 inside → null), as a stale cookie does.
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toEqual({ actor: null, user: null });
  });

  test("blocks cross-origin browser writes, allows bearer clients", async () => {
    const blocked = await call("/api/heyo-crm/jobs/run", {
      method: "POST",
      headers: { origin: "https://evil.example" },
    });
    expect(blocked.status).toBe(403);
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe("forbidden");

    const bearer = await call("/api/heyo-crm/jobs/run", {
      method: "POST",
      headers: { origin: "https://evil.example", authorization: "Bearer crm_unknown" },
    });
    // Past the origin check; refused by the guard instead.
    expect(bearer.status).toBe(401);
  });

  test("administrative routes need the permission", async () => {
    const anonymous = await call("/api/heyo-crm/jobs/failures");
    expect(anonymous.status).toBe(401);
  });

  test("the team, the keys and the webhooks are listed for an administrator and refused to a salesperson", async () => {
    const now = Date.now();
    const admin = randomToken();
    const sales = randomToken();
    database.run(
      `INSERT INTO users (id, email, name, role, status, created_at, updated_at) VALUES ('usr_owner', 'owner@x.pl', 'Owner', 'admin', 'active', ?, ?)`,
      [now, now],
    );
    database.run(
      `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES ('ses_owner', 'usr_owner', ?, ?, ?)`,
      [await hashToken(admin), now + 60_000, now],
    );
    database.run(
      `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES ('ses_sales', 'usr_anna', ?, ?, ?)`,
      [await hashToken(sales), now + 60_000, now],
    );
    database.run(
      `INSERT INTO webhooks (id, url, events, secret_encrypted, active, created_at, updated_at) VALUES ('whk_1', 'https://saas.example/hooks/crm', ?, 'enc', 1, ?, ?)`,
      [JSON.stringify(["client.assigned"]), now, now],
    );
    database.run(
      `INSERT INTO webhook_deliveries (id, webhook_id, event_id, event_type, status, attempt, response_status, response_body, created_at) VALUES ('dlv_1', 'whk_1', 'evt_1', 'client.assigned', 'delivered', 1, 200, 'ok', ?)`,
      [now],
    );
    database.run(
      `INSERT INTO webhook_deliveries (id, webhook_id, event_id, event_type, status, attempt, error, created_at) VALUES ('dlv_2', 'whk_1', 'evt_2', 'client.assigned', 'failed', 5, 'connection refused', ?)`,
      [now + 1],
    );

    const as = (token: string) => ({ headers: { cookie: `heyo_crm_session=${token}` } });

    const users = (await (await call("/api/heyo-crm/users", as(admin))).json()) as {
      users: { id: string; role: string }[];
      total: number;
    };
    expect(users.total).toBe(2);
    expect(users.users.map((user) => user.id).sort()).toEqual(["usr_anna", "usr_owner"]);

    // The key inserted by the earlier test, revoked and all; never the hash.
    const keys = (await (await call("/api/heyo-crm/auth/api-keys", as(admin))).json()) as {
      keys: Record<string, unknown>[];
    };
    expect(keys.keys).toHaveLength(1);
    expect(keys.keys[0]).toMatchObject({
      id: "key_1",
      name: "saas",
      prefix: "crm_",
      scopes: ["events:write", "clients:read"],
    });
    expect(typeof keys.keys[0]?.revokedAt).toBe("string");
    expect(JSON.stringify(keys.keys[0])).not.toContain("hash");

    const webhooks = (await (await call("/api/heyo-crm/webhooks", as(admin))).json()) as {
      webhooks: Record<string, unknown>[];
    };
    expect(webhooks.webhooks).toEqual([
      expect.objectContaining({
        id: "whk_1",
        url: "https://saas.example/hooks/crm",
        events: ["client.assigned"],
        active: true,
      }),
    ]);
    expect(JSON.stringify(webhooks.webhooks)).not.toContain("secret");

    // Newest first, with the receiver's answer: what the log screen shows.
    const log = (await (await call("/api/heyo-crm/webhooks/deliveries", as(admin))).json()) as {
      entries: {
        id: string;
        status: string;
        responseStatus: number | null;
        responseBody: string | null;
        error: string | null;
      }[];
    };
    expect(log.entries.map((entry) => entry.id)).toEqual(["dlv_2", "dlv_1"]);
    expect(log.entries[1]).toMatchObject({
      status: "delivered",
      responseStatus: 200,
      responseBody: "ok",
    });
    expect(log.entries[0]).toMatchObject({ status: "failed", error: "connection refused" });

    const one = (await (
      await call("/api/heyo-crm/webhooks/whk_1/deliveries", as(admin))
    ).json()) as { entries: unknown[] };
    expect(one.entries).toHaveLength(2);
    expect((await call("/api/heyo-crm/webhooks/whk_nope/deliveries", as(admin))).status).toBe(404);

    // A salesperson holds none of these permissions: 403, not an empty list.
    for (const path of ["/users", "/auth/api-keys", "/webhooks", "/webhooks/deliveries"]) {
      expect((await call(`/api/heyo-crm${path}`, as(sales))).status).toBe(403);
    }
  });

  test("before hooks may answer; after hooks may add headers", async () => {
    const blocked = await call("/api/heyo-crm/blocked");
    expect(blocked.status).toBe(429);
    expect(await blocked.text()).toBe("blocked by hook");

    const health = await call("/api/heyo-crm/health");
    expect(health.headers.get("x-after")).toBe("1");
  });

  test("serves the panel shell, its hashed assets and the SPA fallback", async () => {
    const shell = await call("/api/heyo-crm/admin");
    expect(shell.status).toBe(200);
    expect(shell.headers.get("content-type")).toContain("text/html");

    const deep = await call("/api/heyo-crm/admin/clients/rec_1");
    expect(deep.status).toBe(200);
    expect(await deep.text()).toContain("<title>panel</title>");

    const asset = await call("/api/heyo-crm/admin/assets/app-0123456789ab.js");
    expect(asset.status).toBe(200);
    expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    const cached = await call("/api/heyo-crm/admin/assets/app-0123456789ab.js", {
      headers: { "if-none-match": '"js1"' },
    });
    expect(cached.status).toBe(304);

    // Bun's base-36 hash counts as a hash; a plain name does not.
    expect(
      (await call("/api/heyo-crm/admin/assets/main-qmngv8n7.js")).headers.get("cache-control"),
    ).toBe("public, max-age=31536000, immutable");
    expect((await call("/api/heyo-crm/admin/assets/logo.svg")).headers.get("cache-control")).toBe(
      "no-cache",
    );

    const missing = await call("/api/heyo-crm/admin/assets/missing.js");
    expect(missing.status).toBe(404);
  });

  test("the OpenAPI document lists every route including itself", async () => {
    const document = (await (await call("/api/heyo-crm/openapi.json")).json()) as {
      openapi: string;
      paths: Record<string, unknown>;
      servers: { url: string }[];
    };
    expect(document.openapi).toBe("3.1.0");
    expect(document.servers).toEqual([{ url: "/api/heyo-crm" }]);
    expect(Object.keys(document.paths).sort()).toEqual([
      "/activity",
      "/admin",
      "/admin/{path}",
      "/allocations",
      "/allocations/preview",
      "/allocations/{id}",
      "/auth/api-keys",
      "/auth/api-keys/{id}",
      "/auth/api-keys/{id}/rotate",
      "/auth/invite/accept",
      "/auth/password/change",
      "/auth/password/reset",
      "/auth/session",
      "/auth/setup",
      "/auth/sign-in",
      "/auth/sign-out",
      "/auth/tokens/inspect",
      "/clients",
      "/clients/bulk",
      "/clients/{id}",
      "/clients/{id}/archive",
      "/clients/{id}/restore",
      "/clients/{id}/timeline",
      "/events",
      "/events/unmatched",
      "/events/{id}",
      "/events/{id}/attach",
      "/events/{id}/create-client",
      "/events/{id}/dismiss",
      "/health",
      "/imports",
      "/imports/{id}",
      "/imports/{id}/preview",
      "/imports/{id}/report",
      "/imports/{id}/resume",
      "/imports/{id}/rows",
      "/imports/{id}/run",
      "/jobs/failures",
      "/jobs/run",
      "/members",
      "/models",
      "/models/{id}",
      "/models/{id}/archive",
      "/models/{id}/fields",
      "/models/{id}/fields/reorder",
      "/models/{id}/fields/{field}",
      "/models/{id}/fields/{field}/archive",
      "/models/{id}/fields/{field}/restore",
      "/models/{id}/restore",
      "/openapi.json",
      "/panel",
      "/records/{slug}",
      "/records/{slug}/bulk",
      "/records/{slug}/{id}",
      "/records/{slug}/{id}/archive",
      "/records/{slug}/{id}/restore",
      "/records/{slug}/{id}/timeline",
      "/sales",
      "/users",
      "/users/invite",
      "/users/{id}",
      "/users/{id}/reset-password",
      "/v1/clients",
      "/v1/clients/{external_id}",
      "/v1/events",
      "/webhooks",
      "/webhooks/deliveries",
      "/webhooks/deliveries/{id}/retry",
      "/webhooks/{id}",
      "/webhooks/{id}/deliveries",
      "/webhooks/{id}/test",
    ]);
    // The doors a stranger may use are marked as such; the rest default to
    // the document's security.
    const open = Object.entries(document.paths)
      .flatMap(([path, methods]) =>
        Object.entries(methods as Record<string, { security?: unknown[] }>).map(
          ([method, operation]) => [`${method.toUpperCase()} ${path}`, operation.security] as const,
        ),
      )
      .filter(([, security]) => Array.isArray(security) && security.length === 0)
      .map(([route]) => route)
      .sort();
    expect(open).toEqual([
      "GET /admin",
      "GET /admin/{path}",
      "GET /auth/session",
      "GET /health",
      "GET /openapi.json",
      "GET /panel",
      "POST /auth/invite/accept",
      "POST /auth/password/reset",
      "POST /auth/setup",
      "POST /auth/sign-in",
      "POST /auth/sign-out",
      "POST /auth/tokens/inspect",
    ]);
  });

  test("without a panel bundle the mount explains what is missing", async () => {
    const bare = heyoCrm({ database: sqlite(new Database(":memory:")) });
    const response = await bare.handler(new Request("http://crm.test/api/heyo-crm/admin"));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("adminAssets()");
  });

  test("an unexpected error is a 500 whose message is not forwarded", async () => {
    const failing = heyoCrm({
      database: sqlite(new Database(":memory:")),
      hooks: {
        before: [
          {
            matcher: ({ path }) => path === "/boom",
            handler: () => {
              throw new Error("postgres://secret@host");
            },
          },
          {
            matcher: ({ path }) => path === "/known",
            handler: () => {
              throw CrmError.conflict("The pool changed.", { available: 80 });
            },
          },
        ],
      },
    });
    const original = console.error;
    console.error = () => undefined;
    try {
      const boom = await failing.handler(new Request("http://crm.test/api/heyo-crm/boom"));
      expect(boom.status).toBe(500);
      expect(await boom.text()).not.toContain("secret");

      const known = await failing.handler(new Request("http://crm.test/api/heyo-crm/known"));
      expect(known.status).toBe(409);
      expect(await known.json()).toEqual({
        error: {
          message: "The pool changed.",
          code: "conflict",
          status: 409,
          details: { available: 80 },
        },
      });
    } finally {
      console.error = original;
    }
  });
});
