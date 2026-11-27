import { permits } from "../access/permissions";
import { CrmError } from "../errors";
import { and, eq, gte, inList, like, not, or, orderBy } from "../query";
import type {
  ActivityEntry,
  ActivityListOptions,
  ActivityPage,
  CrmActivity,
} from "../types/activity";
import type { Actor, ActorSource } from "../types/actor";
import type { DatabaseAdapter } from "../types/database";
import type { Row, Where } from "../types/query";
import { auditTable } from "./audit";
import { asObject, toIso } from "./rows";
import { boundedInteger } from "./paging";

export interface ActivityDependencies {
  database(): Promise<DatabaseAdapter>;
}

/** An action prefix: lowercase words and dots, so it is never a pattern. */
const prefixFormat = /^[a-z][a-z_.-]*$/;

/**
 * The audit trail, read (`crm.activity`).
 *
 * The rows are written inside the writes that caused them — by the auth
 * service, the schema service, imports, allocations and the bulk
 * actions — and until now nothing read them except the sign-in throttle.
 * The CMS panel answers "who changed this" on its dashboard and in a
 * Settings tab from the same kind of table, and so does this one now.
 *
 * Administrative: `activity:read` is not in the sales role, because the
 * trail names every account and every allocation, not just your own.
 * People are resolved to a name and an address in one extra read for the
 * page; an actor that was removed since stays an id.
 */
export class ActivityService implements CrmActivity {
  constructor(private readonly dependencies: ActivityDependencies) {}

  async list(actor: Actor, options: ActivityListOptions = {}): Promise<ActivityPage> {
    if (!permits(actor, "activity:read"))
      throw CrmError.forbidden('This action needs "activity:read".');
    const limit = boundedInteger(options.limit ?? 50, 1, 200, "limit");
    const offset = boundedInteger(options.offset ?? 0, 0, 1_000_000, "offset");
    const only = prefixes(options.only, "only");
    const exclude = prefixes(options.exclude, "exclude");
    const by = actorId(options.actor);
    const since = moment(options.since);

    const conditions: Where[] = [];
    if (only.length > 0) conditions.push(or(...only.map((prefix) => like("action", `${prefix}%`))));
    for (const prefix of exclude) conditions.push(not(like("action", `${prefix}%`)));
    if (by !== undefined) conditions.push(eq("actor_id", by));
    if (since !== undefined) conditions.push(gte("created_at", since));
    const where = conditions.length === 0 ? {} : { where: and(...conditions) };

    const adapter = await this.dependencies.database();
    return adapter.transaction(async (tx) => {
      const [rows, [count]] = await Promise.all([
        adapter.query(tx, {
          table: auditTable,
          ...where,
          orderBy: [orderBy("created_at", "desc"), orderBy("id", "desc")],
          limit,
          offset,
        }),
        adapter.query(tx, { table: auditTable, ...where, count: true }),
      ]);

      // Sessions are people; an API key is named by the key's own row.
      const userIds = [
        ...new Set(
          rows
            .filter((row) => row.actor_source === "session" && typeof row.actor_id === "string")
            .map((row) => String(row.actor_id)),
        ),
      ];
      const keyIds = [
        ...new Set(
          rows
            .filter((row) => row.actor_source === "api-key" && typeof row.actor_id === "string")
            .map((row) => String(row.actor_id)),
        ),
      ];
      const [users, keys] = await Promise.all([
        userIds.length > 0
          ? adapter.query(tx, {
              table: "users",
              select: ["id", "name", "email"],
              where: inList("id", userIds),
            })
          : Promise.resolve([] as Row[]),
        keyIds.length > 0
          ? adapter.query(tx, {
              table: "api_keys",
              select: ["id", "name"],
              where: inList("id", keyIds),
            })
          : Promise.resolve([] as Row[]),
      ]);
      const people = new Map(users.map((row) => [String(row.id), row]));
      const named = new Map(keys.map((row) => [String(row.id), row]));

      return {
        entries: rows.map((row) => toEntry(row, people, named)),
        total: Number(count?.count ?? 0),
      };
    });
  }
}

function toEntry(row: Row, people: Map<string, Row>, keys: Map<string, Row>): ActivityEntry {
  const id = typeof row.actor_id === "string" ? row.actor_id : null;
  const source = (
    typeof row.actor_source === "string" ? row.actor_source : null
  ) as ActorSource | null;
  const person = id ? people.get(id) : undefined;
  const key = id ? keys.get(id) : undefined;
  const details = row.details === null || row.details === undefined ? null : asObject(row.details);
  return {
    id: String(row.id),
    action: String(row.action),
    actor: id
      ? {
          id,
          source,
          name: text(person?.name) ?? text(key?.name),
          email: text(person?.email),
        }
      : null,
    subjectType: text(row.subject_type),
    subjectId: text(row.subject_id),
    details,
    createdAt: toIso(row.created_at) ?? new Date(0).toISOString(),
  };
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function prefixes(values: string[] | undefined, name: string): string[] {
  const list = (values ?? []).map((value) => value.trim()).filter((value) => value.length > 0);
  if (list.length > 10) throw CrmError.validation(`"${name}" takes at most ten prefixes.`);
  for (const value of list) {
    if (!prefixFormat.test(value))
      throw CrmError.validation(
        `"${name}" takes action prefixes such as "auth." or "allocation.".`,
        { fields: { [name]: "not an action prefix" } },
      );
  }
  return list;
}

/** An id, compared for equality: a parameter, never a pattern. */
function actorId(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const id = value.trim();
  if (id.length === 0) return undefined;
  if (id.length > 128)
    throw CrmError.validation('"actor" takes a user id or an API key id.', {
      fields: { actor: "not an id" },
    });
  return id;
}

function moment(value: Date | undefined): Date | undefined {
  if (value === undefined) return undefined;
  if (Number.isNaN(value.getTime()))
    throw CrmError.validation('"since" has to be a date and time, such as 2026-03-01T00:00:00Z.', {
      fields: { since: "not a date" },
    });
  return value;
}
