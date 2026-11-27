import type { AuthConfig } from "./auth";
import type { DatabaseConfig } from "./database";
import type { AdminAssets } from "./panel";
import type { HttpHook } from "./routes";

/** `30d`, `10s`, `1h`. Parsed once, while the configuration is built. */
export type Duration = string;

/** `10mb`, `512kb`. */
export type ByteSize = string;

export type MaybePromise<T> = T | Promise<T>;

/**
 * A value that is read when it is needed, not when the module loads.
 *
 * Secrets and bindings live in the Worker's `env`, which does not exist
 * while `heyo-crm.config.ts` is being imported — and a CLI run on a laptop
 * has `process.env` instead. A function lets the same configuration file
 * answer in both places.
 */
export type Lazy<T> = T | (() => MaybePromise<T>);

/**
 * The Cloudflare R2 binding, typed structurally so no SDK is imported.
 * Private files only: the uploaded CSV and the generated report.
 */
export interface FilesBinding {
  put(key: string, value: ArrayBuffer | string | ReadableStream): Promise<unknown>;
  get(
    key: string,
  ): Promise<{ arrayBuffer(): Promise<ArrayBuffer>; text(): Promise<string> } | null>;
  delete(key: string | string[]): Promise<void>;
}

/** The Cloudflare Queue producer binding, typed structurally. */
export interface QueueBinding {
  send(body: unknown, options?: { delaySeconds?: number }): Promise<void>;
  sendBatch(messages: { body: unknown }[]): Promise<void>;
}

export interface ImportsConfig {
  /** Refused before upload. Defaults to `10mb`. */
  maxFileSize?: ByteSize;
  /** Refused before upload. Defaults to 10 000. */
  maxRows?: number;
  /** Raw files and reports are deleted after this. Defaults to `7d`. */
  retention?: Duration;
  /** Where the uploaded file goes. Required to run an import at all. */
  files?: Lazy<FilesBinding | undefined>;
  /** What processes it in batches. Required to run an import at all. */
  queue?: Lazy<QueueBinding | undefined>;
}

export interface IntegrationConfig {
  /**
   * Whether an event about a client the CRM does not know may create one.
   *
   * On by default: a SaaS that registers a lead the sales team never
   * imported should still show up in the pool. Off, the event lands in
   * Unmatched for an administrator to decide.
   */
  createClientsFromEvents?: boolean;
  /**
   * Encrypts webhook secrets at rest.
   *
   * A Worker secret (`wrangler secret put ENCRYPTION_KEY`), read lazily.
   * Not validated for presence here — a laptop that has not set it must
   * still be able to load the configuration and run a migration — but a
   * webhook cannot be created without it, and that route says so.
   */
  encryptionKey?: Lazy<string | undefined>;
  /**
   * Webhook URLs must be `https:`; these additional origins are allowed as
   * well. Defaults to `http://127.0.0.1` and `http://localhost` so a local
   * receiver can be tested.
   */
  allowedWebhookOrigins?: string[];
  /**
   * The client fields the SaaS may write through `PUT /v1/clients/:id`
   * and read back from `GET /v1/clients/…`, by name.
   *
   * Defaults to `name`, `email`, `phone` and `company`. The owner, the
   * salesperson's `status` and the notes are never here: a field named
   * here that the Clients model does not have is refused when the
   * request arrives, not when the configuration loads, because the model
   * is rows the administrator may have changed.
   */
  apiFields?: string[];
  /**
   * Requests per key inside `window` before `/v1/*` answers 429. Counted
   * in the Worker isolate that serves the request — a ceiling per isolate,
   * not a global quota. Defaults to 600 per minute.
   */
  rateLimit?: { requests: number; window: Duration };
  /** The most a `/v1/*` body may carry. Defaults to `64kb`. */
  maxBodySize?: ByteSize;
  /**
   * Delivery attempts per webhook before a delivery is parked as failed
   * and waits for a replay. Defaults to 5, with exponential backoff.
   */
  webhookRetries?: number;
  /** How long one delivery waits for the receiver. Defaults to `10s`. */
  webhookTimeout?: Duration;
}

export interface HeyoCrmConfig {
  /** Where the handler is mounted. Defaults to `/api/heyo-crm`. */
  basePath?: string;
  database: DatabaseConfig;
  admin?: {
    /** Relative to `basePath`. Defaults to `/admin`. */
    path?: string;
    /** The browser tab and the sign-in screen. Defaults to `Heyo CRM`. */
    title?: string;
    /** The panel bundle. Without it the mount answers with a page that says so. */
    assets?: AdminAssets;
    auth?: AuthConfig;
  };
  integration?: IntegrationConfig;
  imports?: ImportsConfig;
  hooks?: {
    before?: HttpHook[];
    after?: HttpHook[];
  };
  migrations?: {
    /** Defaults to `./migrations`. */
    directory?: string;
  };
}

/** The configuration after defaults and validation. Frozen on the instance. */
export interface ResolvedCrmConfig {
  basePath: string;
  database: DatabaseConfig;
  admin: {
    path: string;
    title: string;
    assets?: AdminAssets;
    auth: AuthConfig;
  };
  integration: Required<
    Pick<
      IntegrationConfig,
      | "createClientsFromEvents"
      | "allowedWebhookOrigins"
      | "apiFields"
      | "rateLimit"
      | "maxBodySize"
      | "webhookRetries"
      | "webhookTimeout"
    >
  > &
    Pick<IntegrationConfig, "encryptionKey">;
  imports: Required<Pick<ImportsConfig, "maxFileSize" | "maxRows" | "retention">> &
    Pick<ImportsConfig, "files" | "queue"> & { enabled: boolean };
  hooks?: HeyoCrmConfig["hooks"];
  migrationsDirectory: string;
}
