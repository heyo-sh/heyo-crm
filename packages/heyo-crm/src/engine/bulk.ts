import { permits } from "../access/permissions";
import { CrmError } from "../errors";
import { createId, createOrderedId } from "../ids";
import { activeFields, ownerField } from "../models/store";
import { and, eq, inList, ne, or, orderBy, restrict } from "../query";
import type { Actor } from "../types/actor";
import type { DatabaseAdapter, SqlStatement } from "../types/database";
import type { JsonObject, JsonValue } from "../types/json";
import type { ModelDefinition } from "../types/models";
import type {
  BulkInput,
  BulkResult,
  RecordListOptions,
  RecordWriteOptions,
} from "../types/records";
import type { Where } from "../types/query";
import { allocationStatements, requestHash, type AllocationPlan } from "./allocations";
import { auditRow, auditTable } from "./audit";
import type { Records } from "./records";
import { asObject } from "./rows";
import {
  eventPrefix,
  eventStatement,
  recordsTable,
  translateRecordError,
  updateRecordStatements,
} from "./statements";
import { timelineStatement, updatePayload } from "./timeline";

/** How many records one call archives or restores. The rest is `remaining`. */
const bulkLimit = 1000;

/**
 * How many records one call changes. Fewer than an archive: each record
 * is a write of its own — its guard, its row, its typed values, a timeline
 * line with its own before and after, an event — where an archive is one
 * set-based UPDATE.
 */
const updateLimit = 100;

export interface BulkDependencies {
  database(): Promise<DatabaseAdapter>;
  records: Records;
  now?: () => Date;
}

/**
 * Bulk archive, restore and change, in one batch.
 *
 * Selecting the page and selecting everything that matches are different, and
 * the second is the backend's job. This is where: the same `where()` the list
 * screen used selects the candidate ids on the server, the action's own
 * precondition narrows them (archive only what is not archived, restore only
 * what is, change only what does not already have the values), the first
 * batch of them is changed and the count beyond is reported back. Each call
 * is one `batch()`: the row changes, one timeline line and one outbox event
 * per record, and the audit line, or none of it.
 *
 * On named ids the rule is stricter still: every id has to be a record of
 * this model the caller may see, or nothing is written. A salesperson who
 * mixes a colleague's id into a selection is refused whole.
 */
export class BulkOperations {
  private readonly now: () => Date;

  constructor(private readonly dependencies: BulkDependencies) {
    this.now = dependencies.now ?? (() => new Date());
  }

  async run(
    actor: Actor,
    model: ModelDefinition,
    input: BulkInput,
    options: RecordWriteOptions,
  ): Promise<BulkResult> {
    const action = input.action;
    if (action !== "archive" && action !== "restore" && action !== "update") {
      throw CrmError.validation('"action" has to be archive, restore or update.');
    }
    if (model.archivedAt !== null) {
      throw new CrmError(`${model.plural} is archived; restore the model to write to it.`, {
        status: 409,
        code: "model_archived",
      });
    }
    if (action === "update") return this.update(actor, model, input, options);

    const records = this.dependencies.records;
    const adapter = await this.dependencies.database();
    const now = this.now();

    const permission = `${model.system ? "clients" : "records"}:archive`;
    if (!permits(actor, permission)) throw CrmError.forbidden(`This action needs "${permission}".`);

    // Archive works on the live rows and restore on the archived ones; a
    // query that said otherwise would select nothing, and a caller who
    // asked to restore "the active ones" should get what they can see.
    const scope = await this.scope(
      adapter,
      actor,
      model,
      input,
      action === "restore" ? "only" : "exclude",
    );
    if (scope === null) return { affected: 0, remaining: 0 };

    const where = and(
      scope.where,
      records.access(actor, model, "all"),
      action === "archive" ? eq("archived_at", null) : ne("archived_at", null),
    );
    const [candidates, [count]] = await adapter.transaction((tx) =>
      Promise.all([
        adapter.query(tx, {
          table: recordsTable,
          select: ["id"],
          where,
          orderBy: [orderBy("created_at", "asc"), orderBy("id", "asc")],
          limit: bulkLimit,
        }),
        adapter.query(tx, { table: recordsTable, where, count: true }),
      ]),
    );
    const ids = candidates.map((row) => String(row.id));
    const total = Number(count?.count ?? 0);
    if (ids.length === 0) return { affected: 0, remaining: 0 };

    const details: JsonObject = { model: model.slug, action, scope: scope.kind, count: ids.length };
    const statements: SqlStatement[] = [
      ...this.statements(adapter, actor, model, action, ids, options, now),
      this.audit(adapter, actor, model, action, details, now),
    ];
    try {
      await adapter.batch(statements);
    } catch (error) {
      throw translateRecordError(error, model);
    }
    return { affected: ids.length, remaining: Math.max(0, total - ids.length) };
  }

  /**
   * The same fields set on every record in the scope.
   *
   * The patch is read once, the way a record's own `PATCH` reads it
   * (`Records.bulkPatch`); then each record is written as that `PATCH`
   * would write it — only the fields whose value it does not already have,
   * under a guard on the version it was read at, with a timeline line that
   * has its own before and after and a `.updated` event naming what
   * changed. A record that already has every value is not a candidate at
   * all, which is also what lets a caller loop on `remaining` over "all
   * matching" without being handed the same records again.
   *
   * The owner field is an allocation, as it is on one record: the records
   * are grouped by the owner they had, and each group is one batch in the
   * history — "allocated from the pool", "reassigned from Bartek" —
   * committed in the same `batch()` as the field changes.
   */
  private async update(
    actor: Actor,
    model: ModelDefinition,
    input: BulkInput,
    options: RecordWriteOptions,
  ): Promise<BulkResult> {
    const records = this.dependencies.records;
    const raw = input.data;
    if (raw === undefined || typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw CrmError.validation('"data" has to be an object of the fields to change.');
    }
    const { patch, owner } = await records.bulkPatch(actor, model, raw, options);
    const names = Object.keys(patch);
    if (names.length === 0 && owner === undefined) {
      throw CrmError.validation('Name at least one field to change in "data".');
    }

    const adapter = await this.dependencies.database();
    const scope = await this.scope(adapter, actor, model, input, "exclude");
    if (scope === null) return { affected: 0, remaining: 0 };

    const where = and(
      scope.where,
      records.access(actor, model, "exclude"),
      eq("archived_at", null),
      or(
        ...names.map((name) => differsFrom(`data.${name}`, patch[name] ?? null)),
        ...(owner === undefined ? [] : [differsFrom("owner_id", owner)]),
      ),
    );
    const [rows, [count]] = await adapter.transaction((tx) =>
      Promise.all([
        adapter.query(tx, {
          table: recordsTable,
          select: ["id", "data", "owner_id", "version"],
          where,
          orderBy: [orderBy("created_at", "asc"), orderBy("id", "asc")],
          limit: updateLimit,
        }),
        adapter.query(tx, { table: recordsTable, where, count: true }),
      ]),
    );
    const remaining = Math.max(0, Number(count?.count ?? 0) - rows.length);
    if (rows.length === 0) return { affected: 0, remaining: 0 };

    const now = this.now();
    const fields = activeFields(model);
    const prefix = eventPrefix(model);
    const statements: SqlStatement[] = [];
    // Previous owner → the records moving away from them.
    const moves = new Map<string | null, string[]>();
    let affected = 0;
    for (const row of rows) {
      const id = String(row.id);
      const before = asObject(row.data);
      const changes: JsonObject = {};
      for (const name of names) {
        const value = patch[name] ?? null;
        if (JSON.stringify(before[name] ?? null) !== JSON.stringify(value)) changes[name] = value;
      }
      const from = typeof row.owner_id === "string" ? row.owner_id : null;
      const moving = owner !== undefined && owner !== from;
      const changed = Object.keys(changes);
      if (changed.length === 0 && !moving) continue;
      affected += 1;
      if (changed.length > 0) {
        statements.push(
          ...updateRecordStatements(adapter, model, {
            id,
            version: Number(row.version ?? 1),
            before,
            patch: changes,
            now,
          }),
          timelineStatement(
            adapter,
            id,
            "updated",
            { ...updatePayload(fields, before, { ...before, ...changes }, changed), bulk: true },
            actor,
            now,
          ),
          eventStatement(
            adapter,
            actor,
            model,
            `${prefix}.updated`,
            { id, model: model.slug, changed },
            id,
            now,
          ),
        );
      }
      if (moving) moves.set(from, [...(moves.get(from) ?? []), id]);
    }
    if (affected === 0) return { affected: 0, remaining };

    // After every field change: those guard on the version each row was
    // read at, and an allocation bumps it.
    for (const [from, ids] of moves) {
      statements.push(...(await this.move(adapter, actor, model, ids, from, owner ?? null, now)));
    }
    const ownerName = ownerField(model)?.name ?? "owner_id";
    statements.push(
      this.audit(
        adapter,
        actor,
        model,
        "update",
        {
          model: model.slug,
          action: "update",
          scope: scope.kind,
          count: affected,
          fields: [...names, ...(owner === undefined ? [] : [ownerName])],
        },
        now,
      ),
    );
    try {
      await adapter.batch(statements);
    } catch (error) {
      const translated = translateRecordError(error, model);
      if (translated instanceof CrmError && translated.code === "version_conflict") {
        throw new CrmError(
          `${model.plural} in this selection changed while the change ran. Nothing was changed; run it again.`,
          { status: 409, code: "version_conflict", cause: error },
        );
      }
      throw translated;
    }
    return { affected, remaining };
  }

  /**
   * What the call is about: named ids, checked whole, or the list query
   * against the live rows (`exclude`) or the archived ones (`only`).
   * `null` for an empty list of ids, which is nothing to do.
   */
  private async scope(
    adapter: DatabaseAdapter,
    actor: Actor,
    model: ModelDefinition,
    input: BulkInput,
    archived: "exclude" | "only",
  ): Promise<{ where: Where; kind: "ids" | "all" } | null> {
    const records = this.dependencies.records;
    if (input.ids !== undefined) {
      const ids = [...new Set(input.ids.map(String))];
      if (ids.length === 0) return null;
      if (ids.length > bulkLimit)
        throw CrmError.validation(
          `At most ${bulkLimit} records per call; run it again for the rest.`,
        );
      const visible = await adapter.transaction((tx) =>
        adapter.query(tx, {
          table: recordsTable,
          select: ["id"],
          where: restrict(inList("id", ids), records.access(actor, model, "all")) as Where,
        }),
      );
      if (visible.length !== ids.length) {
        throw CrmError.notFound(
          `${ids.length - visible.length} of the ${ids.length} records do not exist or are not yours. Nothing was changed.`,
        );
      }
      return { where: inList("id", ids), kind: "ids" };
    }
    if (input.all !== undefined) {
      const query: RecordListOptions = { ...input.all, archived };
      return {
        where: restrict(
          records.where(actor, model, query),
          records.access(actor, model, query.archived),
        ) as Where,
        kind: "all",
      };
    }
    throw CrmError.validation('Name the records: "ids" or "all".');
  }

  /**
   * One group of records leaving one owner, as one allocation: the same
   * statements the Allocate dialog and a record's owner field commit, under
   * the same rule — every record still the owner's it was read as, or the
   * batch's CHECK rolls the whole call back.
   */
  private async move(
    adapter: DatabaseAdapter,
    actor: Actor,
    model: ModelDefinition,
    ids: string[],
    from: string | null,
    to: string | null,
    now: Date,
  ): Promise<SqlStatement[]> {
    const plan: AllocationPlan = {
      model,
      kind: from === null ? "assign" : to === null ? "release" : "reassign",
      to,
      from,
      ids,
      requested: ids.length,
      scope: {},
      candidates: and(
        inList("id", ids),
        eq("model_id", model.id),
        eq("archived_at", null),
        eq("owner_id", from),
      ),
      key: null,
    };
    return allocationStatements(
      adapter,
      actor,
      plan,
      createOrderedId("alb"),
      createId("idm"),
      await requestHash(plan),
      now,
    );
  }

  private audit(
    adapter: DatabaseAdapter,
    actor: Actor,
    model: ModelDefinition,
    action: BulkInput["action"],
    details: JsonObject,
    now: Date,
  ): SqlStatement {
    return adapter.compile({
      kind: "insert",
      table: auditTable,
      returning: false,
      values: auditRow(
        {
          action: `records.bulk.${action}`,
          actor,
          subjectType: model.system ? "client" : "record",
          details,
        },
        now,
      ),
    });
  }

  private statements(
    adapter: DatabaseAdapter,
    actor: Actor,
    model: ModelDefinition,
    action: BulkInput["action"],
    ids: string[],
    options: RecordWriteOptions,
    now: Date,
  ): SqlStatement[] {
    const prefix = model.system ? "client" : "record";
    const archive = action === "archive";
    return [
      // Raw rather than compiled: the version is bumped in place (a form
      // open on one of these rows has to be refused on save, and the
      // compiled update cannot say "version + 1"), and the ids are one
      // JSON parameter, so a thousand of them never meet D1's limit.
      {
        sql: `UPDATE "records" SET "archived_at" = ?, "updated_at" = ?, "version" = "version" + 1 WHERE "id" IN (SELECT value FROM json_each(?)) AND "archived_at" IS ${archive ? "" : "NOT "}NULL`,
        values: [archive ? now.getTime() : null, now.getTime(), JSON.stringify(ids)],
      },
      ...ids.flatMap((id) => [
        timelineStatement(
          adapter,
          id,
          archive ? "archived" : "restored",
          { source: options.source, bulk: true },
          actor,
          now,
        ),
        eventStatement(
          adapter,
          actor,
          model,
          `${prefix}.${archive ? "archived" : "restored"}`,
          { id, model: model.slug, source: options.source },
          id,
          now,
        ),
      ]),
    ];
  }
}

/**
 * "This record does not already have this value", as a condition the
 * database evaluates: a JSON path compared by the shape of the value, a
 * missing value counted as different from any value but null, and a list
 * — a multi-select, a relation to many — compared as its JSON text.
 */
function differsFrom(path: string, value: JsonValue): Where {
  if (value === null) return ne(path, null);
  const compared = typeof value === "object" ? JSON.stringify(value) : value;
  return or(ne(path, compared), eq(path, null));
}
