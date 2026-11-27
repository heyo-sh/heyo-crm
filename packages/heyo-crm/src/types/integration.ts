import type { Actor } from "./actor";
import type { JsonObject, JsonValue } from "./json";

/**
 * The SaaS integration: what the SaaS tells the CRM
 * and what it reads back.
 *
 * Two directions, two shapes. `SaasEventInput` is `POST /v1/events`; a
 * `SaasClient` is what `GET /v1/clients/…` and `PUT /v1/clients/…` answer —
 * the client as the SaaS is allowed to see it, with the lifecycle, the
 * salesperson's status and the owner, and never the notes.
 */

/** The four types that move the lifecycle; any other type only lands on the timeline. */
export type LifecycleEventType = "registered" | "activated" | "subscribed" | "churned";

export interface SaasEventInput {
  /** The SaaS's id for the event. Unique per key; the same id again is a replay. */
  id: string;
  /** `registered`, `activated`, `subscribed`, `churned`, or anything of the SaaS's own. */
  type: string;
  /** ISO 8601. Out-of-order delivery never moves the lifecycle backwards. */
  occurred_at: string;
  client: {
    external_id?: string | null;
    email?: string | null;
  };
  /** Small and structural. Kept with the event; never read by the engine. */
  data?: JsonObject;
}

export type EventStatus = "processed" | "unmatched" | "dismissed";

/**
 * Why an event is in Unmatched: nothing matched and the configuration
 * forbids creating a client (`no_match`), the external id and the email
 * name two different clients (`conflict`), or the only match is archived
 * (`archived`).
 */
export type UnmatchedReason = "no_match" | "conflict" | "archived";

/** An event as stored and as Settings → Events lists it. */
export interface StoredEvent {
  id: string;
  /** The SaaS's own id. */
  externalId: string;
  type: string;
  occurredAt: string;
  lifecycle: string | null;
  client: { externalId: string | null; email: string | null };
  data: JsonObject | null;
  status: EventStatus;
  reason: UnmatchedReason | null;
  /** The client it was applied to; `null` while unmatched or dismissed. */
  recordId: string | null;
  createdAt: string;
  processedAt: string | null;
}

export interface EventIngestResult {
  event: StoredEvent;
  /** The client, when the event was applied to one. */
  client: SaasClient | null;
  /** The same `id` was seen before: this is the earlier answer, and nothing was written. */
  replayed: boolean;
}

export interface SaasClient {
  id: string;
  external_id: string | null;
  /** The fields `integration.apiFields` allows, by name. */
  [field: string]: JsonValue;
  lifecycle: string | null;
  lifecycle_at: string | null;
  /** The salesperson's status. Read-only for the SaaS. */
  status: string | null;
  owner: { id: string; name: string | null; email: string | null } | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface UnmatchedListOptions {
  limit?: number;
  offset?: number;
}

/** `GET /events`: every event the SaaS sent, optionally one status only. */
export interface EventListOptions extends UnmatchedListOptions {
  status?: EventStatus;
}

/**
 * `crm.events`: the SaaS's events, and the three verbs on an unmatched one.
 *
 * No counterpart in Heyo CMS — the CMS tells the world what happened and
 * never listens. `ingest` is what `POST /v1/events` calls, with the key as
 * the actor; the rest is administrative and needs a session.
 */
export interface CrmEvents {
  ingest(actor: Actor, input: SaasEventInput): Promise<EventIngestResult>;
  unmatched(
    actor: Actor,
    options?: UnmatchedListOptions,
  ): Promise<{ events: StoredEvent[]; total: number }>;
  /** The log: what the SaaS sent, newest first, whatever became of it. */
  list(actor: Actor, options?: EventListOptions): Promise<{ events: StoredEvent[]; total: number }>;
  get(actor: Actor, id: string): Promise<StoredEvent | null>;
  /** Applies an unmatched event to the client named, as if it had matched. */
  attach(actor: Actor, id: string, recordId: string): Promise<EventIngestResult>;
  /** Creates a client in the pool from the event and applies the event to it. */
  createClient(actor: Actor, id: string): Promise<EventIngestResult>;
  dismiss(actor: Actor, id: string): Promise<StoredEvent>;
  /** The client, as the SaaS may see it, by the SaaS's id or by email. Needs `clients:read`. */
  lookup(actor: Actor, by: { externalId: string } | { email: string }): Promise<SaasClient | null>;
  /** `PUT /v1/clients/:external_id`: the allowed fields only, created in the pool when new. */
  upsert(
    actor: Actor,
    externalId: string,
    fields: JsonObject,
  ): Promise<{ client: SaasClient; created: boolean }>;
}
