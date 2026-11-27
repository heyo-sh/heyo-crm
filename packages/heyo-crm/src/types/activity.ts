import type { Actor, ActorSource } from "./actor";
import type { JsonObject } from "./json";

/**
 * The audit trail, read back: `GET /activity`.
 *
 * Heyo CMS shows its activity on the dashboard and in a Settings tab; the
 * CRM wrote the same kind of lines from the start — invitations, role
 * changes, imports, allocations, schema changes, sign-ins — and had no way
 * to read them. This is that way, for an administrator.
 */
export interface ActivityEntry {
  id: string;
  /** `allocation.assign`, `field.created`, `auth.sign_in.failed`: dotted, past tense. */
  action: string;
  /**
   * Who did it, resolved to a name where the actor is a person. `null`
   * for the engine itself and for an anonymous failed sign-in.
   */
  actor: {
    id: string;
    source: ActorSource | null;
    name: string | null;
    email: string | null;
  } | null;
  /** `user`, `model`, `allocation`, `import`: what the line is about. */
  subjectType: string | null;
  subjectId: string | null;
  /** Ids, fields and counts. Never a copy of personal data. */
  details: JsonObject | null;
  createdAt: string;
}

export interface ActivityPage {
  entries: ActivityEntry[];
  total: number;
}

export interface ActivityListOptions {
  limit?: number;
  offset?: number;
  /** Only actions starting with one of these: `auth.`, `allocation.`. */
  only?: string[];
  /** Leave out actions starting with one of these. */
  exclude?: string[];
  /** Only lines by this actor: a user's id, or an API key's. */
  actor?: string;
  /** Only lines written at this moment or after it. */
  since?: Date;
}

/** `crm.activity`: the audit trail, newest first. Needs `activity:read`. */
export interface CrmActivity {
  list(actor: Actor, options?: ActivityListOptions): Promise<ActivityPage>;
}
