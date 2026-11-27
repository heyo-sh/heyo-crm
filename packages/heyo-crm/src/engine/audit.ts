import { createOrderedId } from "../ids";
import type { Actor } from "../types/actor";
import type { DatabaseAdapter } from "../types/database";
import type { JsonObject } from "../types/json";
import type { Row, Tx } from "../types/query";

export const auditTable = "audit_events";

export interface AuditEntry {
  /** `user.invited`, `auth.sign_in.failed`: dotted, past tense. */
  action: string;
  actor: Actor | null;
  /** `user`, `sign-in`: what the line is about. */
  subjectType?: string;
  subjectId?: string;
  /** Ids, fields and counts. Never a copy of personal data. */
  details?: JsonObject;
  ip?: string | null;
}

/**
 * The audit trail: who did what, written inside the write that did it.
 *
 * Heyo CMS keeps its history per document; the CRM keeps one table for the
 * actions that have no document — invitations, role changes, deactivations,
 * failed sign-ins — so an administrator can answer "who gave Anna the admin
 * role" and the sign-in route can answer "how many wrong passwords for this
 * address in the last fifteen minutes" from the same rows. The second use
 * is why failed sign-ins are audit lines rather than a counter table: the
 * count *is* the history, and a table that only existed to be a counter
 * would still have to be swept.
 */
export function auditRow(entry: AuditEntry, now: Date): Row {
  return {
    id: createOrderedId("aud"),
    action: entry.action,
    actor_id: entry.actor?.id ?? null,
    actor_source: entry.actor?.source ?? null,
    subject_type: entry.subjectType ?? null,
    subject_id: entry.subjectId ?? null,
    details: entry.details ?? null,
    ip: entry.ip ?? null,
    created_at: now,
  };
}

export async function recordAudit(
  tx: Tx,
  adapter: DatabaseAdapter,
  entry: AuditEntry,
  now = new Date(),
): Promise<void> {
  await adapter.mutate(tx, {
    kind: "insert",
    table: auditTable,
    returning: false,
    values: auditRow(entry, now),
  });
}
