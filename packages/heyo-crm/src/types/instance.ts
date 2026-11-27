import type { CrmActivity } from "./activity";
import type { Actor } from "./actor";
import type { CrmAllocations, CrmSales } from "./allocations";
import type { CrmAuth } from "./auth";
import type { ResolvedCrmConfig } from "./config";
import type { DatabaseAdapter, DatabaseCapabilities } from "./database";
import type { AnyEventType, CrmEventListener } from "./events";
import type { CrmImports } from "./imports";
import type { CrmEvents } from "./integration";
import type { CrmJobs } from "./jobs";
import type { JsonObject } from "./json";
import type { CrmModels, CrmRecords } from "./records";
import type { Tx } from "./query";
import type { RouteMethod } from "./routes";
import type { CrmWebhooks } from "./webhooks";

export type CrmHandler = (request: Request) => Promise<Response>;

export interface RouteInspection {
  method: RouteMethod;
  /** Including `basePath`, i.e. what a client actually calls. */
  path: string;
  source: string;
  /** How many `before`/`after` wrappers run around the handler. */
  middleware: number;
}

/**
 * What `crm.inspect()` answers.
 *
 * The router and the panel description are only acceptable if their result
 * is printable. Everything the engine decided — routes, jobs, which panel is
 * installed — is readable from one call, without a request.
 */
export interface CrmInspection {
  basePath: string;
  database: { id: string; capabilities: DatabaseCapabilities };
  routes: RouteInspection[];
  admin: {
    /** Including `basePath`. */
    path: string;
    /** `null` means `admin.assets` is not configured. */
    panel: string | null;
  };
  auth: { apiKeys: boolean; apiKeyScopes: string[]; sessionExpiresIn: string };
  imports: { enabled: boolean; maxFileSize: string; maxRows: number; retention: string };
  allocations: { limit: number };
  integration: {
    createClientsFromEvents: boolean;
    /** Whether `integration.encryptionKey` is configured — not whether it resolves. */
    encryptionKey: boolean;
    apiFields: string[];
    rateLimit: { requests: number; window: string };
    webhookRetries: number;
  };
  jobs: string[];
}

/** A queued event, before it has an id: what `appendEvents` takes. */
export interface PendingEvent {
  type: AnyEventType;
  data: JsonObject;
  previous?: JsonObject | null;
}

export interface EventMeta {
  actor: Actor | null;
  /** `client`, `user`, `webhook`: what the event is about, for ordering. */
  subjectType?: string;
  subjectId?: string;
}

/**
 * A queue message consumer, keyed by the `type` inside the message body.
 *
 * Registered by the feature that needs it (the import pipeline), called by
 * `crmQueue`. A type nobody registered is retried so it reaches the dead
 * letter queue rather than disappearing.
 */
export type QueueConsumer = (body: JsonObject) => Promise<void>;

export interface CrmQueue {
  register(type: string, consumer: QueueConsumer): void;
  /** Returns false when no consumer knows the type. */
  consume(body: unknown): Promise<boolean>;
  list(): string[];
}

export interface CrmInstance {
  /** Frozen. Read by the HTTP layer, the CLI and the panel description. */
  readonly _config: Readonly<ResolvedCrmConfig>;
  readonly handler: CrmHandler;
  readonly auth: CrmAuth;
  readonly jobs: CrmJobs;
  readonly queue: CrmQueue;
  /**
   * The schema and the records, as the typed local API.
   *
   * The same code path as the HTTP routes with the same access rules — a
   * seed or an import that calls `crm.records.create(actor, …)` is
   * refused exactly where a request would be. The counterpart of
   * `cms.api` in Heyo CMS.
   */
  readonly models: CrmModels;
  readonly records: CrmRecords;
  /** CSV imports, with the same actor and rules as the routes. */
  readonly imports: CrmImports;
  /** Allocation batches and the sales overview. */
  readonly allocations: CrmAllocations;
  readonly sales: CrmSales;
  /** The SaaS's events and outgoing webhooks. */
  readonly events: CrmEvents;
  readonly webhooks: CrmWebhooks;
  /** The audit trail, read back: what the dashboard and Settings → Activity show. */
  readonly activity: CrmActivity;

  /**
   * Writes events into the outbox inside a transaction the caller holds.
   *
   * The only way a side effect leaves this process: nothing in the engine
   * calls `fetch` inside a write. Delivery happens from `drainEvents()`.
   */
  appendEvents(tx: Tx, events: PendingEvent[], meta: EventMeta): Promise<void>;

  /** Delivers due outbox rows to listeners. Returns how many it delivered. */
  drainEvents(limit?: number): Promise<number>;

  /** Subscribes to committed events. `"*"` receives every event. */
  on(type: AnyEventType, listener: CrmEventListener): () => void;

  /** The adapter, built on first use and shared. */
  database(): Promise<DatabaseAdapter>;

  inspect(): CrmInspection;

  /** Waits for deliveries in flight, then closes the adapter. */
  close(): Promise<void>;
}
