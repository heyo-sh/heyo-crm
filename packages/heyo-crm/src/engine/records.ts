import { mayAssignOwners, permits } from "../access/permissions";
import { CrmError } from "../errors";
import { FieldValueError, fieldType, isOwnerField, relationIds } from "../fields";
import { createId, createOrderedId } from "../ids";
import { lifecycles } from "../models/clients";
import { permissionResource } from "../models/describe";
import { systemRecordKeys } from "../models/names";
import { activeFields, loadModel, ownerField } from "../models/store";
import { and, eq, gte, inList, inQuery, like, lte, ne, or, orderBy, restrict } from "../query";
import type { Actor } from "../types/actor";
import type { DatabaseAdapter, SqlStatement } from "../types/database";
import type { JsonObject, JsonValue } from "../types/json";
import type { FieldDefinition, ModelDefinition } from "../types/models";
import type { Comparator, Row, Tx, Where } from "../types/query";
import type {
  BulkInput,
  BulkResult,
  CrmRecords,
  PublicRecord,
  RecordCreateInput,
  RecordFilter,
  RecordListOptions,
  RecordPage,
  RecordUpdateInput,
  RecordWriteOptions,
  RelatedRecord,
} from "../types/records";
import type { TimelineEntry } from "../types/timeline";
import { allocationStatements, requestHash, type AllocationPlan } from "./allocations";
import { BulkOperations } from "./bulk";
import { asObject, toIso } from "./rows";
import { boundedInteger } from "./paging";
import {
  eventPrefix,
  eventStatement,
  importRowsTable,
  insertRecordStatements,
  recordRelationsTable,
  recordValuesTable,
  recordsTable,
  translateRecordError,
  updateRecordStatements,
  versionGuard,
} from "./statements";
import { loadTimeline, timelineStatement, updatePayload } from "./timeline";

export { versionGuard } from "./statements";

/**
 * Records: every row of every model, read and written by one engine.
 *
 * This is the CRM's `engine/documents.ts`. Three things are decided here
 * and nowhere else:
 *
 * **Row-level access.** A `sales` actor's every query — list, count, get,
 * the relation lookups, the search behind ⌘K — carries `owner_id = me AND
 * archived_at IS NULL`, attached with `restrict()` so a filter from outside
 * can narrow it but never widen it. A record that is not theirs answers
 * 404, exactly like one that never existed, and a count never includes it.
 * An administrator may widen one salesperson's reach to every live record
 * (`scope: all`); the archive stays out of it either way.
 *
 * **The owner is a field.** A model's owner field (a team member field
 * marked `owner`) is read and written like any other, but its value lives
 * in `owner_id`. Changing it is an allocation of one record — the batch,
 * the history line, the `client.reassigned` webhook — written by the
 * allocation's own statement builder inside the record's batch.
 *
 * **Validation from the registry.** Values are parsed by the field type the
 * row in `fields` names, so a model created from a form validates the same
 * way the built-in one does, and the same way the import and the API will.
 *
 * **Atomic writes through `batch()`.** The record, its typed values, its
 * relations and the outbox row are one batch. On D1 that is the only
 * transaction there is, and it is also how a stale save is refused: the
 * batch opens with a statement that *fails* when the version moved, so the
 * rest never runs (see `versionGuard`).
 */
export interface RecordsDependencies {
  database(): Promise<DatabaseAdapter>;
  now?: () => Date;
}

export type WriteOptions = RecordWriteOptions;
export type CreateInput = RecordCreateInput;
export type UpdateInput = RecordUpdateInput;

export class Records implements CrmRecords {
  private readonly now: () => Date;
  private bulkOperations: BulkOperations | undefined;

  constructor(private readonly dependencies: RecordsDependencies) {
    this.now = dependencies.now ?? (() => new Date());
  }

  /** Archive, restore, list membership — on ids or on everything matching. See `engine/bulk.ts`. */
  bulk(
    actor: Actor,
    model: ModelDefinition,
    input: BulkInput,
    options: WriteOptions,
  ): Promise<BulkResult> {
    this.bulkOperations ??= new BulkOperations({
      database: () => this.dependencies.database(),
      records: this,
      now: this.now,
    });
    return this.bulkOperations.run(actor, model, input, options);
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  async list(
    actor: Actor,
    model: ModelDefinition,
    options: RecordListOptions = {},
  ): Promise<RecordPage> {
    this.require(actor, model, "read");
    const adapter = await this.dependencies.database();
    const limit = boundedInteger(options.limit ?? 25, 1, 200, "limit");
    const offset = boundedInteger(options.offset ?? 0, 0, 1_000_000, "offset");
    const where = restrict(
      this.where(actor, model, options),
      this.access(actor, model, options.archived),
    );
    const sort = this.sort(model, options.sort);

    const [rows, count] = await adapter.transaction((tx) =>
      Promise.all([
        adapter.query(tx, {
          table: recordsTable,
          ...(where ? { where } : {}),
          orderBy: sort,
          limit: limit + 1,
          offset,
        }),
        options.count
          ? adapter.query(tx, { table: recordsTable, ...(where ? { where } : {}), count: true })
          : Promise.resolve([] as Row[]),
      ]),
    );
    const page = rows.slice(0, limit);
    const [owners, related] = await adapter.transaction((tx) =>
      Promise.all([this.owners(adapter, tx, page), this.related(adapter, tx, actor, model, page)]),
    );
    return {
      records: page.map((row) => publicRecord(model, row, owners)),
      related,
      limit,
      offset,
      total: options.count ? Number(count[0]?.count ?? 0) : null,
      hasNextPage: rows.length > limit,
    };
  }

  async get(
    actor: Actor,
    model: ModelDefinition,
    id: string,
  ): Promise<{
    record: PublicRecord;
    related: Record<string, RelatedRecord>;
  } | null> {
    this.require(actor, model, "read");
    const adapter = await this.dependencies.database();
    return adapter.transaction(async (tx) => {
      const row = await this.row(adapter, tx, actor, model, id, "all");
      if (!row) return null;
      const [owners, related] = await Promise.all([
        this.owners(adapter, tx, [row]),
        this.related(adapter, tx, actor, model, [row]),
      ]);
      return { record: publicRecord(model, row, owners), related };
    });
  }

  /**
   * The record's history, under the same rule as the record: a caller who
   * cannot see the record gets `null`, which the route turns into the same
   * 404 a made-up id gets, so the timeline is never the side door to a
   * colleague's client.
   */
  async timeline(
    actor: Actor,
    model: ModelDefinition,
    id: string,
    options: { limit?: number } = {},
  ): Promise<TimelineEntry[] | null> {
    if (!permits(actor, "timeline:read"))
      throw CrmError.forbidden('This action needs "timeline:read".');
    this.require(actor, model, "read");
    const limit = boundedInteger(options.limit ?? 100, 1, 500, "limit");
    const adapter = await this.dependencies.database();
    return adapter.transaction(async (tx) => {
      const row = await this.row(adapter, tx, actor, model, id, "all");
      if (!row) return null;
      return loadTimeline(adapter, tx, id, limit);
    });
  }

  // -------------------------------------------------------------------------
  // Writes
  // -------------------------------------------------------------------------

  async create(
    actor: Actor,
    model: ModelDefinition,
    input: CreateInput,
    options: WriteOptions,
  ): Promise<PublicRecord> {
    this.require(actor, model, "create");
    if (model.archivedAt !== null) throw archivedModel(model);
    assertRevision(model, input.schemaRevision);
    const adapter = await this.dependencies.database();

    const externalId = this.externalIdFor(actor, input.externalId, options);
    const { data, errors, owner } = parseData(model, input.data, { partial: false });
    if (Object.keys(errors).length > 0) throw invalid(errors);
    // The owner arrives as the owner field in `data` (what a form sends)
    // or as `owner_id` beside it (what the API has always taken). Both is
    // fine when they agree.
    if (owner !== undefined && input.ownerId !== undefined && owner !== input.ownerId) {
      throw CrmError.validation('"owner_id" is given twice, with two different values.', {
        fields: { owner_id: "is given twice" },
      });
    }
    const asked = owner !== undefined ? owner : input.ownerId;

    const ownerId = await adapter.transaction(async (tx) => {
      const resolved =
        asked === undefined || asked === null ? asked : await this.memberId(adapter, tx, asked);
      const chosen = this.ownerForCreate(actor, resolved, options);
      await this.assertOwnerExists(adapter, tx, chosen);
      await this.assertMembers(adapter, tx, model, data, null);
      await this.assertUnique(adapter, tx, model, data, null);
      await this.assertRelations(adapter, tx, actor, model, data);
      return chosen;
    });

    const now = this.now();
    const id = createId("rec");
    // An administrator who names an owner on a new record is allocating
    // it: the record is written to the pool and moved by the allocation's
    // own statements in the same batch, so the history, the audit line and
    // the `client.assigned` webhook are the ones the Allocate dialog would
    // have produced — the SaaS hears who looks after a client however the
    // client came to have somebody. A salesperson's own record is simply
    // theirs (nothing was allocated), and the engine's trusted code writes
    // what it is given.
    const allocates = ownerId !== null && actor.role !== "sales" && !options.trusted;
    const statements: SqlStatement[] = [
      ...insertRecordStatements(adapter, model, {
        id,
        data,
        ownerId: allocates ? null : ownerId,
        externalId: externalId ?? null,
        source: options.source,
        now,
      }),
      timelineStatement(adapter, id, "created", { source: options.source }, actor, now),
      eventStatement(
        adapter,
        actor,
        model,
        `${eventPrefix(model)}.created`,
        { id, model: model.slug, owner_id: ownerId },
        id,
        now,
      ),
    ];
    if (allocates) {
      // A millisecond later, so the history reads "created", then "allocated".
      statements.push(
        ...(await this.moveStatements(
          adapter,
          actor,
          model,
          id,
          { from: null, to: ownerId },
          new Date(now.getTime() + 1),
        )),
      );
    }
    await this.run(adapter, statements, model);

    const created = await adapter.transaction((tx) =>
      this.row(adapter, tx, actor, model, id, "all"),
    );
    if (!created) throw new Error("The record was written but cannot be read back.");
    const owners = await adapter.transaction((tx) => this.owners(adapter, tx, [created]));
    return publicRecord(model, created, owners);
  }

  async update(
    actor: Actor,
    model: ModelDefinition,
    id: string,
    input: UpdateInput,
    options: WriteOptions,
  ): Promise<PublicRecord> {
    this.require(actor, model, "update");
    if (model.archivedAt !== null) throw archivedModel(model);
    assertRevision(model, input.schemaRevision);
    const adapter = await this.dependencies.database();

    const current = await adapter.transaction((tx) =>
      this.row(adapter, tx, actor, model, id, "all"),
    );
    if (!current) throw CrmError.notFound("No such record.");
    if (current.archived_at !== null && current.archived_at !== undefined) {
      throw new CrmError("The record is archived; restore it before editing.", {
        status: 409,
        code: "archived",
      });
    }
    const version = Number(current.version ?? 1);
    if (input.version !== undefined && input.version !== version) {
      throw versionConflict(version);
    }

    const { data: patch, errors, owner } = parseData(model, input.data, { partial: true });
    if (Object.keys(errors).length > 0) throw invalid(errors);
    const externalId =
      input.externalId === undefined
        ? undefined
        : this.externalIdFor(actor, input.externalId, options);
    const changed = Object.keys(patch);
    const before = asObject(current.data);

    const move = await adapter.transaction(async (tx) => {
      const to =
        owner === undefined || owner === null ? owner : await this.memberId(adapter, tx, owner);
      const from = typeof current.owner_id === "string" ? current.owner_id : null;
      await this.assertMembers(adapter, tx, model, patch, before);
      await this.assertUnique(adapter, tx, model, patch, id);
      await this.assertRelations(adapter, tx, actor, model, patch);
      if (to === undefined || to === from) return null;
      this.assertMayMove(actor, model, options);
      await this.assertOwnerExists(adapter, tx, to);
      return { from, to };
    });

    if (changed.length === 0 && externalId === undefined && move === null) {
      const owners = await adapter.transaction((tx) => this.owners(adapter, tx, [current]));
      return publicRecord(model, current, owners);
    }
    // After the checks: a team member named by email is an id by now.
    const merged: JsonObject = { ...before, ...patch };

    const now = this.now();
    const statements: SqlStatement[] = [];
    if (changed.length > 0 || externalId !== undefined) {
      statements.push(
        ...updateRecordStatements(adapter, model, {
          id,
          version,
          before,
          patch,
          ...(externalId === undefined ? {} : { externalId }),
          now,
        }),
      );
      const changedNames = [...changed, ...(externalId === undefined ? [] : ["external_id"])];
      statements.push(
        timelineStatement(
          adapter,
          id,
          "updated",
          updatePayload(activeFields(model), before, merged, changedNames),
          actor,
          now,
        ),
      );
      statements.push(
        eventStatement(
          adapter,
          actor,
          model,
          `${eventPrefix(model)}.updated`,
          { id, model: model.slug, changed: changedNames },
          id,
          now,
        ),
      );
    } else {
      // Only the owner moves. The version the form was loaded from still
      // has to be the record's: a card that is behind is told so rather
      // than moving a client it is showing out of date.
      statements.push(versionGuard(id, version));
    }
    if (move !== null) {
      statements.push(...(await this.moveStatements(adapter, actor, model, id, move, now)));
    }
    await this.run(adapter, statements, model);

    const updated = await adapter.transaction((tx) =>
      this.row(adapter, tx, actor, model, id, "all"),
    );
    if (!updated) throw new Error("The record was written but cannot be read back.");
    const owners = await adapter.transaction((tx) => this.owners(adapter, tx, [updated]));
    return publicRecord(model, updated, owners);
  }

  /**
   * One patch for many records, read and checked the way `update` reads a
   * record's: through the registry, unknown keys refused, a required field
   * not emptied, team members and relation targets resolved under this
   * actor's access, the owner field an administrator's session's alone.
   *
   * What only one record can be checked against is not here, because the
   * bulk change (`engine/bulk.ts`) asks it per row: the values each record
   * already has, and its version. A unique field is refused outright — one
   * value on many records is a duplicate by definition — unless the patch
   * empties it.
   */
  async bulkPatch(
    actor: Actor,
    model: ModelDefinition,
    raw: JsonObject,
    options: WriteOptions,
  ): Promise<{ patch: JsonObject; owner: string | null | undefined }> {
    this.require(actor, model, "update");
    const { data: patch, errors, owner } = parseData(model, raw, { partial: true });
    for (const field of activeFields(model)) {
      if (field.unique && field.name in patch && patch[field.name] !== null) {
        errors[field.name] = "is unique; it is changed on one record at a time";
      }
    }
    if (Object.keys(errors).length > 0) throw invalid(errors);
    const adapter = await this.dependencies.database();
    const to = await adapter.transaction(async (tx) => {
      await this.assertMembers(adapter, tx, model, patch, null);
      await this.assertRelations(adapter, tx, actor, model, patch);
      if (owner === undefined || owner === null) return owner;
      return this.memberId(adapter, tx, owner);
    });
    if (to !== undefined) {
      this.assertMayMove(actor, model, options);
      await adapter.transaction((tx) => this.assertOwnerExists(adapter, tx, to));
    }
    return { patch, owner: to };
  }

  async archive(
    actor: Actor,
    model: ModelDefinition,
    id: string,
    options: WriteOptions,
  ): Promise<PublicRecord> {
    return this.flag(actor, model, id, options, true);
  }

  async restore(
    actor: Actor,
    model: ModelDefinition,
    id: string,
    options: WriteOptions,
  ): Promise<PublicRecord> {
    return this.flag(actor, model, id, options, false);
  }

  /**
   * Deletes an archived record for good, with its values, its links and
   * its timeline. An import row that produced it
   * keeps its result with the record id blanked, so a redelivered batch
   * never makes the record again.
   *
   * A record other records point to stays: a used relation target is
   * blocked until the relation is removed, and a dangling id in
   * somebody's `data` would be exactly the hidden breakage that rule
   * exists to prevent.
   */
  async remove(
    actor: Actor,
    model: ModelDefinition,
    id: string,
    options: WriteOptions,
  ): Promise<void> {
    this.require(actor, model, "delete");
    const adapter = await this.dependencies.database();
    const row = await adapter.transaction((tx) => this.row(adapter, tx, actor, model, id, "all"));
    if (!row) throw CrmError.notFound("No such record.");
    if (row.archived_at === null || row.archived_at === undefined) {
      throw new CrmError("Archive the record first; deleting for good is for archived records.", {
        status: 409,
        code: "not_archived",
      });
    }
    const [inbound] = await adapter.transaction((tx) =>
      adapter.query(tx, { table: recordRelationsTable, where: eq("target_id", id), count: true }),
    );
    const links = Number(inbound?.count ?? 0);
    if (links > 0) {
      throw CrmError.conflict(
        `${links} record${links === 1 ? " still links" : "s still link"} to this one. Remove those relations first.`,
        { links },
      );
    }
    const now = this.now();
    await this.run(
      adapter,
      [
        adapter.compile({ kind: "delete", table: recordValuesTable, where: eq("record_id", id) }),
        adapter.compile({
          kind: "delete",
          table: recordRelationsTable,
          where: eq("record_id", id),
        }),
        adapter.compile({ kind: "delete", table: "timeline", where: eq("record_id", id) }),
        adapter.compile({
          kind: "update",
          table: importRowsTable,
          where: eq("record_id", id),
          set: { record_id: null },
          returning: false,
        }),
        // The integration's copies of the person: the SaaS's events
        // carried the address, the webhook deliveries carried the name and
        // the address in their bodies. The events go; the deliveries keep
        // their status, attempt and the receiver's answer and lose the body.
        adapter.compile({ kind: "delete", table: "events", where: eq("record_id", id) }),
        adapter.compile({
          kind: "update",
          table: "webhook_deliveries",
          where: eq("subject_id", id),
          set: { request_body: null },
          returning: false,
        }),
        adapter.compile({ kind: "delete", table: recordsTable, where: eq("id", id) }),
        eventStatement(
          adapter,
          actor,
          model,
          `${eventPrefix(model)}.purged`,
          { id, model: model.slug, source: options.source },
          id,
          now,
        ),
      ],
      model,
    );
  }

  // -------------------------------------------------------------------------
  // Access
  // -------------------------------------------------------------------------

  /**
   * The filter every query of this actor carries.
   *
   * `undefined` is an administrator: every row, archived ones included
   * when asked. A salesperson sees their own, unarchived rows — or every
   * unarchived row, when an administrator gave them `scope: all`. An API
   * key sees unarchived rows — the SaaS's view of the book is the live one.
   */
  access(
    actor: Actor,
    model: ModelDefinition,
    archived: RecordListOptions["archived"] = "exclude",
  ): Where | undefined {
    const own = and(eq("model_id", model.id));
    if (actor.role === "sales") {
      if (actor.scope === "all") return and(own, eq("archived_at", null));
      return and(own, eq("owner_id", actor.id), eq("archived_at", null));
    }
    if (actor.role !== "admin") return and(own, eq("archived_at", null));
    if (archived === "all") return own;
    if (archived === "only") return and(own, ne("archived_at", null));
    return and(own, eq("archived_at", null));
  }

  private require(
    actor: Actor,
    model: ModelDefinition,
    action: "read" | "create" | "update" | "archive" | "delete",
  ): void {
    const permission = `${permissionResource(model)}:${action}`;
    if (!permits(actor, permission)) {
      throw CrmError.forbidden(`This action needs "${permission}".`);
    }
  }

  private async row(
    adapter: DatabaseAdapter,
    tx: Tx,
    actor: Actor,
    model: ModelDefinition,
    id: string,
    archived: RecordListOptions["archived"],
  ): Promise<Row | null> {
    const [row] = await adapter.query(tx, {
      table: recordsTable,
      where: restrict(eq("id", id), this.access(actor, model, archived)) as Where,
      limit: 1,
    });
    return row ?? null;
  }

  /**
   * Who may change the owner field: an administrator's session, or the
   * engine's own trusted code. The same rule as allocation, because it is
   * allocation — of one record.
   */
  private assertMayMove(actor: Actor, model: ModelDefinition, options: WriteOptions): void {
    if (options.trusted) return;
    if (!mayAssignOwners(actor) || actor.source !== "session") {
      const name = ownerField(model)?.name ?? "owner_id";
      throw new CrmError(
        `Only an administrator changes whose ${model.singular.toLowerCase()} this is.`,
        {
          status: 403,
          code: "forbidden",
          details: { fields: { [name]: "is changed by an administrator only" } },
        },
      );
    }
  }

  /**
   * The owner moving on one record, as the allocation of one record: the
   * same statements the Allocate dialog commits — the recipient's guard,
   * the batch under its CHECK, the item, the history line, the webhook
   * event and the audit line — appended to the record's own batch, so the
   * field and the rest of the save are one commit. The candidate rule
   * (`owner_id` still being what this form read) is what turns a
   * concurrent move into a rollback rather than a silent overwrite.
   */
  private async moveStatements(
    adapter: DatabaseAdapter,
    actor: Actor,
    model: ModelDefinition,
    id: string,
    move: { from: string | null; to: string | null },
    now: Date,
  ): Promise<SqlStatement[]> {
    const plan: AllocationPlan = {
      model,
      kind: move.from === null ? "assign" : move.to === null ? "release" : "reassign",
      to: move.to,
      from: move.from,
      ids: [id],
      requested: 1,
      scope: {},
      candidates: and(
        eq("id", id),
        eq("model_id", model.id),
        eq("archived_at", null),
        eq("owner_id", move.from),
      ),
      key: null,
    };
    const batchId = createOrderedId("alb");
    return allocationStatements(
      adapter,
      actor,
      plan,
      batchId,
      createId("idm"),
      await requestHash(plan),
      now,
    );
  }

  /**
   * A team member named by id or by email, as the id. A name that matches
   * nobody comes back as it was given, and the check after it says so.
   */
  private async memberId(adapter: DatabaseAdapter, tx: Tx, value: string): Promise<string> {
    const user = await this.member(adapter, tx, value);
    return user ? String(user.id) : value;
  }

  private async member(adapter: DatabaseAdapter, tx: Tx, value: string): Promise<Row | null> {
    const where = value.includes("@") ? eq("email", value.trim().toLowerCase()) : eq("id", value);
    const [user] = await adapter.query(tx, {
      table: "users",
      select: ["id", "status"],
      where,
      limit: 1,
    });
    return user ?? null;
  }

  /**
   * Every team member field names somebody on the team, by id once it is
   * stored. A person who has since been deactivated may stay where they
   * already were — the record keeps its history — but cannot be chosen
   * anew, the same rule a relation applies to an archived target.
   */
  private async assertMembers(
    adapter: DatabaseAdapter,
    tx: Tx,
    model: ModelDefinition,
    data: JsonObject,
    before: JsonObject | null,
  ): Promise<void> {
    const errors: Record<string, string> = {};
    for (const field of activeFields(model)) {
      if (field.type !== "user" || isOwnerField(field) || !(field.name in data)) continue;
      const value = data[field.name];
      if (typeof value !== "string") continue;
      const user = await this.member(adapter, tx, value);
      if (!user) {
        errors[field.name] = "is not a team member";
        continue;
      }
      const id = String(user.id);
      if (user.status !== "active" && before?.[field.name] !== id) {
        errors[field.name] = "is not an active team member";
        continue;
      }
      data[field.name] = id;
    }
    if (Object.keys(errors).length > 0) throw invalid(errors);
  }

  private ownerForCreate(
    actor: Actor,
    ownerId: string | null | undefined,
    options: WriteOptions,
  ): string | null {
    if (actor.role === "sales") {
      // A salesperson's new client is theirs, whatever the body
      // said. A body that said otherwise is refused, not corrected, so the
      // mistake is visible to whoever made it.
      if (ownerId !== undefined && ownerId !== actor.id) {
        throw CrmError.forbidden(
          'A salesperson\'s records are their own; "owner_id" cannot be set.',
        );
      }
      return actor.id;
    }
    if (actor.source === "api-key" && !options.trusted) {
      if (ownerId !== undefined && ownerId !== null) {
        throw CrmError.forbidden(
          "An API key cannot assign an owner; allocation is done in the panel.",
        );
      }
      return null;
    }
    return ownerId ?? null;
  }

  private externalIdFor(
    actor: Actor,
    externalId: string | null | undefined,
    options: WriteOptions,
  ): string | null | undefined {
    if (externalId === undefined) return undefined;
    if (
      externalId !== null &&
      (typeof externalId !== "string" || externalId.trim().length === 0 || externalId.length > 200)
    ) {
      throw CrmError.validation(
        '"external_id" has to be a non-empty string of up to 200 characters, or null.',
      );
    }
    if (!options.trusted && actor.source !== "api-key") {
      throw CrmError.forbidden(
        '"external_id" is the SaaS\'s: it is set through the API or an import, not from the panel.',
      );
    }
    return externalId === null ? null : externalId.trim();
  }

  private async assertOwnerExists(
    adapter: DatabaseAdapter,
    tx: Tx,
    ownerId: string | null,
  ): Promise<void> {
    if (ownerId === null) return;
    const [user] = await adapter.query(tx, {
      table: "users",
      select: ["id", "status"],
      where: eq("id", ownerId),
      limit: 1,
    });
    if (!user || user.status !== "active") {
      throw CrmError.validation('"owner_id" has to be an active user.', {
        fields: { owner_id: "is not an active user" },
      });
    }
  }

  /**
   * Duplicates, found before the batch so the answer can name the field.
   * The unique index on `record_values` is still what makes the rule hold
   * under two concurrent writes; this is the message, not the guarantee.
   */
  private async assertUnique(
    adapter: DatabaseAdapter,
    tx: Tx,
    model: ModelDefinition,
    data: JsonObject,
    selfId: string | null,
  ): Promise<void> {
    const errors: Record<string, string> = {};
    for (const field of activeFields(model)) {
      if (!field.unique || !(field.name in data)) continue;
      const value = data[field.name];
      if (value === null || value === undefined) continue;
      const [other] = await adapter.query(tx, {
        table: recordValuesTable,
        select: ["record_id"],
        where: and(
          eq("field_id", field.id),
          eq("unique_key", String(value)),
          ...(selfId ? [ne("record_id", selfId)] : []),
        ),
        limit: 1,
      });
      if (other) errors[field.name] = "is already used";
    }
    if (Object.keys(errors).length > 0) {
      throw CrmError.conflict(
        `${Object.keys(errors).length === 1 ? "A value is" : "Some values are"} already used by another record.`,
        { fields: errors },
      );
    }
  }

  /**
   * Every relation target has to exist, be unarchived and be visible to this
   * actor. Relations do not bypass permissions: a salesperson cannot link to a
   * client they cannot see, and therefore never learns that one exists.
   */
  private async assertRelations(
    adapter: DatabaseAdapter,
    tx: Tx,
    actor: Actor,
    model: ModelDefinition,
    data: JsonObject,
  ): Promise<void> {
    const errors: Record<string, string> = {};
    for (const field of activeFields(model)) {
      if (field.type !== "relation" || !(field.name in data)) continue;
      const ids = relationIds(data[field.name]);
      if (ids.length === 0) continue;
      const target = await loadModel(adapter, tx, String(field.options.target));
      if (!target || target.archivedAt !== null) {
        errors[field.name] = "points to a model that no longer exists";
        continue;
      }
      if (!permits(actor, `${permissionResource(target)}:read`)) {
        errors[field.name] = "points to records you may not read";
        continue;
      }
      const found = await adapter.query(tx, {
        table: recordsTable,
        select: ["id"],
        where: restrict(inList("id", ids), this.access(actor, target, "exclude")) as Where,
      });
      if (found.length !== ids.length) {
        errors[field.name] =
          ids.length === 1
            ? "refers to a record that does not exist, is archived, or is not visible to you"
            : "refers to records that do not exist, are archived, or are not visible to you";
      }
    }
    if (Object.keys(errors).length > 0) throw invalid(errors);
  }

  // -------------------------------------------------------------------------
  // Query building
  // -------------------------------------------------------------------------

  /**
   * The caller's filter, without the access rule.
   *
   * Public because a bulk operation is "the same rows a list would show",
   * and the only way to make that true is to build the rows' condition in
   * one place and let both the page and the bulk write restrict it.
   */
  where(actor: Actor, model: ModelDefinition, options: RecordListOptions): Where | undefined {
    const conditions: Where[] = [];
    const fields = activeFields(model);

    if (options.ids && options.ids.length > 0) {
      conditions.push(inList("id", options.ids.slice(0, 200)));
    }
    if (options.import !== undefined) {
      // What one import made or changed, from its row results: a semi-join
      // on `import_rows`, never a copy of ids. Imports are administrative,
      // so a salesperson cannot narrow even their own book by one.
      if (!permits(actor, "imports:read"))
        throw CrmError.forbidden('"import" needs "imports:read".');
      conditions.push(
        inQuery("id", {
          table: importRowsTable,
          select: ["record_id"],
          where: and(eq("import_id", options.import), inList("status", ["created", "updated"])),
        }),
      );
    }
    if (options.batch !== undefined) {
      // The history of a batch is exact — its items — not "the records whose
      // latest batch this is", which a later reassignment would shrink.
      if (!permits(actor, "allocations:read"))
        throw CrmError.forbidden('"batch" needs "allocations:read".');
      conditions.push(
        inQuery("id", {
          table: "allocation_items",
          select: ["record_id"],
          where: eq("batch_id", options.batch),
        }),
      );
    }
    if (options.owner !== undefined) {
      if (options.owner === "me") conditions.push(eq("owner_id", actor.id));
      else if (options.owner === "none") conditions.push(eq("owner_id", null));
      else conditions.push(eq("owner_id", options.owner));
    }
    if (options.search && options.search.trim().length > 0) {
      const pattern = `%${options.search.trim()}%`;
      const searchable = fields.filter((field) =>
        ["text", "textarea", "email", "phone", "url", "select"].includes(field.type),
      );
      const alternatives = [
        ...searchable.map((field) => like(`data.${field.name}`, pattern)),
        like("external_id", pattern),
      ];
      conditions.push(or(...alternatives));
    }
    if (options.view !== undefined) {
      conditions.push(this.view(model, options.view));
    }
    for (const entry of options.filter ?? []) {
      conditions.push(compileFilter(model, fields, entry));
    }
    return conditions.length === 0 ? undefined : and(...conditions);
  }

  /** The saved views of the built-in model, as filters the engine owns. */
  private view(model: ModelDefinition, view: NonNullable<RecordListOptions["view"]>): Where {
    if (!model.system) {
      throw CrmError.validation(`"view" applies to clients only.`);
    }
    const now = this.now();
    if (view === "to-contact") {
      // Today or overdue. The day is compared as text — the field stores
      // `YYYY-MM-DD` — and "today" is UTC's today, which is the honest
      // answer for a Worker that does not know where the salesperson sits.
      return lte("data.next_contact_at", now.toISOString().slice(0, 10));
    }
    return and(
      ne("lifecycle", null),
      ne("lifecycle", lifecycles[0]),
      gte("lifecycle_at", new Date(now.getTime() - 7 * 86_400_000)),
    );
  }

  private sort(model: ModelDefinition, raw: string | undefined) {
    const spec = (raw ?? "-updated_at").trim();
    const direction = spec.startsWith("-") ? "desc" : "asc";
    const name = spec.replace(/^[-+]/, "");
    if (systemSortable.has(name)) {
      return [orderBy(name, direction), orderBy("id", direction)];
    }
    const field = activeFields(model).find((entry) => entry.name === name);
    if (!field || fieldType(field.type).index === null) {
      throw CrmError.validation(`"sort": "${name}" is not a sortable field of this model.`);
    }
    return [orderBy(`data.${field.name}`, direction), orderBy("id", direction)];
  }

  // -------------------------------------------------------------------------
  // Expansion
  // -------------------------------------------------------------------------

  private async owners(
    adapter: DatabaseAdapter,
    tx: Tx,
    rows: Row[],
  ): Promise<Map<string, JsonObject>> {
    const ids = [
      ...new Set(
        rows.map((row) => row.owner_id).filter((id): id is string => typeof id === "string"),
      ),
    ];
    if (ids.length === 0) return new Map();
    const users = await adapter.query(tx, {
      table: "users",
      select: ["id", "name", "email"],
      where: inList("id", ids),
    });
    return new Map(
      users.map((user) => [
        String(user.id),
        {
          id: String(user.id),
          name: (user.name as string | null) ?? null,
          email: String(user.email),
        },
      ]),
    );
  }

  private async related(
    adapter: DatabaseAdapter,
    tx: Tx,
    actor: Actor,
    model: ModelDefinition,
    rows: Row[],
  ): Promise<Record<string, RelatedRecord>> {
    const related: Record<string, RelatedRecord> = await this.people(adapter, tx, model, rows);
    const relations = activeFields(model).filter((field) => field.type === "relation");
    for (const field of relations) {
      const ids = new Set<string>();
      for (const row of rows) {
        for (const id of relationIds(asObject(row.data)[field.name])) ids.add(id);
      }
      if (ids.size === 0) continue;
      const target = await loadModel(adapter, tx, String(field.options.target));
      if (!target || !permits(actor, `${permissionResource(target)}:read`)) continue;
      const targets = await adapter.query(tx, {
        table: recordsTable,
        where: restrict(
          inList("id", [...ids].slice(0, 500)),
          this.access(actor, target, "all"),
        ) as Where,
      });
      for (const row of targets) {
        related[String(row.id)] = {
          id: String(row.id),
          model: target.slug,
          title: titleOf(target, row),
          archived: row.archived_at !== null && row.archived_at !== undefined,
        };
      }
    }
    return related;
  }

  /**
   * The people the page's team member fields name, owner included, by id
   * — the same lookup table as the relation targets, under `model:
   * "users"`, so a form and a table can name a colleague without asking
   * for the team. A deactivated account is `archived`: still named where
   * it already is, no longer offered.
   */
  private async people(
    adapter: DatabaseAdapter,
    tx: Tx,
    model: ModelDefinition,
    rows: Row[],
  ): Promise<Record<string, RelatedRecord>> {
    const fields = activeFields(model).filter((field) => field.type === "user");
    if (fields.length === 0) return {};
    const ids = new Set<string>();
    for (const row of rows) {
      const data = asObject(row.data);
      for (const field of fields) {
        const value = isOwnerField(field) ? row.owner_id : data[field.name];
        if (typeof value === "string") ids.add(value);
      }
    }
    if (ids.size === 0) return {};
    const users = await adapter.query(tx, {
      table: "users",
      select: ["id", "name", "email", "status"],
      where: inList("id", [...ids].slice(0, 500)),
    });
    const people: Record<string, RelatedRecord> = {};
    for (const user of users) {
      const id = String(user.id);
      people[id] = {
        id,
        model: "users",
        title:
          typeof user.name === "string" && user.name.trim() !== "" ? user.name : String(user.email),
        archived: user.status !== "active",
      };
    }
    return people;
  }

  // -------------------------------------------------------------------------
  // Plumbing
  // -------------------------------------------------------------------------

  private async flag(
    actor: Actor,
    model: ModelDefinition,
    id: string,
    options: WriteOptions,
    archive: boolean,
  ): Promise<PublicRecord> {
    this.require(actor, model, "archive");
    const adapter = await this.dependencies.database();
    const row = await adapter.transaction((tx) => this.row(adapter, tx, actor, model, id, "all"));
    if (!row) throw CrmError.notFound("No such record.");
    const isArchived = row.archived_at !== null && row.archived_at !== undefined;
    if (isArchived === archive) {
      const owners = await adapter.transaction((tx) => this.owners(adapter, tx, [row]));
      return publicRecord(model, row, owners);
    }
    const now = this.now();
    await this.run(
      adapter,
      [
        adapter.compile({
          kind: "update",
          table: recordsTable,
          where: eq("id", id),
          set: {
            archived_at: archive ? now : null,
            updated_at: now,
            version: Number(row.version ?? 1) + 1,
          },
          returning: false,
        }),
        timelineStatement(
          adapter,
          id,
          archive ? "archived" : "restored",
          { source: options.source },
          actor,
          now,
        ),
        eventStatement(
          adapter,
          actor,
          model,
          `${eventPrefix(model)}.${archive ? "archived" : "restored"}`,
          { id, model: model.slug, source: options.source },
          id,
          now,
        ),
      ],
      model,
    );
    const after = await adapter.transaction((tx) => this.row(adapter, tx, actor, model, id, "all"));
    const owners = await adapter.transaction((tx) =>
      this.owners(adapter, tx, after ? [after] : []),
    );
    return publicRecord(model, after ?? row, owners);
  }

  private async run(
    adapter: DatabaseAdapter,
    statements: SqlStatement[],
    model: ModelDefinition,
  ): Promise<void> {
    try {
      await adapter.batch(statements);
    } catch (error) {
      throw translateRecordError(error, model);
    }
  }
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/**
 * The body's `data`, read field by field through the registry.
 *
 * `partial` is a PATCH: only the keys present are read, and a key set to
 * null on a required field is an error while an absent one is not. A
 * create reads every active field, applying the default and then the
 * required rule. Unknown keys are refused — a typo in a field name that
 * silently went nowhere would be the worst kind of success.
 *
 * The owner field is read like the others and then taken out of `data`:
 * its value is the record's `owner_id`, returned as `owner` — and only when
 * the body named it, so a create that says nothing about the owner is
 * told apart from one that asks for the pool.
 */
export function parseData(
  model: ModelDefinition,
  raw: JsonObject,
  options: { partial: boolean },
): {
  data: JsonObject;
  errors: Record<string, string>;
  owner?: string | null;
} {
  const fields = activeFields(model);
  const known = new Map(fields.map((field) => [field.name, field]));
  const data: JsonObject = {};
  const errors: Record<string, string> = {};

  for (const key of Object.keys(raw)) {
    if (known.has(key)) continue;
    errors[key] =
      systemRecordKeys.has(key) || (model.system && ["lifecycle", "external_id"].includes(key))
        ? "is a system field; it is not set through data"
        : "is not a field of this model";
  }

  for (const field of fields) {
    const present = Object.prototype.hasOwnProperty.call(raw, field.name);
    if (options.partial && !present) continue;
    let value: JsonValue = present ? (raw[field.name] as JsonValue) : null;
    if (value === undefined) value = null;
    if (isEmpty(value) && !present && field.defaultValue !== undefined) {
      value = field.defaultValue;
    }
    if (isEmpty(value)) {
      if (field.required) errors[field.name] = "is required";
      else data[field.name] = null;
      continue;
    }
    try {
      data[field.name] = fieldType(field.type).parse(value, field.options);
    } catch (error) {
      if (!(error instanceof FieldValueError)) throw error;
      errors[field.name] = error.message;
    }
  }

  const owner = fields.find(isOwnerField);
  if (!owner || !(owner.name in data)) return { data, errors };
  const named = Object.prototype.hasOwnProperty.call(raw, owner.name);
  const value = data[owner.name];
  delete data[owner.name];
  if (!named) return { data, errors };
  return { data, errors, owner: typeof value === "string" ? value : null };
}

function isEmpty(value: JsonValue): boolean {
  return value === null || value === "" || (Array.isArray(value) && value.length === 0);
}

/** A record as the API answers it: the data flat, the system columns beside it. */
export function publicRecord(
  model: ModelDefinition,
  row: Row,
  owners: Map<string, JsonObject>,
): PublicRecord {
  const data = asObject(row.data);
  const record: PublicRecord = { id: String(row.id), model: model.slug };
  for (const field of activeFields(model)) {
    record[field.name] = (data[field.name] as JsonValue | undefined) ?? null;
  }
  const ownerId = typeof row.owner_id === "string" ? row.owner_id : null;
  record.owner_id = ownerId;
  record.owner = ownerId ? (owners.get(ownerId) ?? { id: ownerId, name: null, email: null }) : null;
  record.external_id = typeof row.external_id === "string" ? row.external_id : null;
  if (model.system) {
    record.lifecycle = typeof row.lifecycle === "string" ? row.lifecycle : null;
    record.lifecycle_at = toIso(row.lifecycle_at);
  }
  record.source = typeof row.source === "string" ? row.source : null;
  record.version = Number(row.version ?? 1);
  record.created_at = toIso(row.created_at);
  record.updated_at = toIso(row.updated_at);
  record.archived_at = toIso(row.archived_at);
  return record;
}

function titleOf(model: ModelDefinition, row: Row): string | null {
  if (!model.titleField) return null;
  const value = asObject(row.data)[model.titleField];
  if (typeof value === "string" && value.trim().length > 0) return value;
  if (typeof value === "number") return String(value);
  return null;
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

const systemSortable = new Set([
  "id",
  "created_at",
  "updated_at",
  "archived_at",
  "owner_id",
  "external_id",
  "lifecycle",
  "lifecycle_at",
  "source",
]);

const systemFilterable: Record<string, "text" | "timestamp"> = {
  id: "text",
  owner_id: "text",
  external_id: "text",
  lifecycle: "text",
  source: "text",
  allocation_batch_id: "text",
  created_at: "timestamp",
  updated_at: "timestamp",
  archived_at: "timestamp",
  lifecycle_at: "timestamp",
};

const comparators = new Set<Comparator>([
  "eq",
  "ne",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "nin",
  "like",
  "contains",
  "exists",
]);

/**
 * One `{ field, op, value }` into the AST.
 *
 * Field names are resolved against the model — a system column or an
 * active field — and values are parsed by the field's type, so `"42"`
 * against a number field compares as a number. The filter can therefore
 * only ever name a column the catalog knows and bind a value; whatever it
 * says cannot change the shape of the statement.
 */
function compileFilter(
  model: ModelDefinition,
  fields: FieldDefinition[],
  entry: RecordFilter,
): Where {
  const op = entry.op;
  if (!comparators.has(op)) {
    throw CrmError.validation(`"filter": "${String(op)}" is not an operator.`);
  }
  const name = String(entry.field ?? "");
  const system = systemFilterable[name];
  if (system !== undefined) {
    if (op === "exists")
      return { kind: "compare", path: name, operator: "exists", value: entry.value !== false };
    if (op === "contains")
      throw CrmError.validation(`"filter": "${name}" has no list to contain a value.`);
    const coerce = (value: JsonValue | undefined) =>
      value === null || value === undefined
        ? null
        : system === "timestamp"
          ? new Date(String(value))
          : String(value);
    if (op === "in" || op === "nin") {
      const list = Array.isArray(entry.value) ? entry.value : [entry.value ?? null];
      return { kind: "compare", path: name, operator: op, value: list.map(coerce) };
    }
    if (op === "like") return like(name, `%${String(entry.value ?? "")}%`);
    return { kind: "compare", path: name, operator: op, value: coerce(entry.value) };
  }

  const field = fields.find((candidate) => candidate.name === name);
  if (!field) {
    throw CrmError.validation(`"filter": "${name}" is not a field of ${model.plural}.`);
  }
  const path = `data.${field.name}`;
  const type = fieldType(field.type);
  if (op === "exists")
    return { kind: "compare", path, operator: "exists", value: entry.value !== false };
  if (op === "like") {
    if (type.index !== "text" && field.type !== "textarea") {
      throw CrmError.validation(`"filter": "${name}" is not text; use eq.`);
    }
    return like(path, `%${String(entry.value ?? "")}%`);
  }
  if (op === "contains") {
    if (
      field.type !== "multiselect" &&
      !(field.type === "relation" && field.options.multiple === true)
    ) {
      throw CrmError.validation(`"filter": "${name}" is not a list; use eq.`);
    }
    return { kind: "compare", path, operator: "contains", value: String(entry.value ?? "") };
  }
  const parse = (value: JsonValue | undefined): JsonValue => {
    if (value === null || value === undefined) return null;
    try {
      const parsed = type.parse(value, field.options);
      return Array.isArray(parsed) ? (parsed[0] ?? null) : parsed;
    } catch (error) {
      if (!(error instanceof FieldValueError)) throw error;
      throw CrmError.validation(`"filter": the value for "${name}" ${error.message}.`);
    }
  };
  if (op === "in" || op === "nin") {
    const list = Array.isArray(entry.value) ? entry.value : [entry.value ?? null];
    return { kind: "compare", path, operator: op, value: list.map(parse) };
  }
  return { kind: "compare", path, operator: op, value: parse(entry.value) };
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

function invalid(errors: Record<string, string>): CrmError {
  const names = Object.keys(errors);
  return CrmError.validation(
    names.length === 1
      ? `"${names[0]}" ${errors[names[0] as string]}.`
      : `${names.length} fields are not valid.`,
    { fields: errors },
  );
}

function versionConflict(current: number): CrmError {
  return new CrmError(
    "The record changed since it was loaded. Reload it and apply your change again.",
    {
      status: 409,
      code: "version_conflict",
      details: { version: current },
    },
  );
}

function archivedModel(model: ModelDefinition): CrmError {
  return new CrmError(`${model.plural} is archived; restore the model to write to it.`, {
    status: 409,
    code: "model_archived",
  });
}

function assertRevision(model: ModelDefinition, revision: number | undefined): void {
  if (revision === undefined) return;
  if (!Number.isInteger(revision))
    throw CrmError.validation('"schemaRevision" has to be an integer.');
  if (revision !== model.revision) {
    throw new CrmError(
      `The ${model.singular.toLowerCase()} model changed since this form was loaded (revision ${revision} → ${model.revision}). Reload to get the current fields.`,
      {
        status: 409,
        code: "schema_conflict",
        details: { revision: model.revision },
      },
    );
  }
}
