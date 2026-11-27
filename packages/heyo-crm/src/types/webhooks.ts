import type { Actor } from "./actor";
import type { CrmEvent } from "./events";
import type { JsonObject } from "./json";

/**
 * Outgoing webhooks, as the panel sees them.
 *
 * The same two shapes Heyo CMS has — a subscription and one delivery of one
 * event to it — minus the filters and custom headers the CRM does not need.
 * The secret is never in either: it is encrypted at rest and only ever used
 * to sign.
 */
export interface WebhookSubscription {
  id: string;
  url: string;
  /** Event types from the catalogue: `client.assigned`, … */
  events: string[];
  active: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * `pending` is waiting or being retried, `delivered` succeeded, `failed` is
 * out of attempts — the dead-letter state is a status rather than a second
 * table, because a replay has to be able to put the same row back in flight.
 */
export type WebhookDeliveryStatus = "pending" | "delivered" | "failed";

export interface WebhookDelivery {
  id: string;
  webhookId: string;
  eventId: string;
  eventType: string;
  status: WebhookDeliveryStatus;
  attempt: number;
  responseStatus: number | null;
  /** The receiver's own answer, truncated by the sender. What "it did not arrive" is diagnosed from. */
  responseBody: string | null;
  error: string | null;
  nextAttemptAt: string | null;
  deliveredAt: string | null;
  createdAt: string;
  /** The body as it was sent, when asked for (`includeBody`). Blanked when the client was deleted for good. */
  requestBody?: JsonObject | null;
}

/**
 * What a receiver gets: the event, the client as the
 * SaaS knows it, and who looks after it now and did before. Never a note,
 * never a field outside this contract.
 *
 * `client` carries only `id` when the record is gone — a delivery retried
 * after the client was deleted for good must not resurrect its data — and
 * is `null` for `webhook.test`, which is about no client.
 */
export interface WebhookPayload {
  id: string;
  type: string;
  occurred_at: string;
  client: {
    id: string;
    external_id?: string | null;
    email?: string | null;
    name?: string | null;
    lifecycle?: string | null;
  } | null;
  owner: WebhookOwner | null;
  previous_owner: WebhookOwner | null;
  /** Small and structural: a batch id, the changed field names, a test message. */
  data?: JsonObject;
}

export interface WebhookOwner {
  id: string;
  name: string | null;
  email: string | null;
}

export interface WebhookCreateInput {
  url: string;
  /** Stored encrypted with `integration.encryptionKey`; used to sign every delivery. */
  secret: string;
  events: string[];
}

export interface WebhookUpdateInput {
  url?: string;
  secret?: string;
  events?: string[];
  active?: boolean;
}

export interface WebhookDeliveryListOptions {
  webhookId?: string;
  status?: WebhookDeliveryStatus;
  limit?: number;
  includeBody?: boolean;
}

/**
 * `crm.webhooks`: subscriptions, the delivery log, test and replay.
 *
 * Ported from Heyo CMS's `cms.webhooks`. Every write needs an
 * administrator's session — a key that could subscribe a receiver could
 * stream every client to a stranger. Delivery itself is not on this
 * interface: it is the outbox's dispatcher, and the only way to send
 * something is to commit an event.
 */
export interface CrmWebhooks {
  /** Whether `integration.encryptionKey` resolves — whether a secret can be stored and used at all. */
  enabled(): Promise<boolean>;
  list(actor: Actor): Promise<WebhookSubscription[]>;
  get(actor: Actor, id: string): Promise<WebhookSubscription | null>;
  create(actor: Actor, input: WebhookCreateInput): Promise<WebhookSubscription>;
  update(actor: Actor, id: string, input: WebhookUpdateInput): Promise<WebhookSubscription>;
  remove(actor: Actor, id: string): Promise<void>;
  deliveries(actor: Actor, options?: WebhookDeliveryListOptions): Promise<WebhookDelivery[]>;
  /** Sends `webhook.test` to one receiver now and answers with the delivery. */
  test(actor: Actor, id: string): Promise<WebhookDelivery>;
  /** A new delivery of the same event, attempted now. The original row stays. */
  retry(actor: Actor, deliveryId: string): Promise<WebhookDelivery>;
  /** The outbox's dispatcher: a delivery per active subscription that wants the event. */
  dispatch(event: CrmEvent): Promise<void>;
}
