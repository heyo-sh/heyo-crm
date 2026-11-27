import { permits } from "../access/permissions";
import { CrmError } from "../errors";
import { FieldValueError, fieldType } from "../fields";
import { createId } from "../ids";
import { clientsModelId, clientsSlug, lifecycles } from "../models/clients";
import { activeFields, requireModel } from "../models/store";
import { and, eq, orderBy, restrict } from "../query";
import type { Actor } from "../types/actor";
import type { ResolvedCrmConfig } from "../types/config";
import type { DatabaseAdapter, SqlStatement } from "../types/database";
import type {
  CrmEvents,
  EventIngestResult,
  EventListOptions,
  EventStatus,
  LifecycleEventType,
  SaasClient,
  SaasEventInput,
  StoredEvent,
  UnmatchedListOptions,
  UnmatchedReason,
} from "../types/integration";
import type { JsonObject, JsonValue } from "../types/json";
import type { ModelDefinition } from "../types/models";
import type { Row, Tx, Where } from "../types/query";
import { Outbox, outboxTable } from "./outbox";
import { asObject, toIso } from "./rows";
import { boundedInteger } from "./paging";
import { parseData, publicRecord, type Records } from "./records";
import {
  conditional,
  eventStatement,
  insertRecordStatements,
  isUniqueViolation,
  recordsTable,
  translateRecordError,
} from "./statements";
import { timelineStatement } from "./timeline";

const eventsTable = "events";

/** The four built-in types and the lifecycle each moves a client to. */
const lifecycleByEventType: Record<LifecycleEventType, (typeof lifecycles)[number]> = {
  registered: "registered",
  activated: "active",
  subscribed: "paying",
  churned: "churned",
};

const eventStatuses: readonly EventStatus[] = ["processed", "unmatched", "dismissed"];

const maxEventId = 200;
const maxEventType = 64;
const maxDataBytes = 16_384;
const eventTypeFormat = /^[a-z][a-z0-9_.:-]*$/;

export interface EventsDependencies {
  database(): Promise<DatabaseAdapter>;
  records: Records;
  config: ResolvedCrmConfig["integration"];
  now?: () => Date;
}

/**
 * The SaaS's events: `crm.events`.
 *
 * No counterpart in Heyo CMS, which only ever tells. What this does:
 *
 * 1. An event is matched to the active client with its `external_id`;
 *    failing that, to the active client with its email, and the external
 *    id is then pinned to that client. No match creates a client in the
 *    pool when the configuration allows, and lands in Unmatched when it
 *    does not. A conflict — the id says A, the email says B; or the only
 *    match is archived — always lands in Unmatched. Nothing is merged on
 *    its own.
 * 2. Four types move the lifecycle; any other type is a line on the
 *    timeline and nothing else. The lifecycle is the state of the newest
 *    lifecycle event *by `occurred_at`*, decided in the `UPDATE`'s own
 *    `WHERE`, so a delivery out of order never moves it backwards.
 * 3. The SaaS's event id is unique per key. The row that records the
 *    event is in the same `batch()` as what the event changed, under a
 *    UNIQUE index; the same id again breaks the index, the batch is
 *    undone, and the caller gets the first answer back.
 *
 * `lookup` and `upsert` are the other half of the API: the client as the
 * SaaS may see it, and the fields it may write. The owner, the status
 * and the notes are never among them.
 */
export class EventService implements CrmEvents {
  private readonly now: () => Date;

  constructor(private readonly dependencies: EventsDependencies) {
    this.now = dependencies.now ?? (() => new Date());
  }

  // -------------------------------------------------------------------------
  // Ingest
  // -------------------------------------------------------------------------

  async ingest(actor: Actor, input: SaasEventInput): Promise<EventIngestResult> {
    this.require(actor, "events:write");
    const event = parseEvent(input);
    const adapter = await this.dependencies.database();

    // The fast path for a retry. The UNIQUE index is what settles two
    // requests that arrive together; this spares them the matching.
    const seen = await this.byExternalId(adapter, actor.id, event.id);
    if (seen) return this.result(adapter, actor, seen, true);

    const model = await this.model(adapter);
    for (let attempt = 0; ; attempt += 1) {
      const match = await this.match(adapter, event);
      const stored = await this.store(adapter, actor, model, event, match, null);
      if (stored !== null) return this.result(adapter, actor, stored, false);
      // The batch broke a unique index. Either this event id was written
      // by a concurrent request — answer with its row — or a client with
      // this email was created in between, in which case the match is
      // different now and is tried once more.
      const replay = await this.byExternalId(adapter, actor.id, event.id);
      if (replay) return this.result(adapter, actor, replay, true);
      if (attempt >= 1)
        throw CrmError.conflict(
          "The client this event is about was changed by another request a moment ago. Send the event again.",
        );
    }
  }

  // -------------------------------------------------------------------------
  // Unmatched
  // -------------------------------------------------------------------------

  async unmatched(
    actor: Actor,
    options: UnmatchedListOptions = {},
  ): Promise<{ events: StoredEvent[]; total: number }> {
    return this.list(actor, { ...options, status: "unmatched" });
  }

  /**
   * The log of everything the SaaS sent, newest first: the same rows and
   * the same permission as `unmatched()`, every status.
   */
  async list(
    actor: Actor,
    options: EventListOptions = {},
  ): Promise<{ events: StoredEvent[]; total: number }> {
    this.require(actor, "events:manage");
    const limit = boundedInteger(options.limit ?? 50, 1, 200, "limit");
    const offset = boundedInteger(options.offset ?? 0, 0, 1_000_000, "offset");
    if (options.status !== undefined && !eventStatuses.includes(options.status)) {
      throw CrmError.validation(`status has to be one of ${eventStatuses.join(", ")}.`, {
        fields: { status: "unknown status" },
      });
    }
    const adapter = await this.dependencies.database();
    const where = options.status === undefined ? {} : { where: eq("status", options.status) };
    const [rows, [count]] = await adapter.transaction((tx) =>
      Promise.all([
        adapter.query(tx, {
          table: eventsTable,
          ...where,
          orderBy: [orderBy("created_at", "desc"), orderBy("id", "desc")],
          limit,
          offset,
        }),
        adapter.query(tx, { table: eventsTable, ...where, count: true }),
      ]),
    );
    return { events: rows.map(toStoredEvent), total: Number(count?.count ?? 0) };
  }

  async get(actor: Actor, id: string): Promise<StoredEvent | null> {
    this.require(actor, "events:manage");
    const adapter = await this.dependencies.database();
    const row = await adapter.transaction((tx) => this.row(adapter, tx, id));
    return row ? toStoredEvent(row) : null;
  }

  /**
   * The administrator says which client the event is about. The event
   * is applied exactly as a matched one would have been — the same
   * statements — and the external id is pinned to the client when it has
   * none. A client that already carries a *different* external id is
   * refused: that is the conflict the screen exists to surface, not to
   * paper over.
   */
  async attach(actor: Actor, id: string, recordId: string): Promise<EventIngestResult> {
    this.requireSession(actor, "events:manage");
    const adapter = await this.dependencies.database();
    const model = await this.model(adapter);
    const pending = await this.pending(adapter, id);
    const record = await adapter.transaction((tx) => this.client(adapter, tx, eq("id", recordId)));
    if (!record) throw CrmError.notFound("No such client.");
    if (record.archived_at !== null && record.archived_at !== undefined) {
      throw new CrmError("This client is archived; restore it before attaching an event to it.", {
        status: 409,
        code: "archived",
      });
    }
    const external = typeof record.external_id === "string" ? record.external_id : null;
    if (
      pending.event.client.externalId !== null &&
      external !== null &&
      external !== pending.event.client.externalId
    ) {
      throw CrmError.conflict(
        `This client already has the external id "${external}"; the event names "${pending.event.client.externalId}".`,
        { fields: { external_id: "differs from the event's" } },
      );
    }
    const stored = await this.store(
      adapter,
      actor,
      model,
      pending.event,
      {
        kind: "record",
        row: record,
        attach: external === null && pending.event.client.externalId !== null,
      },
      pending.row,
    );
    if (stored === null)
      throw CrmError.conflict("This event was handled by somebody else a moment ago.");
    return this.result(adapter, actor, stored, false);
  }

  /** Creates the client the event describes, in the pool, and applies the event to it. */
  async createClient(actor: Actor, id: string): Promise<EventIngestResult> {
    this.requireSession(actor, "events:manage");
    const adapter = await this.dependencies.database();
    const model = await this.model(adapter);
    const pending = await this.pending(adapter, id);
    const stored = await this.store(
      adapter,
      actor,
      model,
      pending.event,
      { kind: "create" },
      pending.row,
    );
    if (stored === null) {
      // The email or the external id was taken since the event arrived:
      // somebody else made the client. Say so rather than make a second.
      throw CrmError.conflict(
        "A client with this email or external id exists now; attach the event to it instead.",
      );
    }
    return this.result(adapter, actor, stored, false);
  }

  async dismiss(actor: Actor, id: string): Promise<StoredEvent> {
    this.requireSession(actor, "events:manage");
    const adapter = await this.dependencies.database();
    const pending = await this.pending(adapter, id);
    const at = this.now();
    const result = await adapter.transaction((tx) =>
      adapter.mutate(tx, {
        kind: "update",
        table: eventsTable,
        where: and(eq("id", id), eq("status", "unmatched")),
        set: { status: "dismissed", processed_at: at, processed_by: actor.id },
        returning: false,
      }),
    );
    if (result.count !== 1)
      throw CrmError.conflict("This event was handled by somebody else a moment ago.");
    return toStoredEvent({
      ...pending.row,
      status: "dismissed",
      processed_at: at,
      processed_by: actor.id,
    });
  }

  // -------------------------------------------------------------------------
  // The client, as the SaaS sees it
  // -------------------------------------------------------------------------

  async lookup(
    actor: Actor,
    by: { externalId: string } | { email: string },
  ): Promise<SaasClient | null> {
    this.require(actor, "clients:read");
    const adapter = await this.dependencies.database();
    const model = await this.model(adapter);
    const where =
      "externalId" in by
        ? eq("external_id", assertExternalId(by.externalId))
        : eq("data.email", parseEmail(by.email));
    const row = await adapter.transaction((tx) =>
      this.client(adapter, tx, where, this.dependencies.records.access(actor, model)),
    );
    if (!row) return null;
    return this.saasClient(adapter, model, row);
  }

  /**
   * `PUT /v1/clients/:external_id`: the allowed fields, through the same
   * engine the panel writes with. A new client lands in the pool; an
   * existing one keeps its owner, its status and its notes whatever the
   * body says — a key that named them is refused with the field, so the
   * mistake is visible to whoever made it.
   */
  async upsert(
    actor: Actor,
    externalId: string,
    fields: JsonObject,
  ): Promise<{ client: SaasClient; created: boolean }> {
    const id = assertExternalId(externalId);
    const adapter = await this.dependencies.database();
    const model = await this.model(adapter);
    const data = this.apiData(model, fields);
    const records = this.dependencies.records;

    const existing = await adapter.transaction((tx) =>
      this.client(adapter, tx, eq("external_id", id)),
    );
    if (existing && existing.archived_at !== null && existing.archived_at !== undefined) {
      throw new CrmError(
        "This client is archived; an administrator has to restore it before the SaaS can change it.",
        { status: 409, code: "archived" },
      );
    }
    if (existing) {
      const updated = await records.update(
        actor,
        model,
        String(existing.id),
        { data },
        { source: "api" },
      );
      return { client: this.fromPublic(model, updated), created: false };
    }
    const created = await records.create(actor, model, { data, externalId: id }, { source: "api" });
    return { client: this.fromPublic(model, created), created: true };
  }

  // -------------------------------------------------------------------------
  // Matching
  // -------------------------------------------------------------------------

  private async match(adapter: DatabaseAdapter, event: ParsedEvent): Promise<Match> {
    return adapter.transaction(async (tx) => {
      const byId =
        event.client.externalId === null
          ? null
          : await this.client(adapter, tx, eq("external_id", event.client.externalId));
      const byEmail =
        event.client.email === null
          ? null
          : await this.client(adapter, tx, eq("data.email", event.client.email));
      const archived = (row: Row) => row.archived_at !== null && row.archived_at !== undefined;

      if (byId) {
        if (archived(byId)) return { kind: "unmatched", reason: "archived" };
        if (byEmail && String(byEmail.id) !== String(byId.id))
          return { kind: "unmatched", reason: "conflict" };
        return { kind: "record", row: byId, attach: false };
      }
      if (byEmail) {
        if (archived(byEmail)) return { kind: "unmatched", reason: "archived" };
        const known = typeof byEmail.external_id === "string" ? byEmail.external_id : null;
        if (
          event.client.externalId !== null &&
          known !== null &&
          known !== event.client.externalId
        ) {
          // The address belongs to a client the SaaS knows under another
          // id: two SaaS accounts, one person, or a typo. Not ours to guess.
          return { kind: "unmatched", reason: "conflict" };
        }
        return {
          kind: "record",
          row: byEmail,
          attach: event.client.externalId !== null && known === null,
        };
      }
      return this.dependencies.config.createClientsFromEvents
        ? { kind: "create" }
        : { kind: "unmatched", reason: "no_match" };
    });
  }

  // -------------------------------------------------------------------------
  // The batch
  // -------------------------------------------------------------------------

  /**
   * Everything the event does, committed together or not at all: the
   * event's own row (or the pending row's update, for the Unmatched
   * screen), the lifecycle, the pinned external id, the timeline line,
   * the outbox row. Returns `null` when a unique index refused the batch,
   * which the caller reads as "somebody got here first".
   */
  private async store(
    adapter: DatabaseAdapter,
    actor: Actor,
    model: ModelDefinition,
    event: ParsedEvent,
    match: Match,
    pending: Row | null,
  ): Promise<Row | null> {
    const at = this.now();
    const eventId = pending ? String(pending.id) : createId("evt");

    if (match.kind === "unmatched") {
      if (pending) throw new Error("A pending event cannot be stored as unmatched again.");
      const row = eventRow(
        eventId,
        actor.id,
        event,
        { status: "unmatched", reason: match.reason, recordId: null },
        at,
        null,
      );
      try {
        await adapter.batch([
          adapter.compile({ kind: "insert", table: eventsTable, values: row, returning: false }),
          adapter.compile({
            kind: "insert",
            table: outboxTable,
            returning: false,
            values: Outbox.rowValues(
              {
                type: "event.unmatched",
                data: { id: eventId, type: event.type, reason: match.reason },
              },
              { actor, subjectType: "event", subjectId: eventId },
              at,
            ),
          }),
        ]);
      } catch (error) {
        if (isUniqueViolation(error)) return null;
        throw error;
      }
      return row;
    }

    const recordId = match.kind === "create" ? createId("rec") : String(match.row.id);

    // First, the event's own row: inserted for a new event, updated for
    // one that waited in Unmatched. Every statement after it runs only
    // where that row now says "processed, as of this call" — for a new
    // event a duplicate id fails the INSERT and the batch; for a pending
    // one the UPDATE's WHERE finds nothing and the rest writes nothing. Two
    // administrators attaching the same event therefore make one change.
    const first: SqlStatement = pending
      ? {
          sql: `UPDATE "events" SET "status" = 'processed', "reason" = NULL, "record_id" = ?, "processed_at" = ?, "processed_by" = ? WHERE "id" = ? AND "status" = 'unmatched'`,
          values: [recordId, at.getTime(), actor.id, eventId],
        }
      : adapter.compile({
          kind: "insert",
          table: eventsTable,
          values: eventRow(
            eventId,
            actor.id,
            event,
            { status: "processed", reason: null, recordId },
            at,
            actor.id,
          ),
          returning: false,
        });
    const guard = `EXISTS (SELECT 1 FROM "events" WHERE "id" = ? AND "status" = 'processed' AND "processed_at" = ?)`;
    const guarded = (statement: SqlStatement) =>
      conditional(statement, guard, [eventId, at.getTime()]);
    const statements: SqlStatement[] = [first];

    if (match.kind === "create") {
      const { data, errors } = parseData(model, this.dataForNewClient(model, event), {
        partial: false,
      });
      if (Object.keys(errors).length > 0) {
        throw CrmError.validation("The event does not carry enough to create a client.", {
          fields: errors,
        });
      }
      const insert = insertRecordStatements(adapter, model, {
        id: recordId,
        data,
        ownerId: null,
        externalId: event.client.externalId,
        source: "saas",
        now: at,
        ...(event.lifecycle === null
          ? {}
          : { lifecycle: event.lifecycle, lifecycleAt: event.occurredAt }),
      });
      statements.push(...insert.map(guarded));
      statements.push(
        guarded(timelineStatement(adapter, recordId, "created", { source: "saas" }, actor, at)),
      );
      statements.push(
        guarded(
          eventStatement(
            adapter,
            actor,
            model,
            "client.created",
            { id: recordId, model: model.slug, owner_id: null, source: "saas" },
            recordId,
            at,
          ),
        ),
      );
    } else {
      // The lifecycle is the newest lifecycle event's, by `occurred_at`:
      // the condition is in the statement, so a delivery out of order is
      // decided under the same lock as the one it races. `lead` has no
      // event behind it and never wins against one; the same state again
      // is not a change. `updated_at` moves strictly — `MAX(now, +1)` —
      // so that "did this call change the row" has an exact answer below
      // even when two calls land in the same millisecond.
      if (event.lifecycle !== null) {
        statements.push(
          guarded({
            sql: `UPDATE "records" SET "lifecycle" = ?, "lifecycle_at" = ?, "updated_at" = MAX(?, "updated_at" + 1) WHERE "id" = ? AND "lifecycle" IS NOT ? AND ("lifecycle_at" IS NULL OR "lifecycle" = ? OR "lifecycle_at" < ?)`,
            values: [
              event.lifecycle,
              event.occurredAt.getTime(),
              at.getTime(),
              recordId,
              event.lifecycle,
              lifecycles[0],
              event.occurredAt.getTime(),
            ],
          }),
        );
      }
      if (match.attach && event.client.externalId !== null) {
        statements.push(
          guarded({
            sql: `UPDATE "records" SET "external_id" = ?, "updated_at" = MAX(?, "updated_at" + 1) WHERE "id" = ? AND "external_id" IS NULL`,
            values: [event.client.externalId, at.getTime(), recordId],
          }),
        );
      }
    }

    // The timeline line, whatever the type: the card says what the SaaS
    // said. Structural — the type, the SaaS's id, when — never the data.
    statements.push(
      guarded(
        timelineStatement(
          adapter,
          recordId,
          "event",
          {
            type: event.type,
            event_id: eventId,
            external_id: event.id,
            occurred_at: event.occurredAt.toISOString(),
            ...(event.lifecycle === null ? {} : { lifecycle: event.lifecycle }),
          },
          actor,
          at,
        ),
      ),
    );

    // The SaaS hears back who looks after the client, but only when the event
    // changed something: the row's `updated_at` moved past what it was when the
    // match was read. A concurrent edit in between can make this true as well,
    // which costs the SaaS one extra delivery and never loses it one.
    if (match.kind === "record") {
      const changed = [
        ...(event.lifecycle === null ? [] : ["lifecycle"]),
        ...(match.attach ? ["external_id"] : []),
      ];
      const before =
        match.row.updated_at instanceof Date
          ? match.row.updated_at.getTime()
          : Number(match.row.updated_at ?? 0);
      statements.push(
        conditional(
          eventStatement(
            adapter,
            actor,
            model,
            "client.updated",
            { id: recordId, model: model.slug, changed, source: "saas", event_id: eventId },
            recordId,
            at,
          ),
          `EXISTS (SELECT 1 FROM "records" WHERE "id" = ? AND "updated_at" > ?)`,
          [recordId, before],
        ),
      );
    }

    let results;
    try {
      results = await adapter.batch(statements);
    } catch (error) {
      if (isUniqueViolation(error)) return null;
      throw translateRecordError(error, model);
    }
    if (pending && results[0]?.rowsAffected !== 1) return null;
    const [row] = await adapter.transaction((tx) =>
      adapter.query(tx, { table: eventsTable, where: eq("id", eventId), limit: 1 }),
    );
    if (!row) throw new Error("The event was written but cannot be read back.");
    return row;
  }

  /** What a client made from an event is called: the data's name, else the address, else the SaaS's id. */
  private dataForNewClient(model: ModelDefinition, event: ParsedEvent): JsonObject {
    const data: JsonObject = {};
    const named = event.data && typeof event.data.name === "string" ? event.data.name.trim() : "";
    const fields = new Set(activeFields(model).map((field) => field.name));
    if (fields.has("name"))
      data.name =
        named.length > 0 ? named : (event.client.email ?? event.client.externalId ?? "Unknown");
    if (fields.has("email") && event.client.email !== null) data.email = event.client.email;
    return data;
  }

  // -------------------------------------------------------------------------
  // Plumbing
  // -------------------------------------------------------------------------

  private async result(
    adapter: DatabaseAdapter,
    actor: Actor,
    row: Row,
    replayed: boolean,
  ): Promise<EventIngestResult> {
    const event = toStoredEvent(row);
    let client: SaasClient | null = null;
    if (event.recordId !== null) {
      const model = await this.model(adapter);
      const record = await adapter.transaction((tx) =>
        this.client(
          adapter,
          tx,
          eq("id", event.recordId as string),
          this.dependencies.records.access(actor, model, "all"),
        ),
      );
      client = record ? await this.saasClient(adapter, model, record) : null;
    }
    return { event, client, replayed };
  }

  private async saasClient(
    adapter: DatabaseAdapter,
    model: ModelDefinition,
    row: Row,
  ): Promise<SaasClient> {
    const ownerId = typeof row.owner_id === "string" ? row.owner_id : null;
    const owners = new Map<string, JsonObject>();
    if (ownerId) {
      const [user] = await adapter.transaction((tx) =>
        adapter.query(tx, {
          table: "users",
          select: ["id", "name", "email"],
          where: eq("id", ownerId),
          limit: 1,
        }),
      );
      if (user)
        owners.set(ownerId, {
          id: ownerId,
          name: (user.name as string | null) ?? null,
          email: String(user.email),
        });
    }
    return this.fromPublic(model, publicRecord(model, row, owners));
  }

  /** The SaaS's view: the allowed fields, the two states, the owner. Never the notes. */
  private fromPublic(model: ModelDefinition, record: Record<string, JsonValue>): SaasClient {
    const allowed = this.allowedFields(model);
    const client: SaasClient = {
      id: String(record.id),
      external_id: typeof record.external_id === "string" ? record.external_id : null,
      lifecycle: typeof record.lifecycle === "string" ? record.lifecycle : null,
      lifecycle_at: typeof record.lifecycle_at === "string" ? record.lifecycle_at : null,
      status: typeof record.status === "string" ? record.status : null,
      owner:
        record.owner && typeof record.owner === "object" && !Array.isArray(record.owner)
          ? (record.owner as SaasClient["owner"])
          : null,
      created_at: typeof record.created_at === "string" ? record.created_at : null,
      updated_at: typeof record.updated_at === "string" ? record.updated_at : null,
    };
    for (const field of allowed) client[field.name] = record[field.name] ?? null;
    return client;
  }

  /** `integration.apiFields` that the model still has, as fields. */
  private allowedFields(model: ModelDefinition) {
    const names = new Set(this.dependencies.config.apiFields);
    return activeFields(model).filter(
      (field) => names.has(field.name) && !reservedForTheTeam.has(field.name),
    );
  }

  /** The body of a `PUT`, with every key the SaaS may not write named back to it. */
  private apiData(model: ModelDefinition, fields: JsonObject): JsonObject {
    const allowed = new Set(this.allowedFields(model).map((field) => field.name));
    const errors: Record<string, string> = {};
    const data: JsonObject = {};
    for (const [key, value] of Object.entries(fields)) {
      if (allowed.has(key)) data[key] = value as JsonValue;
      else if (reservedForTheTeam.has(key) || systemKeys.has(key))
        errors[key] = "is the team's, not the SaaS's; it cannot be set through the API";
      else
        errors[key] = `is not a field the API may write; the fields are ${[...allowed].join(", ")}`;
    }
    if (Object.keys(errors).length > 0) {
      const names = Object.keys(errors);
      throw CrmError.validation(
        names.length === 1
          ? `"${names[0]}" ${errors[names[0] as string]}.`
          : `${names.length} fields cannot be written through the API.`,
        { fields: errors },
      );
    }
    return data;
  }

  private async model(adapter: DatabaseAdapter): Promise<ModelDefinition> {
    return adapter.transaction((tx) => requireModel(adapter, tx, clientsSlug));
  }

  private async client(
    adapter: DatabaseAdapter,
    tx: Tx,
    where: Where,
    access?: Where,
  ): Promise<Row | null> {
    const [row] = await adapter.query(tx, {
      table: recordsTable,
      where: restrict(and(eq("model_id", clientsModelId), where), access) as Where,
      // Oldest first, so a duplicate email — possible only if uniqueness
      // was switched off on the field — resolves to the same client every time.
      orderBy: [orderBy("created_at", "asc"), orderBy("id", "asc")],
      limit: 1,
    });
    return row ?? null;
  }

  private async row(adapter: DatabaseAdapter, tx: Tx, id: string): Promise<Row | null> {
    const [row] = await adapter.query(tx, { table: eventsTable, where: eq("id", id), limit: 1 });
    return row ?? null;
  }

  private async byExternalId(
    adapter: DatabaseAdapter,
    callerId: string,
    externalId: string,
  ): Promise<Row | null> {
    const [row] = await adapter.transaction((tx) =>
      adapter.query(tx, {
        table: eventsTable,
        where: and(eq("api_key_id", callerId), eq("external_id", externalId)),
        limit: 1,
      }),
    );
    return row ?? null;
  }

  /** An unmatched event, re-read as the input it was, for the three verbs. */
  private async pending(
    adapter: DatabaseAdapter,
    id: string,
  ): Promise<{ row: Row; event: ParsedEvent }> {
    const row = await adapter.transaction((tx) => this.row(adapter, tx, id));
    if (!row) throw CrmError.notFound("No such event.");
    if (row.status !== "unmatched") {
      throw CrmError.conflict(`This event is already ${String(row.status)}.`);
    }
    const event: ParsedEvent = {
      id: String(row.external_id),
      type: String(row.type),
      occurredAt:
        row.occurred_at instanceof Date ? row.occurred_at : new Date(Number(row.occurred_at)),
      client: {
        externalId: typeof row.client_external_id === "string" ? row.client_external_id : null,
        email: typeof row.client_email === "string" ? row.client_email : null,
      },
      data: row.data === null || row.data === undefined ? null : asObject(row.data),
      lifecycle: typeof row.lifecycle === "string" ? row.lifecycle : null,
    };
    return { row, event };
  }

  private require(actor: Actor, permission: string): void {
    if (!permits(actor, permission)) throw CrmError.forbidden(`This action needs "${permission}".`);
  }

  private requireSession(actor: Actor, permission: string): void {
    this.require(actor, permission);
    if (actor.source !== "session")
      throw CrmError.forbidden(
        "Unmatched events are handled by a signed-in administrator; an API key cannot do this.",
      );
  }
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

interface ParsedEvent {
  id: string;
  type: string;
  occurredAt: Date;
  client: { externalId: string | null; email: string | null };
  data: JsonObject | null;
  lifecycle: string | null;
}

type Match =
  | { kind: "record"; row: Row; attach: boolean }
  | { kind: "create" }
  | { kind: "unmatched"; reason: UnmatchedReason };

/** What the SaaS may never write: the team's fields and the system columns. */
const reservedForTheTeam = new Set(["status", "notes", "next_contact_at"]);
const systemKeys = new Set([
  "id",
  "owner_id",
  "owner",
  "external_id",
  "lifecycle",
  "lifecycle_at",
  "source",
  "version",
  "created_at",
  "updated_at",
  "archived_at",
  "allocation_batch_id",
]);

/**
 * `POST /v1/events`, read strictly. Refused as a whole when any part is
 * wrong — never a partial write — and with the field
 * named, so the SaaS's developer reads the sentence rather than the spec.
 */
function parseEvent(input: unknown): ParsedEvent {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw CrmError.validation("The event has to be a JSON object.");
  }
  const body = input as JsonObject;
  const errors: Record<string, string> = {};

  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (id.length === 0) errors.id = "is required; a stable id makes a retry safe";
  else if (id.length > maxEventId) errors.id = `cannot be longer than ${maxEventId} characters`;

  const type = typeof body.type === "string" ? body.type.trim() : "";
  if (type.length === 0) errors.type = "is required";
  else if (type.length > maxEventType || !eventTypeFormat.test(type))
    errors.type = "has to be a short lowercase identifier such as registered or demo_booked";

  let occurredAt: Date | null = null;
  if (typeof body.occurred_at !== "string" || body.occurred_at.trim().length === 0)
    errors.occurred_at = "is required, as an ISO 8601 date-time";
  else {
    const parsed = new Date(body.occurred_at);
    if (Number.isNaN(parsed.getTime()) || !/^\d{4}-\d{2}-\d{2}/.test(body.occurred_at.trim()))
      errors.occurred_at = "is not an ISO 8601 date-time";
    else occurredAt = parsed;
  }

  const client =
    typeof body.client === "object" && body.client !== null && !Array.isArray(body.client)
      ? (body.client as JsonObject)
      : null;
  let externalId: string | null = null;
  let email: string | null = null;
  if (!client) errors.client = "is required: { external_id?, email? }";
  else {
    if (client.external_id !== undefined && client.external_id !== null) {
      if (
        typeof client.external_id !== "string" ||
        client.external_id.trim().length === 0 ||
        client.external_id.length > 200
      )
        errors["client.external_id"] = "has to be a non-empty string of up to 200 characters";
      else externalId = client.external_id.trim();
    }
    if (client.email !== undefined && client.email !== null) {
      try {
        email = parseEmail(client.email);
      } catch (error) {
        errors["client.email"] =
          error instanceof CrmError ? error.message : "has to be an email address";
      }
    }
    if (
      externalId === null &&
      email === null &&
      !errors["client.external_id"] &&
      !errors["client.email"]
    ) {
      errors.client = "needs an external_id or an email to match a client by";
    }
  }

  let data: JsonObject | null = null;
  if (body.data !== undefined && body.data !== null) {
    if (typeof body.data !== "object" || Array.isArray(body.data))
      errors.data = "has to be a JSON object";
    else if (JSON.stringify(body.data).length > maxDataBytes)
      errors.data = `cannot be larger than ${maxDataBytes} bytes`;
    else data = body.data as JsonObject;
  }

  if (Object.keys(errors).length > 0) {
    const names = Object.keys(errors);
    throw CrmError.validation(
      names.length === 1
        ? `"${names[0]}" ${errors[names[0] as string]}.`
        : `${names.length} parts of the event are not valid.`,
      { fields: errors },
    );
  }
  return {
    id,
    type,
    occurredAt: occurredAt as Date,
    client: { externalId, email },
    data,
    lifecycle:
      type in lifecycleByEventType ? lifecycleByEventType[type as LifecycleEventType] : null,
  };
}

/** The same normalisation the email field applies: `trim + lowercase`, then the shape. */
function parseEmail(value: unknown): string {
  try {
    return String(fieldType("email").parse(value as JsonValue, {}));
  } catch (error) {
    if (error instanceof FieldValueError) throw CrmError.validation(`"email" ${error.message}.`);
    throw error;
  }
}

function assertExternalId(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 200) {
    throw CrmError.validation(
      '"external_id" has to be a non-empty string of up to 200 characters.',
    );
  }
  return value.trim();
}

function eventRow(
  id: string,
  callerId: string,
  event: ParsedEvent,
  outcome: { status: EventStatus; reason: UnmatchedReason | null; recordId: string | null },
  at: Date,
  processedBy: string | null,
): Row {
  return {
    id,
    api_key_id: callerId,
    external_id: event.id,
    type: event.type,
    occurred_at: event.occurredAt,
    client_external_id: event.client.externalId,
    client_email: event.client.email,
    data: event.data,
    lifecycle: event.lifecycle,
    status: outcome.status,
    reason: outcome.reason,
    record_id: outcome.recordId,
    created_at: at,
    processed_at: outcome.status === "processed" ? at : null,
    processed_by: outcome.status === "processed" ? processedBy : null,
  };
}

function toStoredEvent(row: Row): StoredEvent {
  return {
    id: String(row.id),
    externalId: String(row.external_id),
    type: String(row.type),
    occurredAt: toIso(row.occurred_at) ?? new Date(0).toISOString(),
    lifecycle: typeof row.lifecycle === "string" ? row.lifecycle : null,
    client: {
      externalId: typeof row.client_external_id === "string" ? row.client_external_id : null,
      email: typeof row.client_email === "string" ? row.client_email : null,
    },
    data: row.data === null || row.data === undefined ? null : asObject(row.data),
    status: String(row.status) as EventStatus,
    reason: typeof row.reason === "string" ? (row.reason as UnmatchedReason) : null,
    recordId: typeof row.record_id === "string" ? row.record_id : null,
    createdAt: toIso(row.created_at) ?? new Date(0).toISOString(),
    processedAt: toIso(row.processed_at),
  };
}
