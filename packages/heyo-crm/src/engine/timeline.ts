import { createOrderedId } from "../ids";
import { eq, inList, orderBy } from "../query";
import type { Actor } from "../types/actor";
import type { DatabaseAdapter, SqlStatement } from "../types/database";
import type { JsonObject, JsonValue } from "../types/json";
import type { FieldDefinition } from "../types/models";
import type { Row, Tx } from "../types/query";
import type { TimelineEntry, TimelineEntryType } from "../types/timeline";
import { asObject, toIso } from "./rows";

const timelineTable = "timeline";

/**
 * The record's history: what the card shows under the form.
 *
 * Heyo CMS keeps a history per document as versions; the CRM keeps one
 * line per thing that happened — a status moved, a note was changed, an
 * import made the record, an allocation gave it to Anna, the SaaS said it
 * registered — because the question on a client's card is "what happened
 * to this person", not "what did the document look like on Tuesday".
 *
 * A line is a statement inside the batch that caused it, so what is here
 * committed and what is not here did not. `data` is structural: which
 * fields changed and, for the ones whose values are small and not
 * personal, from what to what. The note's text is never copied here.
 */
function timelineRow(
  recordId: string,
  type: TimelineEntryType,
  data: JsonObject,
  actor: Actor | null,
  now: Date,
): Row {
  return {
    id: createOrderedId("tml"),
    record_id: recordId,
    type,
    data,
    actor: actor ? { id: actor.id, source: actor.source } : null,
    created_at: now,
  };
}

export function timelineStatement(
  adapter: DatabaseAdapter,
  recordId: string,
  type: TimelineEntryType,
  data: JsonObject,
  actor: Actor | null,
  now: Date,
): SqlStatement {
  return adapter.compile({
    kind: "insert",
    table: timelineTable,
    returning: false,
    values: timelineRow(recordId, type, data, actor, now),
  });
}

/**
 * The `updated` line's payload for a patch.
 *
 * Every changed field is named. The ones whose values are a choice, a day,
 * a number or a switch also carry before and after — "status: new →
 * in-contact" is the line a salesperson reads the card for. Text, notes,
 * emails and phones are named only: their values are the record's, and a
 * history that copied every note would be a second place to delete them.
 */
export function updatePayload(
  fields: FieldDefinition[],
  before: JsonObject,
  after: JsonObject,
  changed: string[],
): JsonObject {
  const changes: JsonObject = {};
  for (const name of changed) {
    const field = fields.find((candidate) => candidate.name === name);
    if (!field || !tracked.has(field.type)) continue;
    const from = (before[name] as JsonValue | undefined) ?? null;
    const to = (after[name] as JsonValue | undefined) ?? null;
    if (JSON.stringify(from) === JSON.stringify(to)) continue;
    changes[name] = { from, to };
  }
  return {
    changed,
    ...(Object.keys(changes).length === 0 ? {} : { changes }),
  };
}

const tracked = new Set(["select", "date", "datetime", "number", "boolean"]);

/** The record's lines, newest first, with the actors' names resolved. */
export async function loadTimeline(
  adapter: DatabaseAdapter,
  tx: Tx,
  recordId: string,
  limit: number,
): Promise<TimelineEntry[]> {
  const rows = await adapter.query(tx, {
    table: timelineTable,
    where: eq("record_id", recordId),
    orderBy: [orderBy("created_at", "desc"), orderBy("id", "desc")],
    limit,
  });
  const actorIds = [
    ...new Set(
      rows
        .map((row) => asObject(row.actor).id)
        .filter((id): id is string => typeof id === "string"),
    ),
  ];
  const names = new Map<string, string | null>();
  if (actorIds.length > 0) {
    const users = await adapter.query(tx, {
      table: "users",
      select: ["id", "name", "email"],
      where: inList("id", actorIds),
    });
    for (const user of users) {
      names.set(
        String(user.id),
        typeof user.name === "string" && user.name.length > 0 ? user.name : String(user.email),
      );
    }
  }
  return rows.map((row) => {
    const actor = asObject(row.actor);
    return {
      id: String(row.id),
      type: String(row.type),
      data: asObject(row.data),
      actor:
        typeof actor.id === "string"
          ? {
              id: actor.id,
              source: actor.source === "api-key" ? "api-key" : "session",
              name: names.get(actor.id) ?? null,
            }
          : null,
      createdAt: toIso(row.created_at) ?? new Date(0).toISOString(),
    };
  });
}
