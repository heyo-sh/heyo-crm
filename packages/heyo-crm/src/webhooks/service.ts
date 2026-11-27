import { permits } from "../access/permissions";
import { parseDuration } from "../duration";
import { auditRow, auditTable, recordAudit } from "../engine/audit";
import type { JobDefinition } from "../engine/jobs";
import { Outbox, outboxTable } from "../engine/outbox";
import { asObject, toIso } from "../engine/rows";
import { CrmError } from "../errors";
import { createId, createOrderedId } from "../ids";
import { clientsModelId } from "../models/clients";
import { webhookEvents } from "../panel";
import { and, eq, inList, lte, or, orderBy } from "../query";
import type { Actor } from "../types/actor";
import type { ResolvedCrmConfig } from "../types/config";
import type { DatabaseAdapter } from "../types/database";
import type { CrmEvent } from "../types/events";
import type { JsonObject } from "../types/json";
import type { Row, Tx, Where } from "../types/query";
import type {
  CrmWebhooks,
  WebhookCreateInput,
  WebhookDelivery,
  WebhookDeliveryListOptions,
  WebhookDeliveryStatus,
  WebhookOwner,
  WebhookPayload,
  WebhookSubscription,
  WebhookUpdateInput,
} from "../types/webhooks";
import { decryptSecret, encryptSecret } from "./crypto";
import { signatureHeader, signPayload } from "./sign";

const webhooksTable = "webhooks";
const deliveriesTable = "webhook_deliveries";

/** The most of a receiver's answer the log keeps. */
const responsePreviewLength = 2000;
const maxLimit = 200;

/**
 * What the service needs from `fetch`, and no more.
 *
 * Narrower than `typeof fetch` on purpose: that type carries whatever the
 * host runtime bolted on, and a package that has to build the same way on
 * Node, Bun and Workers cannot depend on which one is compiling it.
 */
type WebhookFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface WebhookServiceOptions {
  config: ResolvedCrmConfig;
  database(): Promise<DatabaseAdapter>;
  /** Injectable so a test does not need a socket. Defaults to `fetch`. */
  fetch?: WebhookFetch;
  now?: () => Date;
}

/**
 * `crm.webhooks`: ported from Heyo CMS's `webhooks/service.ts`.
 *
 * The contract:
 *
 * - **Signed.** Every request carries `x-heyo-signature: t=…,v1=…`, an
 *   HMAC-SHA256 over `${t}.${body}` with the subscription's secret, which
 *   is stored encrypted and decrypted only to sign.
 * - **Identified.** `x-heyo-event-id` and `x-heyo-delivery-id`, so a
 *   receiver can deduplicate: an allocation of a hundred clients is a
 *   hundred events, their order is not promised, and a retry is a promise.
 * - **Through the outbox.** Nothing here is called from a write. The
 *   outbox commits the event with the change and `dispatch()` is its
 *   delivery function; a receiver that is down costs the event a delay,
 *   never the write a failure.
 * - **Retried, then parked.** Five attempts with exponential backoff, then
 *   the delivery is `failed` and stays in the log for replay. A dead
 *   letter that disappears is a dead letter nobody can act on.
 * - **The payload, and only that.** The client as the SaaS knows
 *   it, the owner, the previous owner. Never a note; and only the id once
 *   the client has been deleted for good.
 */
export class WebhookService implements CrmWebhooks {
  private readonly now: () => Date;
  private readonly retries: number;
  private readonly timeoutMs: number;

  constructor(private readonly options: WebhookServiceOptions) {
    this.now = options.now ?? (() => new Date());
    this.retries = options.config.integration.webhookRetries;
    this.timeoutMs = parseDuration(options.config.integration.webhookTimeout);
  }

  // -------------------------------------------------------------------------
  // Subscriptions
  // -------------------------------------------------------------------------

  async list(actor: Actor): Promise<WebhookSubscription[]> {
    this.require(actor, "webhooks:read");
    const adapter = await this.options.database();
    const rows = await adapter.transaction((tx) =>
      adapter.query(tx, {
        table: webhooksTable,
        orderBy: [orderBy("created_at", "asc"), orderBy("id", "asc")],
        limit: maxLimit,
      }),
    );
    return rows.map(toSubscription);
  }

  async get(actor: Actor, id: string): Promise<WebhookSubscription | null> {
    this.require(actor, "webhooks:read");
    const adapter = await this.options.database();
    const row = await adapter.transaction((tx) => this.subscription(adapter, tx, id));
    return row ? toSubscription(row) : null;
  }

  async create(actor: Actor, input: WebhookCreateInput): Promise<WebhookSubscription> {
    this.requireSession(actor, "webhooks:create");
    const url = this.assertUrl(input.url);
    const events = assertEvents(input.events);
    const secret = assertSecret(input.secret);
    const encrypted = await encryptSecret(secret, await this.encryptionKey());

    const adapter = await this.options.database();
    const at = this.now();
    const id = createId("whk");
    const row: Row = {
      id,
      url,
      events,
      secret_encrypted: encrypted,
      active: true,
      created_by: actor.id,
      created_at: at,
      updated_at: at,
    };
    await adapter.batch([
      adapter.compile({ kind: "insert", table: webhooksTable, values: row, returning: false }),
      adapter.compile({
        kind: "insert",
        table: auditTable,
        returning: false,
        values: auditRow(
          {
            action: "webhook.created",
            actor,
            subjectType: "webhook",
            subjectId: id,
            details: { url, events },
          },
          at,
        ),
      }),
      adapter.compile({
        kind: "insert",
        table: outboxTable,
        returning: false,
        values: Outbox.rowValues(
          { type: "webhook.created", data: { id, url, events } },
          { actor, subjectType: "webhook", subjectId: id },
          at,
        ),
      }),
    ]);
    return toSubscription(row);
  }

  async update(actor: Actor, id: string, input: WebhookUpdateInput): Promise<WebhookSubscription> {
    this.requireSession(actor, "webhooks:update");
    const set: Row = {};
    if (input.url !== undefined) set.url = this.assertUrl(input.url);
    if (input.events !== undefined) set.events = assertEvents(input.events);
    if (input.active !== undefined) {
      if (typeof input.active !== "boolean")
        throw CrmError.validation('"active" has to be true or false.');
      set.active = input.active;
    }
    if (input.secret !== undefined) {
      set.secret_encrypted = await encryptSecret(
        assertSecret(input.secret),
        await this.encryptionKey(),
      );
    }

    const adapter = await this.options.database();
    const at = this.now();
    return adapter.transaction(async (tx) => {
      const existing = await this.subscription(adapter, tx, id);
      if (!existing) throw CrmError.notFound("No such subscription.");
      if (Object.keys(set).length === 0) return toSubscription(existing);
      set.updated_at = at;
      await adapter.mutate(tx, {
        kind: "update",
        table: webhooksTable,
        where: eq("id", id),
        set,
        returning: false,
      });
      const changed = Object.keys(set)
        .filter((key) => key !== "updated_at")
        .map((key) => (key === "secret_encrypted" ? "secret" : key));
      await recordAudit(
        tx,
        adapter,
        {
          action: "webhook.updated",
          actor,
          subjectType: "webhook",
          subjectId: id,
          details: { changed },
        },
        at,
      );
      await adapter.mutate(tx, {
        kind: "insert",
        table: outboxTable,
        returning: false,
        values: Outbox.rowValues(
          { type: "webhook.updated", data: { id, changed } },
          { actor, subjectType: "webhook", subjectId: id },
          at,
        ),
      });
      return toSubscription({ ...existing, ...set });
    });
  }

  /**
   * The deliveries go with it: they are the history of this subscription
   * and mean nothing without it. The foreign key cascades too; saying it
   * here keeps the batch honest about what it removes.
   */
  async remove(actor: Actor, id: string): Promise<void> {
    this.requireSession(actor, "webhooks:delete");
    const adapter = await this.options.database();
    const existing = await adapter.transaction((tx) => this.subscription(adapter, tx, id));
    if (!existing) throw CrmError.notFound("No such subscription.");
    const at = this.now();
    await adapter.batch([
      adapter.compile({ kind: "delete", table: deliveriesTable, where: eq("webhook_id", id) }),
      adapter.compile({ kind: "delete", table: webhooksTable, where: eq("id", id) }),
      adapter.compile({
        kind: "insert",
        table: auditTable,
        returning: false,
        values: auditRow(
          {
            action: "webhook.removed",
            actor,
            subjectType: "webhook",
            subjectId: id,
            details: { url: String(existing.url) },
          },
          at,
        ),
      }),
      adapter.compile({
        kind: "insert",
        table: outboxTable,
        returning: false,
        values: Outbox.rowValues(
          { type: "webhook.removed", data: { id, url: String(existing.url) } },
          { actor, subjectType: "webhook", subjectId: id },
          at,
        ),
      }),
    ]);
  }

  // -------------------------------------------------------------------------
  // The log
  // -------------------------------------------------------------------------

  async deliveries(
    actor: Actor,
    options: WebhookDeliveryListOptions = {},
  ): Promise<WebhookDelivery[]> {
    this.require(actor, "webhooks:read");
    const limit = Math.min(maxLimit, Math.max(1, options.limit ?? 25));
    const conditions: Where[] = [];
    if (options.webhookId !== undefined) conditions.push(eq("webhook_id", options.webhookId));
    if (options.status !== undefined) conditions.push(eq("status", options.status));
    const adapter = await this.options.database();
    const rows = await adapter.transaction((tx) =>
      adapter.query(tx, {
        table: deliveriesTable,
        ...(conditions.length === 0 ? {} : { where: and(...conditions) }),
        orderBy: [orderBy("created_at", "desc"), orderBy("id", "desc")],
        limit,
      }),
    );
    return rows.map((row) => toDelivery(row, options.includeBody === true));
  }

  /**
   * A test delivery: the same signature, the same headers, a payload that
   * says what it is. Made for one receiver and sent to it directly rather
   * than through the outbox, because it is about that receiver and nobody
   * else subscribed to it.
   */
  async test(actor: Actor, id: string): Promise<WebhookDelivery> {
    this.requireSession(actor, "webhooks:test");
    const adapter = await this.options.database();
    const subscription = await adapter.transaction((tx) => this.subscription(adapter, tx, id));
    if (!subscription) throw CrmError.notFound("No such subscription.");
    const at = this.now();
    const payload: WebhookPayload = {
      id: createId("evt"),
      type: "webhook.test",
      occurred_at: at.toISOString(),
      client: null,
      owner: null,
      previous_owner: null,
      data: {
        message:
          "A test delivery from Heyo CRM. Verify the signature exactly as you would for a real event.",
        webhook_id: id,
      },
    };
    await adapter.transaction((tx) =>
      recordAudit(
        tx,
        adapter,
        { action: "webhook.tested", actor, subjectType: "webhook", subjectId: id },
        at,
      ),
    );
    const row = await this.queue(adapter, subscription, payload, null, at);
    return this.attempt(adapter, row, subscription, at);
  }

  /**
   * A replay is a new row carrying the same event id. The receiver's
   * idempotency key therefore still matches, and the original attempt —
   * including the answer that failed — stays readable in the log.
   */
  async retry(actor: Actor, deliveryId: string): Promise<WebhookDelivery> {
    this.requireSession(actor, "webhooks:test");
    const adapter = await this.options.database();
    const found = await adapter.transaction(async (tx) => {
      const [row] = await adapter.query(tx, {
        table: deliveriesTable,
        where: eq("id", deliveryId),
        limit: 1,
      });
      if (!row) throw CrmError.notFound("No such delivery.");
      const subscription = await this.subscription(adapter, tx, String(row.webhook_id));
      if (!subscription) throw CrmError.notFound("That subscription is gone.");
      return { row, subscription };
    });
    if (found.row.request_body === null || found.row.request_body === undefined) {
      throw CrmError.conflict(
        "This delivery's payload was removed with the client it was about; there is nothing to send again.",
      );
    }
    const at = this.now();
    const fresh: Row = {
      id: createOrderedId("whd"),
      webhook_id: String(found.subscription.id),
      event_id: String(found.row.event_id),
      event_type: String(found.row.event_type),
      status: "pending",
      attempt: 0,
      request_body: found.row.request_body,
      response_status: null,
      response_body: null,
      error: null,
      next_attempt_at: at,
      delivered_at: null,
      created_at: at,
      subject_id: found.row.subject_id ?? null,
    };
    await adapter.transaction(async (tx) => {
      await adapter.mutate(tx, {
        kind: "insert",
        table: deliveriesTable,
        values: fresh,
        returning: false,
      });
      await recordAudit(
        tx,
        adapter,
        {
          action: "webhook.replayed",
          actor,
          subjectType: "webhook",
          subjectId: String(found.subscription.id),
          details: { deliveryId, eventId: String(found.row.event_id) },
        },
        at,
      );
    });
    return this.attempt(adapter, fresh, found.subscription, at);
  }

  // -------------------------------------------------------------------------
  // Delivery
  // -------------------------------------------------------------------------

  /**
   * The outbox's delivery function for one committed event.
   *
   * One delivery row per active subscription that wants the type, keyed
   * `whd_<event>_<webhook>` so a drain interrupted halfway through the
   * fan-out queues nothing twice. The payload is built here, from the
   * record as it is *now* — the outbox row carries ids, never a copy of a
   * person — and attempted at once. Network failures are the row's;
   * database failures propagate so the outbox retries the fan-out.
   */
  async dispatch(event: CrmEvent): Promise<void> {
    if (!webhookEvents.includes(event.type as (typeof webhookEvents)[number])) return;
    const adapter = await this.options.database();
    const subscriptions = await adapter.transaction((tx) =>
      adapter.query(tx, {
        table: webhooksTable,
        where: eq("active", true),
        orderBy: [orderBy("created_at", "asc"), orderBy("id", "asc")],
        limit: maxLimit,
      }),
    );
    const wanted = subscriptions.filter((row) =>
      (Array.isArray(row.events) ? row.events : []).includes(event.type),
    );
    if (wanted.length === 0) return;

    const payload = await this.payload(adapter, event);
    const subjectId = typeof event.data.id === "string" ? event.data.id : null;
    const at = this.now();
    for (const subscription of wanted) {
      const row = await this.queue(
        adapter,
        subscription,
        payload,
        subjectId,
        at,
        `whd_${event.id}_${String(subscription.id)}`,
      );
      await this.attempt(adapter, row, subscription, at);
    }
  }

  /**
   * The retry sweep. Registered on every instance: whether a subscription
   * exists is a row, not configuration, and a sweep that finds nothing due
   * costs one indexed read a minute.
   */
  retryJob(): JobDefinition {
    return {
      name: "webhook-retry",
      failureType: "webhook.delivery",
      failurePayload: (row) => ({
        deliveryId: String(row.id),
        webhookId: String(row.webhook_id),
        eventId: String(row.event_id),
        eventType: String(row.event_type),
        attempt: Number(row.attempt ?? 0),
      }),
      due: async (host, now, limit) => {
        const adapter = await host.database();
        return adapter.transaction((tx) =>
          adapter.query(tx, {
            table: deliveriesTable,
            where: and(
              eq("status", "pending"),
              or(eq("next_attempt_at", null), lte("next_attempt_at", now)),
            ),
            orderBy: [orderBy("next_attempt_at", "asc"), orderBy("id", "asc")],
            limit,
          }),
        );
      },
      // The row the runner selected, through the same attempt path a
      // first delivery takes: a retry and a first attempt cannot drift
      // apart when only one function sends anything.
      run: async (_host, row, now) => {
        await this.attemptDelivery(String(row.id), now);
      },
    };
  }

  /** One more attempt at a pending row, for the sweep. */
  async attemptDelivery(id: string, at = this.now()): Promise<WebhookDelivery | null> {
    const adapter = await this.options.database();
    const found = await adapter.transaction(async (tx) => {
      const [row] = await adapter.query(tx, {
        table: deliveriesTable,
        where: eq("id", id),
        limit: 1,
      });
      if (!row || row.status !== "pending") return null;
      const subscription = await this.subscription(adapter, tx, String(row.webhook_id));
      return subscription ? { row, subscription } : null;
    });
    if (!found) return null;
    return this.attempt(adapter, found.row, found.subscription, at);
  }

  // -------------------------------------------------------------------------
  // Plumbing
  // -------------------------------------------------------------------------

  private async queue(
    adapter: DatabaseAdapter,
    subscription: Row,
    payload: WebhookPayload,
    subjectId: string | null,
    at: Date,
    id = createOrderedId("whd"),
  ): Promise<Row> {
    const existing = await adapter.transaction((tx) =>
      adapter.query(tx, { table: deliveriesTable, where: eq("id", id), limit: 1 }),
    );
    if (existing[0]) return existing[0];
    const row: Row = {
      id,
      webhook_id: String(subscription.id),
      event_id: payload.id,
      event_type: payload.type,
      status: "pending",
      attempt: 0,
      request_body: payload as unknown as JsonObject,
      response_status: null,
      response_body: null,
      error: null,
      next_attempt_at: at,
      delivered_at: null,
      created_at: at,
      subject_id: subjectId,
    };
    await adapter.transaction((tx) =>
      adapter.mutate(tx, { kind: "insert", table: deliveriesTable, values: row, returning: false }),
    );
    return row;
  }

  /**
   * One attempt, recorded whichever way it goes.
   *
   * The row is claimed before the request leaves — a compare-and-swap on
   * the attempt number, with `next_attempt_at` doubling as a lease while
   * the request is in flight — and settled after it returns. Two sweeps
   * overlapping cannot send the same attempt, and a process that dies
   * mid-flight leaves a row the next sweep picks up after the lease.
   */
  private async attempt(
    adapter: DatabaseAdapter,
    row: Row,
    subscription: Row,
    at: Date,
  ): Promise<WebhookDelivery> {
    const attempt = Number(row.attempt ?? 0) + 1;
    const claim = await adapter.transaction((tx) =>
      adapter.mutate(tx, {
        kind: "update",
        table: deliveriesTable,
        where: and(
          eq("id", String(row.id)),
          eq("status", "pending"),
          eq("attempt", attempt - 1),
          or(eq("next_attempt_at", null), lte("next_attempt_at", at)),
        ),
        set: { attempt, next_attempt_at: new Date(at.getTime() + this.timeoutMs + 30_000) },
        returning: false,
      }),
    );
    if (claim.count !== 1) return toDelivery(row);

    if (attempt > this.retries) {
      const failed: Row = {
        status: "failed",
        next_attempt_at: null,
        error: "Delivery lease expired; attempt budget exhausted.",
      };
      await this.settle(adapter, String(row.id), attempt, failed);
      return toDelivery({ ...row, ...failed, attempt });
    }

    const body = JSON.stringify(row.request_body ?? {});
    let responseStatus: number | null = null;
    let responseBody: string | null = null;
    let error: string | null = null;
    try {
      const secret = await decryptSecret(
        String(subscription.secret_encrypted),
        await this.encryptionKey(),
      );
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "user-agent": "heyo-crm",
        "x-heyo-event-id": String(row.event_id),
        "x-heyo-event-type": String(row.event_type),
        "x-heyo-delivery-id": String(row.id),
        "x-heyo-attempt": String(attempt),
        [signatureHeader]: await signPayload(body, secret, Math.floor(at.getTime() / 1000)),
      };
      const send = this.options.fetch ?? ((url, init) => globalThis.fetch(url, init));
      const response = await send(String(subscription.url), {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      responseStatus = response.status;
      responseBody = await readResponsePreview(response);
      if (!response.ok) error = `Responded ${response.status}.`;
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    }

    const succeeded = error === null;
    const exhausted = attempt >= this.retries;
    const settledAt = this.now();
    const set: Row = succeeded
      ? {
          status: "delivered",
          response_status: responseStatus,
          response_body: responseBody,
          error: null,
          next_attempt_at: null,
          delivered_at: settledAt,
        }
      : {
          // `failed` is the dead-letter state: parked, visible, replayable.
          status: exhausted ? "failed" : "pending",
          response_status: responseStatus,
          response_body: responseBody,
          error,
          next_attempt_at: exhausted ? null : new Date(settledAt.getTime() + backoff(attempt)),
          delivered_at: null,
        };
    await this.settle(adapter, String(row.id), attempt, set);
    return toDelivery({ ...row, ...set, attempt });
  }

  private async settle(
    adapter: DatabaseAdapter,
    id: string,
    attempt: number,
    set: Row,
  ): Promise<void> {
    await adapter.transaction((tx) =>
      adapter.mutate(tx, {
        kind: "update",
        table: deliveriesTable,
        where: and(eq("id", id), eq("status", "pending"), eq("attempt", attempt)),
        set,
        returning: false,
      }),
    );
  }

  /**
   * The payload, from the record as it stands.
   *
   * `client` is read from the row by the locked field names the built-in
   * model guarantees (`name`, `email`); the owner and the previous owner
   * from `users`. A record that is gone leaves `client: { id }` — the
   * delivery log must not be the place a deleted person survives.
   */
  private async payload(adapter: DatabaseAdapter, event: CrmEvent): Promise<WebhookPayload> {
    const recordId = typeof event.data.id === "string" ? event.data.id : "";
    const previousOwnerId =
      typeof event.data.previous_owner_id === "string"
        ? event.data.previous_owner_id
        : typeof event.previous?.owner_id === "string"
          ? event.previous.owner_id
          : null;
    const { record, people } = await adapter.transaction(async (tx) => {
      const [row] = recordId
        ? await adapter.query(tx, {
            table: "records",
            where: and(eq("id", recordId), eq("model_id", clientsModelId)),
            limit: 1,
          })
        : [];
      const ownerId = typeof row?.owner_id === "string" ? row.owner_id : null;
      const ids = [ownerId, previousOwnerId].filter((id): id is string => id !== null);
      const users =
        ids.length === 0
          ? []
          : await adapter.query(tx, {
              table: "users",
              select: ["id", "name", "email"],
              where: inList("id", [...new Set(ids)]),
            });
      return {
        record: row ?? null,
        people: new Map(users.map((user) => [String(user.id), owner(user)])),
      };
    });
    const data: JsonObject = {};
    for (const key of ["batch_id", "changed", "source"]) {
      if (event.data[key] !== undefined) data[key] = event.data[key] as JsonObject[string];
    }
    const values = record ? asObject(record.data) : {};
    const ownerId = typeof record?.owner_id === "string" ? record.owner_id : null;
    return {
      id: event.id,
      type: event.type,
      occurred_at: event.createdAt,
      client: record
        ? {
            id: recordId,
            external_id: typeof record.external_id === "string" ? record.external_id : null,
            email: typeof values.email === "string" ? values.email : null,
            name: typeof values.name === "string" ? values.name : null,
            lifecycle: typeof record.lifecycle === "string" ? record.lifecycle : null,
          }
        : { id: recordId },
      owner: ownerId ? (people.get(ownerId) ?? { id: ownerId, name: null, email: null }) : null,
      previous_owner: previousOwnerId
        ? (people.get(previousOwnerId) ?? { id: previousOwnerId, name: null, email: null })
        : null,
      ...(Object.keys(data).length === 0 ? {} : { data }),
    };
  }

  private async subscription(adapter: DatabaseAdapter, tx: Tx, id: string): Promise<Row | null> {
    const [row] = await adapter.query(tx, { table: webhooksTable, where: eq("id", id), limit: 1 });
    return row ?? null;
  }

  /**
   * The key that encrypts the secrets, read when it is needed.
   *
   * Not validated for presence while the configuration loads — a laptop
   * that has not set it must still migrate — but a subscription cannot be
   * created or delivered to without it, and this is the sentence that
   * says so.
   */
  private async encryptionKey(): Promise<string> {
    const configured = this.options.config.integration.encryptionKey;
    const key = typeof configured === "function" ? await configured() : configured;
    if (typeof key !== "string" || key.length === 0) {
      throw new CrmError(
        "Webhook secrets are encrypted with ENCRYPTION_KEY, which is not set. Add it to .dev.vars locally or `wrangler secret put ENCRYPTION_KEY` in production, then try again.",
        { status: 503, code: "encryption_key_missing" },
      );
    }
    return key;
  }

  /** Whether `encryptionKey` resolves, for the panel to say before the dialog. */
  async enabled(): Promise<boolean> {
    try {
      await this.encryptionKey();
      return true;
    } catch {
      return false;
    }
  }

  private assertUrl(raw: string): string {
    if (typeof raw !== "string" || raw.trim().length === 0)
      throw CrmError.validation('"url" is required.');
    let parsed: URL;
    try {
      parsed = new URL(raw.trim());
    } catch {
      throw CrmError.validation(`"${raw}" is not a URL.`);
    }
    // An allowed origin is matched with or without a port: a local
    // receiver listens on one, and `http://127.0.0.1` in the configuration
    // means the loopback, not port 80.
    const allowed = this.options.config.integration.allowedWebhookOrigins;
    const host = `${parsed.protocol}//${parsed.hostname}`;
    if (
      parsed.protocol !== "https:" &&
      !allowed.includes(parsed.origin) &&
      !allowed.includes(host)
    ) {
      throw CrmError.validation(
        `A webhook URL has to be https; ${parsed.origin} is not allowed. Local receivers on ${allowed.join(" and ")} are.`,
      );
    }
    if (parsed.username || parsed.password)
      throw CrmError.validation("A webhook URL cannot carry credentials; use the secret.");
    return parsed.toString();
  }

  private require(actor: Actor, permission: string): void {
    if (!permits(actor, permission)) throw CrmError.forbidden(`This action needs "${permission}".`);
  }

  private requireSession(actor: Actor, permission: string): void {
    this.require(actor, permission);
    if (actor.source !== "session")
      throw CrmError.forbidden(
        "Webhooks are managed by a signed-in administrator; an API key cannot do this.",
      );
  }
}

/** 1s, 2s, 4s, 8s, …, capped at an hour. */
function backoff(attempt: number): number {
  return Math.min(3_600_000, 1000 * 2 ** attempt);
}

function owner(user: Row): WebhookOwner {
  return {
    id: String(user.id),
    name: typeof user.name === "string" ? user.name : null,
    email: typeof user.email === "string" ? user.email : null,
  };
}

function assertEvents(events: unknown): string[] {
  if (!Array.isArray(events) || !events.every((entry) => typeof entry === "string")) {
    throw CrmError.validation('"events" has to be an array of event types.');
  }
  const unique = [...new Set(events as string[])];
  if (unique.length === 0)
    throw CrmError.validation("A subscription has to name at least one event type.");
  const unknown = unique.filter(
    (entry) => !webhookEvents.includes(entry as (typeof webhookEvents)[number]),
  );
  if (unknown.length > 0) {
    throw CrmError.validation(
      `${unknown.map((entry) => `"${entry}"`).join(", ")} ${unknown.length === 1 ? "is not an event" : "are not events"} a receiver can subscribe to. The events are ${webhookEvents.join(", ")}.`,
    );
  }
  return unique;
}

function assertSecret(secret: unknown): string {
  if (typeof secret !== "string" || secret.length < 16)
    throw CrmError.validation(
      "The secret has to be at least 16 characters; it signs every delivery.",
    );
  if (secret.length > 256)
    throw CrmError.validation("The secret cannot be longer than 256 characters.");
  return secret;
}

/** Bound memory even when a receiver answers with its whole homepage. */
async function readResponsePreview(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < responsePreviewLength) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = value.slice(0, responsePreviewLength - size);
      chunks.push(chunk);
      size += chunk.length;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(bytes);
}

function toSubscription(row: Row): WebhookSubscription {
  return {
    id: String(row.id),
    url: String(row.url),
    events: (Array.isArray(row.events) ? row.events : []).map(String),
    active: row.active === true || row.active === 1,
    createdBy:
      row.created_by === null || row.created_by === undefined ? null : String(row.created_by),
    createdAt: toIso(row.created_at) ?? new Date(0).toISOString(),
    updatedAt: toIso(row.updated_at) ?? new Date(0).toISOString(),
  };
}

function toDelivery(row: Row, includeBody = false): WebhookDelivery {
  return {
    id: String(row.id),
    webhookId: String(row.webhook_id),
    eventId: String(row.event_id),
    eventType: String(row.event_type),
    status: String(row.status) as WebhookDeliveryStatus,
    attempt: Number(row.attempt ?? 0),
    responseStatus:
      row.response_status === null || row.response_status === undefined
        ? null
        : Number(row.response_status),
    responseBody:
      row.response_body === null || row.response_body === undefined
        ? null
        : String(row.response_body),
    error: row.error === null || row.error === undefined ? null : String(row.error),
    nextAttemptAt: toIso(row.next_attempt_at),
    deliveredAt: toIso(row.delivered_at),
    createdAt: toIso(row.created_at) ?? new Date(0).toISOString(),
    ...(includeBody
      ? {
          requestBody:
            row.request_body === null || row.request_body === undefined
              ? null
              : asObject(row.request_body),
        }
      : {}),
  };
}
