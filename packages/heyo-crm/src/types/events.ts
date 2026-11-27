import type { ActorSource } from "./actor";
import type { JsonObject } from "./json";

/**
 * The event catalogue.
 *
 * Webhook subscriptions and the audit trail read from this one list, so an
 * event added here is immediately subscribable without touching the webhook
 * layer. The `client.*` family is what the SaaS subscribes to; the rest is
 * what the panel's own history is built from.
 */
export type ClientEventType =
  | "client.created"
  | "client.updated"
  | "client.assigned"
  | "client.unassigned"
  | "client.reassigned"
  | "client.archived"
  | "client.restored"
  | "client.purged";

export type AccessEventType =
  | "user.invited"
  | "user.joined"
  | "user.deactivated"
  | "user.reactivated"
  | "user.role.changed"
  | "user.access.changed"
  | "user.removed"
  | "apikey.created"
  | "apikey.rotated"
  | "apikey.revoked";

/**
 * The integration's own facts: a webhook subscribed, changed or
 * removed, an event from the SaaS that found no client. `webhook.test` is
 * the one type that is never written to the outbox — it is made for one
 * receiver and delivered to it directly — and is listed so a receiver's
 * `switch` has a name for it.
 */
export type IntegrationEventType =
  "webhook.created" | "webhook.updated" | "webhook.removed" | "webhook.test" | "event.unmatched";

/** Records of models the administrator defined: the `client.*` shape, without the SaaS. */
export type RecordEventType =
  | "record.created"
  | "record.updated"
  | "record.assigned"
  | "record.unassigned"
  | "record.reassigned"
  | "record.archived"
  | "record.restored"
  | "record.purged";

export type SystemEventType = "migration.applied" | "job.failed";

export type CrmEventType =
  ClientEventType | RecordEventType | AccessEventType | IntegrationEventType | SystemEventType;

/**
 * Anything the engine emits. The template literal keeps editor completion
 * for the catalogue while leaving room for a type that arrives later.
 */
export type AnyEventType = CrmEventType | (string & {});

/**
 * An event as it is stored in the outbox and delivered to subscribers.
 *
 * `previous` is part of the contract: `client.reassigned` has to say who the
 * owner *was*, and a subscriber that only hears the new state cannot tell a
 * reassignment from a first assignment.
 */
export interface CrmEvent<TData extends JsonObject = JsonObject> {
  id: string;
  type: AnyEventType;
  createdAt: string;
  actor: { id: string; source: ActorSource } | null;
  data: TData;
  previous: JsonObject | null;
}

export type CrmEventListener<TData extends JsonObject = JsonObject> = (
  event: CrmEvent<TData>,
) => void | Promise<void>;
