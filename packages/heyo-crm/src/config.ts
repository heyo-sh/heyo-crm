import { sessionCleanupJob, tokenCleanupJob } from "./auth/cleanup";
import { crmUsers } from "./auth/config";
import { createAuth } from "./auth/service";
import {
  defaultAdminPath,
  defaultBasePath,
  defaultMigrationsDirectory,
  defaultTitle,
} from "./defaults";
import { parseByteSize, parseDuration } from "./duration";
import { ActivityService } from "./engine/activity";
import { AllocationService, allocationLimit } from "./engine/allocations";
import { EventService } from "./engine/events";
import { ImportService, importBatchMessage } from "./engine/imports";
import { JobRunner } from "./engine/jobs";
import { Outbox } from "./engine/outbox";
import { Records } from "./engine/records";
import { SalesService } from "./engine/sales";
import { ModelService } from "./models/service";
import { CrmConfigError } from "./errors";
import { createCrmHttp, type CrmHttp } from "./http/handler";
import { systemSchema } from "./schema/system";
import { trimTrailingSlashes } from "./strings";
import { WebhookService } from "./webhooks/service";
import type { Actor } from "./types/actor";
import type { HeyoCrmConfig, ResolvedCrmConfig } from "./types/config";
import type { DatabaseAdapter } from "./types/database";
import type { AnyEventType, CrmEvent, CrmEventListener } from "./types/events";
import type {
  CrmInspection,
  CrmInstance,
  CrmQueue,
  EventMeta,
  PendingEvent,
  QueueConsumer,
} from "./types/instance";
import type { JsonObject } from "./types/json";
import type { Tx } from "./types/query";

export { defaultAdminPath, defaultBasePath, defaultMigrationsDirectory } from "./defaults";

/**
 * Builds the CRM.
 *
 * Everything that can be decided without a database is decided here: paths,
 * defaults, limits, the hook order. A misconfiguration should fail while
 * the module is loading, with the path to the offending key — not on the
 * first request that happens to touch it.
 *
 * Models and fields are *not* here. They are rows the administrator creates
 * in the panel, which is why this file has no `collections` and never
 * generates a migration.
 */
export function heyoCrm(config: HeyoCrmConfig): CrmInstance {
  const resolved = resolveConfig(config);
  const schema = systemSchema();

  const listeners = new Map<string, Set<CrmEventListener>>();
  let adapter: DatabaseAdapter | undefined;
  let pending: Promise<DatabaseAdapter> | undefined;
  let outbox: Outbox | undefined;
  let draining: Promise<number> | null = null;

  /**
   * Where a committed event ends up.
   *
   * A listener that throws fails the delivery, which the outbox then
   * retries with backoff. Webhook delivery to the SaaS is last and
   * separate: a receiver that is down is recorded on its delivery row and
   * retried from there, so it cannot fail the outbox row and replay the
   * event to every listener above it. A database failure inside the
   * fan-out does propagate, and the outbox tries the fan-out again — the
   * delivery ids are stable, so nothing is queued twice.
   */
  const dispatch = async (event: CrmEvent): Promise<void> => {
    const subscribed = [...(listeners.get(event.type) ?? []), ...(listeners.get("*") ?? [])];
    for (const listener of subscribed) await listener(event);
    await webhooks.dispatch(event);
  };

  const outboxFor = async (): Promise<Outbox> => {
    outbox ??= new Outbox(await instance.database(), dispatch);
    return outbox;
  };

  const jobs = new JobRunner({
    database: () => instance.database(),
    appendEvents: (tx, events, meta) => instance.appendEvents(tx, events, meta),
  });
  // Always: every installation has sessions and links to expire. The job
  // a feature brings (file retention) registers itself when the feature
  // is configured; the webhook retry registers below, with its service.
  jobs.register(sessionCleanupJob());
  jobs.register(tokenCleanupJob());

  const queue = createQueue();

  // The record engine and what is built on it. One `Records` for the
  // instance: the import and the allocations check ids against its access
  // rule, and a second instance would be a second place for that rule to
  // drift.
  const records = new Records({ database: () => instance.database() });
  const imports = new ImportService({
    database: () => instance.database(),
    records,
    config: resolved.imports,
  });
  const allocations = new AllocationService({ database: () => instance.database(), records });
  const sales = new SalesService({ database: () => instance.database() });
  const activity = new ActivityService({ database: () => instance.database() });
  // The integration: what the SaaS says, and what it is told.
  const events = new EventService({
    database: () => instance.database(),
    records,
    config: resolved.integration,
  });
  const webhooks = new WebhookService({ config: resolved, database: () => instance.database() });
  // Always: whether a receiver is subscribed is a row, not configuration,
  // and a sweep that finds nothing due is one indexed read a minute.
  jobs.register(webhooks.retryJob());
  if (resolved.imports.enabled) {
    // Only when there is a file store to sweep and a queue to consume: an
    // installation without imports should not print a job it cannot run.
    jobs.register(imports.retentionJob());
    queue.register(importBatchMessage, (message) =>
      imports.processBatch(String(message.importId ?? ""), Number(message.offset ?? 0)),
    );
  }

  /**
   * The HTTP layer, built on first use.
   *
   * Not at configuration time: the CLI running a migration and a test of
   * the outbox never serve a request, and making them assemble a router
   * would be a cost with no beneficiary. Memoised, so the second request
   * matches against the same instance as the first.
   */
  let http: CrmHttp | undefined;
  const httpLayer = (): CrmHttp => {
    http ??= createCrmHttp(instance);
    return http;
  };

  const instance: CrmInstance = {
    _config: Object.freeze(resolved),
    handler: (request: Request) => httpLayer().handler(request),
    auth: createAuth({ config: resolved, database: () => instance.database() }),
    jobs,
    queue,
    models: new ModelService({ database: () => instance.database() }),
    records,
    imports,
    allocations,
    sales,
    events,
    webhooks,
    activity,

    async appendEvents(tx: Tx, events: PendingEvent[], meta: EventMeta): Promise<void> {
      if (events.length === 0) return;
      await (await outboxFor()).append(tx, events, meta);
    },

    /**
     * One drain at a time per process.
     *
     * Two concurrent drains would both read the same due rows and race for
     * the claim; the loser's claim fails harmlessly, but it still spent a
     * query per row to find that out. Callers that arrive while a drain is
     * running share its result.
     */
    drainEvents(limit?: number): Promise<number> {
      draining ??= outboxFor()
        .then((box) => box.drain(limit))
        .finally(() => {
          draining = null;
        });
      return draining;
    },

    on(type: AnyEventType, listener: CrmEventListener): () => void {
      const existing = listeners.get(type) ?? new Set<CrmEventListener>();
      existing.add(listener);
      listeners.set(type, existing);
      return () => {
        existing.delete(listener);
      };
    },

    async database(): Promise<DatabaseAdapter> {
      if (adapter) return adapter;
      // Two concurrent requests must not each build an adapter.
      pending ??= Promise.resolve()
        .then(() =>
          typeof resolved.database === "function" ? resolved.database() : resolved.database,
        )
        .then((built) => {
          built.useSchema(schema);
          adapter = built;
          return built;
        })
        .catch((error: unknown) => {
          // A factory that failed is allowed to be asked again: the CLI
          // creates the local D1 and retries, and a Worker whose binding
          // was briefly unavailable must not be broken for its lifetime.
          pending = undefined;
          throw error;
        });
      return pending;
    },

    inspect(): CrmInspection {
      return {
        basePath: resolved.basePath,
        database: {
          id: adapter?.id ?? "unresolved",
          capabilities: adapter?.capabilities ?? { transactions: false, batch: false },
        },
        // From the router itself, in match order: the antidote to "magic" is
        // that the generated surface is printable.
        routes: httpLayer().routes(),
        admin: {
          path: `${resolved.basePath}${resolved.admin.path}`,
          panel: resolved.admin.assets?.id ?? null,
        },
        auth: {
          apiKeys: resolved.admin.auth.apiKeys.enabled,
          apiKeyScopes: [...resolved.admin.auth.apiKeys.scopes],
          sessionExpiresIn: resolved.admin.auth.session.expiresIn,
        },
        imports: {
          enabled: resolved.imports.enabled,
          maxFileSize: resolved.imports.maxFileSize,
          maxRows: resolved.imports.maxRows,
          retention: resolved.imports.retention,
        },
        allocations: { limit: allocationLimit },
        integration: {
          createClientsFromEvents: resolved.integration.createClientsFromEvents,
          encryptionKey: resolved.integration.encryptionKey !== undefined,
          apiFields: [...resolved.integration.apiFields],
          rateLimit: { ...resolved.integration.rateLimit },
          webhookRetries: resolved.integration.webhookRetries,
        },
        jobs: jobs.list(),
      };
    },

    async close(): Promise<void> {
      // A drain in flight holds the adapter; closing underneath it would
      // turn a successful write into a lost event.
      await draining?.catch(() => 0);
      await adapter?.close?.();
      adapter = undefined;
      pending = undefined;
      outbox = undefined;
      listeners.clear();
    },
  };

  return instance;
}

/**
 * The queue consumer registry.
 *
 * Messages carry `{ type, ... }`; the feature that enqueued them registers
 * for the type. `consume` reports `false` for a type nobody registered so
 * `crmQueue` can retry it into the dead letter queue.
 */
function createQueue(): CrmQueue {
  const consumers = new Map<string, QueueConsumer>();
  return {
    register(type, consumer) {
      if (consumers.has(type))
        throw new Error(`A queue consumer for "${type}" is already registered.`);
      consumers.set(type, consumer);
    },
    async consume(body) {
      if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
      const message = body as JsonObject;
      const consumer = typeof message.type === "string" ? consumers.get(message.type) : undefined;
      if (!consumer) return false;
      await consumer(message);
      return true;
    },
    list: () => [...consumers.keys()].sort(),
  };
}

// ---------------------------------------------------------------------------
// Resolution and validation
// ---------------------------------------------------------------------------

function resolveConfig(config: HeyoCrmConfig): ResolvedCrmConfig {
  if (config.database === undefined || config.database === null) {
    throw new CrmConfigError(
      "database",
      "is required; pass d1(binding) or a factory that returns an adapter",
    );
  }
  const basePath = normaliseBasePath(config.basePath ?? defaultBasePath);
  const title = (config.admin?.title ?? defaultTitle).trim();
  if (title.length === 0) {
    throw new CrmConfigError(
      "admin.title",
      "cannot be empty; it is the browser tab and the sign-in screen",
    );
  }

  const imports = config.imports ?? {};
  const maxFileSize = imports.maxFileSize ?? "10mb";
  parseByteSize(maxFileSize, "imports.maxFileSize");
  const maxRows = imports.maxRows ?? 10_000;
  if (!Number.isInteger(maxRows) || maxRows < 1) {
    throw new CrmConfigError("imports.maxRows", "must be a positive integer");
  }
  const retention = imports.retention ?? "7d";
  parseDuration(retention, "imports.retention");
  if (imports.files !== undefined && imports.queue === undefined) {
    throw new CrmConfigError(
      "imports.queue",
      "a file store without a queue cannot process an import; set imports.queue as well",
    );
  }
  if (imports.queue !== undefined && imports.files === undefined) {
    throw new CrmConfigError(
      "imports.files",
      "a queue without a file store cannot process an import; set imports.files as well",
    );
  }

  const integration = config.integration ?? {};
  if (typeof integration.encryptionKey === "string" && integration.encryptionKey.length < 16) {
    throw new CrmConfigError(
      "integration.encryptionKey",
      "must be at least 16 characters; it encrypts webhook secrets at rest",
    );
  }
  const allowedWebhookOrigins = integration.allowedWebhookOrigins ?? [
    "http://127.0.0.1",
    "http://localhost",
  ];
  for (const origin of allowedWebhookOrigins) {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new CrmConfigError(
        "integration.allowedWebhookOrigins",
        `"${origin}" is not a URL origin such as "http://127.0.0.1"`,
      );
    }
    if (parsed.origin !== origin) {
      throw new CrmConfigError(
        "integration.allowedWebhookOrigins",
        `"${origin}" must be an origin only — no path, query or trailing slash`,
      );
    }
  }
  // The fields the SaaS may write are names; whether the Clients model
  // still has them is a question for the request, because the model is
  // rows. What is decided here is that the team's fields are never among
  // them, whatever the file says.
  const apiFields = integration.apiFields ?? ["name", "email", "phone", "company"];
  for (const field of apiFields) {
    if (typeof field !== "string" || !/^[a-z][a-z0-9_]*$/.test(field)) {
      throw new CrmConfigError("integration.apiFields", `"${String(field)}" is not a field name`);
    }
    if (
      ["status", "notes", "next_contact_at", "owner_id", "lifecycle", "external_id"].includes(field)
    ) {
      throw new CrmConfigError(
        "integration.apiFields",
        `"${field}" is the team's or the engine's and can never be written by the SaaS`,
      );
    }
  }
  const rateLimit = integration.rateLimit ?? { requests: 600, window: "1m" };
  if (!Number.isInteger(rateLimit.requests) || rateLimit.requests < 1) {
    throw new CrmConfigError("integration.rateLimit.requests", "must be a positive integer");
  }
  parseDuration(rateLimit.window, "integration.rateLimit.window");
  const maxBodySize = integration.maxBodySize ?? "64kb";
  parseByteSize(maxBodySize, "integration.maxBodySize");
  const webhookRetries = integration.webhookRetries ?? 5;
  if (!Number.isInteger(webhookRetries) || webhookRetries < 1 || webhookRetries > 20) {
    throw new CrmConfigError("integration.webhookRetries", "must be an integer from 1 to 20");
  }
  const webhookTimeout = integration.webhookTimeout ?? "10s";
  parseDuration(webhookTimeout, "integration.webhookTimeout");

  for (const [key, hooks] of Object.entries(config.hooks ?? {})) {
    for (const [index, hook] of (hooks ?? []).entries()) {
      if (typeof hook.matcher !== "function" || typeof hook.handler !== "function") {
        throw new CrmConfigError(
          `hooks.${key}[${index}]`,
          "needs a matcher and a handler function",
        );
      }
    }
  }

  return {
    basePath,
    database: config.database,
    admin: {
      path: normaliseAdminPath(config.admin?.path ?? defaultAdminPath),
      title,
      ...(config.admin?.assets === undefined ? {} : { assets: config.admin.assets }),
      // `crmUsers()` validated whatever it was given; the default is the
      // same call with no options, so an installation that says nothing
      // about auth gets exactly what one that calls the function would.
      auth: config.admin?.auth ?? crmUsers(),
    },
    integration: {
      createClientsFromEvents: integration.createClientsFromEvents ?? true,
      allowedWebhookOrigins,
      apiFields: [...new Set(apiFields)],
      rateLimit: { requests: rateLimit.requests, window: rateLimit.window },
      maxBodySize,
      webhookRetries,
      webhookTimeout,
      ...(integration.encryptionKey === undefined
        ? {}
        : { encryptionKey: integration.encryptionKey }),
    },
    imports: {
      maxFileSize,
      maxRows,
      retention,
      enabled: imports.files !== undefined && imports.queue !== undefined,
      ...(imports.files === undefined ? {} : { files: imports.files }),
      ...(imports.queue === undefined ? {} : { queue: imports.queue }),
    },
    ...(config.hooks === undefined ? {} : { hooks: config.hooks }),
    migrationsDirectory: config.migrations?.directory ?? defaultMigrationsDirectory,
  };
}

/**
 * Where the panel lives, relative to `basePath`.
 *
 * Checked here rather than when the router is built: a configuration
 * mistake should fail while the module is loading, not on somebody's first
 * request.
 */
function normaliseAdminPath(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith("/")) {
    throw new CrmConfigError("admin.path", 'must start with "/"');
  }
  if (/[?#]/.test(trimmed) || trimmed.includes("//")) {
    throw new CrmConfigError(
      "admin.path",
      "cannot contain a query, a fragment or an empty segment",
    );
  }
  const normalised = trimTrailingSlashes(trimmed);
  // The panel at the mount root is legal: `/admin/*` becomes `/*`, which is
  // matched last, so every API route still wins.
  return normalised;
}

/**
 * The mount point is stripped from incoming requests, so it has to be a
 * plain absolute path. Same rule as every other Heyo package.
 */
function normaliseBasePath(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith("/")) {
    throw new CrmConfigError("basePath", 'must start with "/"');
  }
  if (/[?#]/.test(trimmed)) {
    throw new CrmConfigError("basePath", "cannot contain a query or fragment");
  }
  if (trimmed.includes("//")) {
    throw new CrmConfigError("basePath", "cannot contain empty segments");
  }
  const normalised = trimTrailingSlashes(trimmed);
  if (normalised.length === 0) {
    throw new CrmConfigError("basePath", 'cannot be "/"');
  }
  return normalised;
}

/** Convenience for seeds and tests that need an administrator without a session. */
export function systemActor(id = "system"): Actor {
  return { id, source: "session", role: "admin", permissions: ["*"] };
}
