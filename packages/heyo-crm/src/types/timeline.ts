import type { ActorSource } from "./actor";
import type { JsonObject } from "./json";

/**
 * One line of a record's history, as `GET /clients/:id/timeline` answers.
 *
 * `type` is one of the catalogue below; `data` is the small structural
 * payload each type carries. A note's text, an email, a name are never in
 * `data` — the record has those, and the timeline is deleted with it.
 */
export type TimelineEntryType =
  | "created"
  | "updated"
  | "imported"
  | "archived"
  | "restored"
  | "assigned"
  | "unassigned"
  | "reassigned"
  | "event"
  | (string & {});

export interface TimelineEntry {
  id: string;
  type: TimelineEntryType;
  /**
   * `created`: `{ source }`. `updated`: `{ changed: string[], changes?: { [field]: { from, to } } }`
   * — `changes` only for the fields whose values are small and structural
   * (a select, a date, a number, a switch). `imported`: `{ import_id }`.
   * `assigned`, `reassigned`, `unassigned`: `{ batch_id, owner_id, previous_owner_id }`
   * — ids, which the panel resolves to names where the caller may list the team.
   */
  data: JsonObject;
  actor: { id: string; source: ActorSource; name: string | null } | null;
  createdAt: string;
}
