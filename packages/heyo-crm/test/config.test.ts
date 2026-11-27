import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { crmUsers } from "../src/auth/config";
import { heyoCrm } from "../src/config";
import { sqlite } from "../src/db/sqlite";
import { CrmConfigError } from "../src/errors";
import type { HeyoCrmConfig } from "../src/types/config";

/**
 * `heyoCrm()` fails while the module loads, with the path to the key.
 *
 * Every case here is a mistake that would otherwise surface on somebody's
 * first request. The message is asserted because the message *is* the
 * feature: a `CrmConfigError` that does not say what to write instead is a
 * stack trace with a nicer name.
 */
const database = () => sqlite(new Database(":memory:"));

const build = (config: Partial<HeyoCrmConfig>) => heyoCrm({ database, ...config } as HeyoCrmConfig);

describe("heyoCrm() configuration", () => {
  test("applies the documented defaults", () => {
    const crm = build({});
    expect(crm._config.basePath).toBe("/api/heyo-crm");
    expect(crm._config.admin.path).toBe("/admin");
    expect(crm._config.admin.title).toBe("Heyo CRM");
    expect(crm._config.admin.auth.session.expiresIn).toBe("7d");
    expect(crm._config.admin.auth.apiKeys).toEqual({
      enabled: true,
      scopes: ["clients:read", "clients:write", "events:write"],
    });
    expect(crm._config.imports).toMatchObject({
      maxFileSize: "10mb",
      maxRows: 10_000,
      retention: "7d",
      enabled: false,
    });
    expect(crm._config.integration.createClientsFromEvents).toBe(true);
    expect(crm._config.migrationsDirectory).toBe("./migrations");
    expect(Object.isFrozen(crm._config)).toBe(true);
  });

  test("requires a database", () => {
    expect(() => heyoCrm({} as HeyoCrmConfig)).toThrow(
      new CrmConfigError(
        "database",
        "is required; pass d1(binding) or a factory that returns an adapter",
      ),
    );
  });

  test("normalises and validates basePath", () => {
    expect(build({ basePath: "/crm/" })._config.basePath).toBe("/crm");
    expect(() => build({ basePath: "crm" })).toThrow('basePath: must start with "/"');
    expect(() => build({ basePath: "/" })).toThrow('basePath: cannot be "/"');
    expect(() => build({ basePath: "/a//b" })).toThrow("basePath: cannot contain empty segments");
    expect(() => build({ basePath: "/a?x" })).toThrow(
      "basePath: cannot contain a query or fragment",
    );
  });

  test("normalises and validates admin.path, allowing the mount root", () => {
    expect(build({ admin: { path: "/panel/" } })._config.admin.path).toBe("/panel");
    expect(build({ admin: { path: "/" } })._config.admin.path).toBe("");
    expect(() => build({ admin: { path: "panel" } })).toThrow('admin.path: must start with "/"');
    expect(() => build({ admin: { title: "  " } })).toThrow("admin.title: cannot be empty");
  });

  test("validates import limits", () => {
    expect(() => build({ imports: { maxFileSize: "ten" } })).toThrow(
      'imports.maxFileSize: "ten" is not a size',
    );
    expect(() => build({ imports: { maxRows: 0 } })).toThrow(
      "imports.maxRows: must be a positive integer",
    );
    expect(() => build({ imports: { retention: "soon" } })).toThrow(
      'imports.retention: "soon" is not a duration',
    );
    expect(() => build({ imports: { files: () => undefined } })).toThrow(
      "imports.queue: a file store without a queue",
    );
    expect(() => build({ imports: { queue: () => undefined } })).toThrow(
      "imports.files: a queue without a file store",
    );
    const enabled = build({ imports: { files: () => undefined, queue: () => undefined } });
    expect(enabled._config.imports.enabled).toBe(true);
  });

  test("validates the integration section", () => {
    expect(() => build({ integration: { encryptionKey: "short" } })).toThrow(
      "integration.encryptionKey: must be at least 16 characters",
    );
    expect(() => build({ integration: { allowedWebhookOrigins: ["nope"] } })).toThrow(
      '"nope" is not a URL origin',
    );
    expect(() => build({ integration: { allowedWebhookOrigins: ["http://127.0.0.1/"] } })).toThrow(
      "must be an origin only",
    );
    // A function is accepted unread: the key lives in the Worker's env.
    expect(
      build({ integration: { encryptionKey: () => undefined } }).inspect().integration
        .encryptionKey,
    ).toBe(true);
  });

  test("crmUsers() validates sessions and scopes", () => {
    expect(() => crmUsers({ session: { expiresIn: "forever" } })).toThrow(
      'admin.auth.session.expiresIn: "forever" is not a duration',
    );
    expect(() => crmUsers({ apiKeys: { scopes: ["admin:*" as never] } })).toThrow(
      '"admin:*" is not a scope',
    );
    expect(() => crmUsers({ apiKeys: { scopes: ["clients:read", "clients:read"] } })).toThrow(
      '"clients:read" is listed twice',
    );
    expect(() => crmUsers({ apiKeys: { scopes: [] } })).toThrow("a key with no possible scope");
    expect(crmUsers({ apiKeys: { enabled: false, scopes: [] } }).apiKeys.enabled).toBe(false);
  });

  test("validates HTTP hooks", () => {
    expect(() => build({ hooks: { before: [{ matcher: () => true } as never] } })).toThrow(
      "hooks.before[0]: needs a matcher and a handler function",
    );
  });

  test("builds the adapter once and shares it", async () => {
    let built = 0;
    const crm = heyoCrm({
      database: () => {
        built += 1;
        return sqlite(new Database(":memory:"));
      },
    });
    const [a, b] = await Promise.all([crm.database(), crm.database()]);
    expect(a).toBe(b);
    expect(built).toBe(1);
    expect(crm.inspect().database.id).toBe("sqlite");
    await crm.close();
  });

  test("inspect() prints the routes with basePath and the panel state", () => {
    const crm = build({ basePath: "/crm" });
    const inspection = crm.inspect();
    expect(inspection.admin).toEqual({ path: "/crm/admin", panel: null });
    const paths = inspection.routes.map((route) => `${route.method} ${route.path}`);
    expect(paths).toContain("GET /crm/health");
    expect(paths).toContain("GET /crm/panel");
    expect(paths).toContain("GET /crm/openapi.json");
    expect(paths).toContain("GET /crm/admin");
    expect(paths).toContain("GET /crm/admin/*");
    expect(inspection.jobs).toEqual(["session-cleanup", "token-cleanup", "webhook-retry"]);
  });
});

describe("heyoCrm().database()", () => {
  test("a factory that failed is asked again on the next call", async () => {
    let attempts = 0;
    const crm = heyoCrm({
      database: () => {
        attempts += 1;
        if (attempts === 1) throw new Error("No local D1 database yet.");
        return sqlite(new Database(":memory:"));
      },
    });
    await expect(crm.database()).rejects.toThrow("No local D1 database yet.");
    expect((await crm.database()).id).toBe("sqlite");
    expect(attempts).toBe(2);
    await crm.close();
  });
});
