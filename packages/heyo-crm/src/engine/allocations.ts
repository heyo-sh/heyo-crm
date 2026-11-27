import { permits } from "../access/permissions";
import { hashToken } from "../auth/crypto";
import { CrmError } from "../errors";
import { createId, createOrderedId } from "../ids";
import { clientsSlug } from "../models/clients";
import { loadModel, requireModel } from "../models/store";
import { and, eq, inList, inQuery, or, orderBy, restrict } from "../query";
import type { Actor } from "../types/actor";
import type {
  AllocationBatch,
  AllocationInput,
  AllocationItem,
  AllocationKind,
  AllocationListOptions,
  AllocationPreview,
  AllocationResult,
  AllocationScope,
  AllocationUser,
  CrmAllocations,
} from "../types/allocations";
import type { DatabaseAdapter, SqlStatement } from "../types/database";
import type { JsonObject } from "../types/json";
import type { ModelDefinition } from "../types/models";
import type { Row, Tx, Where } from "../types/query";
import type { RecordFilter } from "../types/records";
import { auditRow, auditTable } from "./audit";
import { toIso } from "./rows";
import { boundedInteger } from "./paging";
import type { Records } from "./records";
import { recordsTable } from "./statements";

const allocationBatchesTable = "allocation_batches";
const allocationItemsTable = "allocation_items";

/** The most one batch moves. Larger pools are several batches. */
export const allocationLimit = 1000;

const kinds: readonly AllocationKind[] = ["assign", "reassign", "release"];

export interface AllocationsDependencies {
  database(): Promise<DatabaseAdapter>;
  records: Records;
  now?: () => Date;
}

/**
 * Allocation: exactly N clients to one salesperson, or none.
 *
 * No counterpart in Heyo CMS, and the one place the CRM leaves the
 * adapter's query AST on purpose. The rule is "exactly N or nothing", and
 * on D1 the only transaction is `batch()`, so the whole
 * operation is one batch of statements that *must all succeed*, written
 * so that the two ways it can be wrong are both SQL errors:
 *
 * 1. `UPDATE records SET owner_id = :to, allocation_batch_id = :batch WHERE
 *    id IN (SELECT id FROM records WHERE <eligible> ORDER BY created_at, id
 *    LIMIT :n)`. The candidates are chosen and the eligibility (`owner_id
 *    IS NULL`, or `= :from`) is checked in the same statement, so a
 *    competing batch — D1 serialises writes — cannot be handed the same
 *    rows. Nothing is selected in JavaScript first.
 * 2. `INSERT INTO allocation_batches (…, assigned, …) SELECT …, COUNT(*),
 *    … FROM records WHERE allocation_batch_id = :batch`, under the
 *    constraint `CHECK (assigned = requested)`. Eighty tagged rows for a
 *    hundred asked → the CHECK fails → the UPDATE is undone → 409, and
 *    the pool is exactly as it was.
 * 3. The items, one timeline line per record, one outbox event per record
 *    (`client.assigned`, `.reassigned`, `.unassigned`) and the audit line,
 *    all as `INSERT … SELECT … FROM records WHERE allocation_batch_id =
 *    :batch`, in the same batch. Committed together or not at all.
 *
 * The idempotency key is a UNIQUE column on the batch: the same key again
 * breaks the index, the batch is undone, and the handler answers with the
 * batch the first call made — or a conflict when the request differs.
 * Named ids go through the same path with `id IN (SELECT value FROM
 * json_each(?))`, so a thousand of them never meet D1's parameter limit.
 */
export class AllocationService implements CrmAllocations {
  private readonly now: () => Date;

  constructor(private readonly dependencies: AllocationsDependencies) {
    this.now = dependencies.now ?? (() => new Date());
  }

  // -------------------------------------------------------------------------
  // Preview and run
  // -------------------------------------------------------------------------

  async preview(actor: Actor, input: AllocationInput): Promise<AllocationPreview> {
    this.requireWriter(actor);
    const adapter = await this.dependencies.database();
    const plan = await this.plan(adapter, actor, input);
    const [[count], people] = await adapter.transaction((tx) =>
      Promise.all([
        adapter.query(tx, { table: recordsTable, where: plan.candidates, count: true }),
        this.users(adapter, tx, [plan.to, plan.from]),
      ]),
    );
    return {
      available: Number(count?.count ?? 0),
      requested: plan.requested,
      limit: allocationLimit,
      to: plan.to === null ? null : (people.get(plan.to) ?? null),
      from: plan.from === null ? null : (people.get(plan.from) ?? null),
    };
  }

  async run(actor: Actor, input: AllocationInput): Promise<AllocationResult> {
    this.requireWriter(actor);
    const adapter = await this.dependencies.database();
    const plan = await this.plan(adapter, actor, input);
    const hash = await requestHash(plan);
    const key = plan.key ?? createId("idm");

    // The fast path for a retry: the batch is already there. The UNIQUE
    // index below is what settles two requests that arrive together.
    if (plan.key !== null) {
      const existing = await this.byKey(adapter, plan.key);
      if (existing) return this.replay(adapter, existing, hash);
    }

    await adapter.transaction((tx) => this.assertPeople(adapter, tx, plan));

    const now = this.now();
    // Ordered, not random, inside a millisecond: the history lists batches
    // by `created_at, id`, and two made back to back have to read in order.
    const batchId = createOrderedId("alb");
    const statements = allocationStatements(adapter, actor, plan, batchId, key, hash, now);
    try {
      await adapter.batch(statements);
    } catch (error) {
      const translated = await this.translate(adapter, error, plan, hash);
      // The other request with this key won: its batch is the answer.
      if (translated instanceof Replayed) return translated.result;
      throw translated;
    }

    const batch = await this.get(actor, batchId);
    if (!batch) throw new Error("The batch was written but cannot be read back.");
    return { batch, replayed: false };
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  async list(
    actor: Actor,
    options: AllocationListOptions = {},
  ): Promise<{ batches: AllocationBatch[]; total: number }> {
    this.requireReader(actor);
    const adapter = await this.dependencies.database();
    const limit = boundedInteger(options.limit ?? 50, 1, 200, "limit");
    const offset = boundedInteger(options.offset ?? 0, 0, 1_000_000, "offset");
    return adapter.transaction(async (tx) => {
      const conditions: Where[] = [];
      if (options.model !== undefined) {
        const model = await loadModel(adapter, tx, options.model);
        if (!model) return { batches: [], total: 0 };
        conditions.push(eq("model_id", model.id));
      }
      if (options.user !== undefined) {
        conditions.push(or(eq("to_user_id", options.user), eq("from_user_id", options.user)));
      }
      if (options.record !== undefined) {
        conditions.push(
          inQuery("id", {
            table: allocationItemsTable,
            select: ["batch_id"],
            where: eq("record_id", options.record),
          }),
        );
      }
      const where = conditions.length === 0 ? undefined : and(...conditions);
      const [rows, [count]] = await Promise.all([
        adapter.query(tx, {
          table: allocationBatchesTable,
          ...(where ? { where } : {}),
          orderBy: [orderBy("created_at", "desc"), orderBy("id", "desc")],
          limit,
          offset,
        }),
        adapter.query(tx, {
          table: allocationBatchesTable,
          ...(where ? { where } : {}),
          count: true,
        }),
      ]);
      return { batches: await this.describe(adapter, tx, rows), total: Number(count?.count ?? 0) };
    });
  }

  async get(actor: Actor, id: string): Promise<AllocationBatch | null> {
    this.requireReader(actor);
    const adapter = await this.dependencies.database();
    return adapter.transaction(async (tx) => {
      const [row] = await adapter.query(tx, {
        table: allocationBatchesTable,
        where: eq("id", id),
        limit: 1,
      });
      if (!row) return null;
      const [batch] = await this.describe(adapter, tx, [row]);
      if (!batch) return null;
      const items = await adapter.query(tx, {
        table: allocationItemsTable,
        where: eq("batch_id", id),
        orderBy: [orderBy("record_id", "asc")],
        limit: allocationLimit,
      });
      return { ...batch, items: items.map(toItem) };
    });
  }

  // -------------------------------------------------------------------------
  // The plan: the request, checked, with its candidate filter
  // -------------------------------------------------------------------------

  private async plan(
    adapter: DatabaseAdapter,
    actor: Actor,
    input: AllocationInput,
  ): Promise<AllocationPlan> {
    const kind = input.kind;
    if (!kinds.includes(kind))
      throw CrmError.validation('"kind" has to be assign, reassign or release.');

    const model = await adapter.transaction((tx) =>
      requireModel(adapter, tx, input.model ?? clientsSlug),
    );
    if (model.archivedAt !== null) {
      throw new CrmError(`${model.plural} is archived; restore the model first.`, {
        status: 409,
        code: "model_archived",
      });
    }

    const to = userId(input.to, "to");
    const from = userId(input.from, "from");
    if (kind === "release" && to !== null)
      throw CrmError.validation(
        '"to" does not apply to a release: the records go back to the pool.',
      );
    if (kind !== "release" && to === null) throw CrmError.validation('"to" names the recipient.');
    if (kind === "assign" && from !== null)
      throw CrmError.validation(
        '"from" does not apply to an assignment: the records come from the pool. Use reassign to move them from somebody.',
      );
    if (kind !== "assign" && from === null)
      throw CrmError.validation('"from" names the current owner.');
    if (kind === "reassign" && to === from)
      throw CrmError.validation('"to" and "from" are the same person.');

    if (input.ids !== undefined && input.count !== undefined) {
      throw CrmError.validation(
        'Name the records with "ids" or ask for a "count" from the scope, not both.',
      );
    }
    if (input.ids !== undefined && input.scope !== undefined) {
      throw CrmError.validation('"scope" does not apply when "ids" are named.');
    }

    let ids: string[] | null = null;
    let requested: number;
    if (input.ids !== undefined) {
      if (
        !Array.isArray(input.ids) ||
        !input.ids.every((id) => typeof id === "string" && id.length > 0)
      ) {
        throw CrmError.validation('"ids" has to be an array of record ids.');
      }
      ids = [...new Set(input.ids)];
      if (ids.length === 0) throw CrmError.validation('"ids" names no record.');
      if (ids.length > allocationLimit)
        throw CrmError.validation(
          `At most ${allocationLimit} records per batch; split the selection.`,
        );
      requested = ids.length;
    } else {
      requested = count(input.count);
    }

    const scope = this.scope(input.scope);
    // The eligibility rule is the kind's, never the caller's: the pool, or
    // exactly this person's. A scope that said `owner` was refused above.
    const eligible = and(
      eq("model_id", model.id),
      eq("archived_at", null),
      kind === "assign" ? eq("owner_id", null) : eq("owner_id", String(from)),
    );
    // The caller's selection, narrowed by the rule — `restrict()`, so the
    // scope can shrink the set and never widen it past the pool or the
    // named owner. The same builder the table used, so "from this result"
    // is this result.
    const asked =
      ids === null ? this.dependencies.records.where(actor, model, scope) : inList("id", ids);
    const candidates = restrict(asked, eligible) as Where;

    const key = idempotencyKey(input.idempotencyKey);
    return { model, kind, to, from, ids, requested, scope, candidates, key };
  }

  /** The caller's scope, with the two keys the operation owns refused. */
  private scope(raw: AllocationInput["scope"]): AllocationScope {
    if (raw === undefined || raw === null) return {};
    if (typeof raw !== "object" || Array.isArray(raw))
      throw CrmError.validation('"scope" has to be an object of table query parameters.');
    const scope: AllocationScope = {};
    for (const [name, value] of Object.entries(raw)) {
      if (value === undefined || value === null) continue;
      switch (name) {
        case "search":
          if (String(value).trim().length > 0) scope.search = String(value);
          break;
        case "import":
          if (String(value).trim().length > 0) scope.import = String(value).trim();
          break;
        case "view":
          if (value !== "to-contact" && value !== "registered")
            throw CrmError.validation('"scope.view" has to be to-contact or registered.');
          scope.view = value;
          break;
        case "filter":
          scope.filter = filters(value);
          break;
        case "owner":
        case "archived":
          throw CrmError.validation(
            `"scope.${name}" is decided by the operation: assign takes from the pool, reassign and release take from "from", and archived records are never candidates.`,
          );
        default:
          throw CrmError.validation(`"scope.${name}" is not a table parameter.`);
      }
    }
    return scope;
  }

  // -------------------------------------------------------------------------
  // The batch
  // -------------------------------------------------------------------------

  /**
   * A failed batch, as the answer it means. Nothing was written, whichever
   * statement failed; the message says which rule and, for a short pool,
   * how many there are now.
   */
  private async translate(
    adapter: DatabaseAdapter,
    error: unknown,
    plan: AllocationPlan,
    hash: string,
  ): Promise<unknown> {
    const message = error instanceof Error ? error.message : String(error);
    if (
      /CHECK constraint failed: (chk_allocation_batches_assigned|allocation_batches)/.test(message)
    ) {
      const [count] = await adapter.transaction((tx) =>
        adapter.query(tx, { table: recordsTable, where: plan.candidates, count: true }),
      );
      const available = Number(count?.count ?? 0);
      const noun = plan.model.plural.toLowerCase();
      const sentence =
        plan.ids !== null
          ? `${plan.requested - available} of the ${plan.requested} selected ${noun} ${plan.requested - available === 1 ? "is" : "are"} no longer ${plan.kind === "assign" ? "in the pool" : `${plan.from === null ? "theirs" : "this person's"}`} or ${plan.requested - available === 1 ? "is" : "are"} archived. Nothing was changed.`
          : `Only ${available} of the ${plan.requested} ${noun} asked for ${available === 1 ? "is" : "are"} ${plan.kind === "assign" ? "in the pool" : "theirs"} right now; the set changed since it was counted. Nothing was changed.`;
      return new CrmError(sentence, {
        status: 409,
        code: "allocation_short",
        details: { requested: plan.requested, available },
        cause: error,
      });
    }
    if (/UNIQUE constraint failed: users\.id/.test(message)) {
      return new CrmError("The recipient is no longer an active account. Nothing was changed.", {
        status: 409,
        code: "recipient_inactive",
        cause: error,
      });
    }
    if (
      /uniq_allocation_batches_idempotency_key|allocation_batches\.idempotency_key/.test(message) &&
      plan.key !== null
    ) {
      const existing = await this.byKey(adapter, plan.key);
      if (existing) {
        try {
          return new Replayed(await this.replay(adapter, existing, hash));
        } catch (conflict) {
          return conflict;
        }
      }
    }
    return error;
  }

  private async replay(
    adapter: DatabaseAdapter,
    row: Row,
    hash: string,
  ): Promise<AllocationResult> {
    if (String(row.request_hash) !== hash) {
      throw new CrmError(
        "This idempotency key was already used for a different request. Use a new key.",
        { status: 409, code: "idempotency_conflict", details: { batchId: String(row.id) } },
      );
    }
    const batch = await adapter.transaction(async (tx) => {
      const [described] = await this.describe(adapter, tx, [row]);
      const items = await adapter.query(tx, {
        table: allocationItemsTable,
        where: eq("batch_id", String(row.id)),
        orderBy: [orderBy("record_id", "asc")],
        limit: allocationLimit,
      });
      return described ? { ...described, items: items.map(toItem) } : null;
    });
    if (!batch) throw new Error("The batch exists but cannot be read back.");
    return { batch, replayed: true };
  }

  // -------------------------------------------------------------------------
  // Plumbing
  // -------------------------------------------------------------------------

  /**
   * Allocation is a session's: an API key that could hand a hundred
   * clients to somebody is a key that can hand a competitor's export to
   * one salesperson. The permission is the role's; the source is checked
   * here as well so the rule holds for the local API, not only for HTTP.
   */
  private requireWriter(actor: Actor): void {
    if (!permits(actor, "allocations:create"))
      throw CrmError.forbidden('This action needs "allocations:create".');
    if (actor.source !== "session")
      throw CrmError.forbidden(
        "Allocation needs a signed-in administrator; an API key cannot do this.",
      );
  }

  private requireReader(actor: Actor): void {
    if (!permits(actor, "allocations:read"))
      throw CrmError.forbidden('This action needs "allocations:read".');
  }

  /**
   * The people named exist and the recipient is active, said before the
   * batch so the answer can be a sentence; the guard inside the batch is
   * what makes it hold under a deactivation that lands in between. `from`
   * may be deactivated — releasing a leaver's book is the point.
   */
  private async assertPeople(
    adapter: DatabaseAdapter,
    tx: Tx,
    plan: AllocationPlan,
  ): Promise<void> {
    const ids = [plan.to, plan.from].filter((id): id is string => id !== null);
    const rows = await adapter.query(tx, {
      table: "users",
      select: ["id", "status", "role"],
      where: inList("id", ids),
    });
    const byId = new Map(rows.map((row) => [String(row.id), row]));
    if (plan.to !== null) {
      const to = byId.get(plan.to);
      if (!to)
        throw CrmError.validation('"to" is not a user.', { fields: { to: "is not a user" } });
      if (to.status !== "active")
        throw new CrmError("The recipient is not an active account.", {
          status: 409,
          code: "recipient_inactive",
        });
    }
    if (plan.from !== null && !byId.has(plan.from)) {
      throw CrmError.validation('"from" is not a user.', { fields: { from: "is not a user" } });
    }
  }

  private async byKey(adapter: DatabaseAdapter, key: string): Promise<Row | null> {
    const [row] = await adapter.transaction((tx) =>
      adapter.query(tx, {
        table: allocationBatchesTable,
        where: eq("idempotency_key", key),
        limit: 1,
      }),
    );
    return row ?? null;
  }

  private async users(
    adapter: DatabaseAdapter,
    tx: Tx,
    ids: (string | null | undefined)[],
  ): Promise<Map<string, AllocationUser>> {
    const wanted = [...new Set(ids.filter((id): id is string => typeof id === "string"))];
    if (wanted.length === 0) return new Map();
    const rows = await adapter.query(tx, {
      table: "users",
      select: ["id", "name", "email"],
      where: inList("id", wanted),
    });
    return new Map(
      rows.map((row) => [
        String(row.id),
        {
          id: String(row.id),
          name: typeof row.name === "string" ? row.name : null,
          email: typeof row.email === "string" ? row.email : null,
        },
      ]),
    );
  }

  /** Rows as the API answers them, people resolved to a name and an email. */
  private async describe(
    adapter: DatabaseAdapter,
    tx: Tx,
    rows: Row[],
  ): Promise<AllocationBatch[]> {
    if (rows.length === 0) return [];
    const modelIds = [...new Set(rows.map((row) => String(row.model_id)))];
    const models = await adapter.query(tx, {
      table: "models",
      select: ["id", "slug"],
      where: inList("id", modelIds),
    });
    const slugs = new Map(models.map((row) => [String(row.id), String(row.slug)]));
    const people = await this.users(
      adapter,
      tx,
      rows.flatMap(
        (row) => [row.to_user_id, row.from_user_id, row.created_by] as (string | null)[],
      ),
    );
    const person = (id: unknown): AllocationUser | null =>
      typeof id === "string" ? (people.get(id) ?? { id, name: null, email: null }) : null;
    return rows.map((row) => ({
      id: String(row.id),
      model: slugs.get(String(row.model_id)) ?? String(row.model_id),
      modelId: String(row.model_id),
      kind: String(row.kind) as AllocationKind,
      to: person(row.to_user_id),
      from: person(row.from_user_id),
      requested: Number(row.requested ?? 0),
      assigned: Number(row.assigned ?? 0),
      scope:
        typeof row.scope === "object" && row.scope !== null && !Array.isArray(row.scope)
          ? (row.scope as JsonObject)
          : {},
      idempotencyKey: String(row.idempotency_key),
      createdBy: person(row.created_by),
      createdAt: toIso(row.created_at) ?? new Date(0).toISOString(),
    }));
  }
}

/**
 * The batch itself, as statements: the recipient's guard, the tagging
 * UPDATE, the batch row under its CHECK, the items, a timeline line and an
 * outbox event per record, and the audit line.
 *
 * A function of the plan rather than a method, because there are two
 * callers: `run()` here, and a record's owner field changed in a form,
 * which `engine/records.ts` writes as a batch of one in the same
 * `batch()` as the rest of the record's changes. One builder is what makes
 * "the owner field" and "allocate one client" the same operation, with the
 * same history and the same webhook, rather than two that agree today.
 */
export function allocationStatements(
  adapter: DatabaseAdapter,
  actor: Actor,
  plan: AllocationPlan,
  batchId: string,
  key: string,
  hash: string,
  now: Date,
): SqlStatement[] {
  const { model, kind, to, from } = plan;
  const statements: SqlStatement[] = [];

  // The recipient has to be active *at commit*, not at preview. The
  // guard is the same trick as `versionGuard`: re-insert the user's own
  // row if and only if they are not active — a duplicate primary key,
  // which fails the batch — and do nothing otherwise.
  if (to !== null) {
    statements.push({
      sql: `INSERT INTO "users" SELECT * FROM "users" WHERE "id" = ? AND "status" <> 'active'`,
      values: [to],
    });
  }

  // 1. Tag the candidates. The selection — ordered, limited, under the
  //    eligibility rule — is the subquery, so it is evaluated inside the
  //    same statement that changes the rows. A thousand named ids arrive
  //    as one JSON parameter: the compiler expands long lists with
  //    `json_each` (D1 allows 100 parameters per statement).
  const select = adapter.compile({
    table: recordsTable,
    select: ["id"],
    where: plan.candidates,
    orderBy: [orderBy("created_at", "asc"), orderBy("id", "asc")],
    limit: plan.requested,
  });
  statements.push({
    sql: `UPDATE "records" SET "owner_id" = ?, "allocation_batch_id" = ?, "updated_at" = ?, "version" = "version" + 1 WHERE "id" IN (${select.sql})`,
    values: [to, batchId, now.getTime(), ...(select.values ?? [])],
  });

  // 2. The batch, with `assigned` counted from what was tagged. The CHECK
  //    on the table is what turns "fewer than asked" into a rollback.
  const scope: JsonObject =
    plan.ids === null
      ? { kind: "query", count: plan.requested, ...scopeJson(plan.scope) }
      : { kind: "ids" };
  statements.push({
    sql: `INSERT INTO "allocation_batches" ("id", "model_id", "kind", "to_user_id", "from_user_id", "requested", "assigned", "scope", "idempotency_key", "request_hash", "created_by", "created_at") SELECT ?, ?, ?, ?, ?, ?, COUNT(*), ?, ?, ?, ?, ? FROM "records" WHERE "allocation_batch_id" = ?`,
    values: [
      batchId,
      model.id,
      kind,
      to,
      from,
      plan.requested,
      JSON.stringify(scope),
      key,
      hash,
      actor.id,
      now.getTime(),
      batchId,
    ],
  });

  // 3. The items, the timeline lines and the outbox events, one per
  //    tagged record. Ids are made in SQL — the batch has no way to hand
  //    the tagged ids back to JavaScript between statements — with the
  //    same time prefix `createId()` uses, so they sort with the rest.
  const tag = now.getTime().toString(36).padStart(9, "0");
  statements.push({
    sql: `INSERT INTO "allocation_items" ("batch_id", "record_id", "previous_owner_id") SELECT ?, "id", ? FROM "records" WHERE "allocation_batch_id" = ?`,
    values: [batchId, from, batchId],
  });
  const line = kind === "assign" ? "assigned" : kind === "reassign" ? "reassigned" : "unassigned";
  statements.push({
    sql: `INSERT INTO "timeline" ("id", "record_id", "type", "data", "actor", "created_at") SELECT 'tml_' || ? || lower(hex(randomblob(4))), "id", ?, ?, ?, ? FROM "records" WHERE "allocation_batch_id" = ?`,
    values: [
      tag,
      line,
      JSON.stringify({ batch_id: batchId, owner_id: to, previous_owner_id: from }),
      JSON.stringify({ id: actor.id, source: actor.source }),
      now.getTime(),
      batchId,
    ],
  });
  const prefix = model.system ? "client" : "record";
  statements.push({
    sql: `INSERT INTO "outbox" ("id", "event_id", "type", "payload", "previous", "actor", "subject_type", "subject_id", "status", "attempts", "available_at", "processed_at", "error", "created_at") SELECT 'obx_' || ? || lower(hex(randomblob(4))), 'evt_' || ? || lower(hex(randomblob(4))), ?, json_object('id', "id", 'model', ?, 'owner_id', ?, 'previous_owner_id', ?, 'batch_id', ?), json_object('owner_id', ?), ?, ?, "id", 'pending', 0, ?, NULL, NULL, ? FROM "records" WHERE "allocation_batch_id" = ?`,
    values: [
      tag,
      tag,
      `${prefix}.${line}`,
      model.slug,
      to,
      from,
      batchId,
      from,
      JSON.stringify({ id: actor.id, source: actor.source }),
      prefix,
      now.getTime(),
      now.getTime(),
      batchId,
    ],
  });

  // 4. Who did it. Ids and counts; never a record's data.
  statements.push(
    adapter.compile({
      kind: "insert",
      table: auditTable,
      returning: false,
      values: auditRow(
        {
          action: `allocation.${kind}`,
          actor,
          subjectType: "allocation",
          subjectId: batchId,
          details: { model: model.slug, kind, to, from, requested: plan.requested, scope },
        },
        now,
      ),
    }),
  );
  return statements;
}

/**
 * A replay found while translating a failed batch: not an error, but it
 * travels the error path back to `run()`, which is why it is a class that
 * can be told apart from one.
 */
class Replayed {
  constructor(readonly result: AllocationResult) {}
}

/** An allocation, checked: who, from whom, which records, how many. */
export interface AllocationPlan {
  model: ModelDefinition;
  kind: AllocationKind;
  to: string | null;
  from: string | null;
  ids: string[] | null;
  requested: number;
  scope: AllocationScope;
  candidates: Where;
  key: string | null;
}

function toItem(row: Row): AllocationItem {
  return {
    recordId: String(row.record_id),
    previousOwnerId: typeof row.previous_owner_id === "string" ? row.previous_owner_id : null,
  };
}

/**
 * What a key is compared against on a retry: the request, canonically,
 * without the key itself and without the actor — the same request from a
 * second administrator with the same key is the same batch.
 */
export function requestHash(plan: AllocationPlan): Promise<string> {
  return hashToken(
    JSON.stringify({
      model: plan.model.id,
      kind: plan.kind,
      to: plan.to,
      from: plan.from,
      requested: plan.requested,
      ids: plan.ids === null ? null : [...plan.ids].sort(),
      scope: scopeJson(plan.scope),
    }),
  );
}

function scopeJson(scope: AllocationScope): JsonObject {
  const json: JsonObject = {};
  if (scope.import !== undefined) json.import = scope.import;
  if (scope.view !== undefined) json.view = scope.view;
  if (scope.search !== undefined) json.search = scope.search;
  if (scope.filter !== undefined && scope.filter.length > 0) {
    json.filter = scope.filter.map((entry) => ({
      field: entry.field,
      op: entry.op,
      ...(entry.value === undefined ? {} : { value: entry.value }),
    }));
  }
  return json;
}

function filters(value: unknown): RecordFilter[] {
  let list: unknown = value;
  if (typeof value === "string") {
    try {
      list = JSON.parse(value);
    } catch {
      throw CrmError.validation('"scope.filter" has to be a JSON array of { field, op, value }.');
    }
  }
  if (!Array.isArray(list)) throw CrmError.validation('"scope.filter" has to be an array.');
  if (list.length > 20)
    throw CrmError.validation('"scope.filter" cannot carry more than 20 conditions.');
  return list.map((entry) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry))
      throw CrmError.validation('"scope.filter" entries have to be objects.');
    const condition = entry as JsonObject;
    if (typeof condition.field !== "string" || typeof condition.op !== "string")
      throw CrmError.validation('"scope.filter" entries need a "field" and an "op".');
    return {
      field: condition.field,
      op: condition.op as RecordFilter["op"],
      ...(condition.value === undefined ? {} : { value: condition.value }),
    };
  });
}

function userId(value: unknown, name: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw CrmError.validation(`"${name}" has to be a user id.`);
  return value;
}

function count(value: unknown): number {
  if (value === undefined)
    throw CrmError.validation('Say how many: "count" (1–1000), or name the records with "ids".');
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > allocationLimit
  ) {
    throw CrmError.validation(`"count" has to be a whole number from 1 to ${allocationLimit}.`);
  }
  return value;
}

function idempotencyKey(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 200) {
    throw CrmError.validation('"idempotencyKey" has to be a string of up to 200 characters.');
  }
  return value;
}
