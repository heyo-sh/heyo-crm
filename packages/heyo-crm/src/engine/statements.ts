import { CrmError } from "../errors";
import { fieldType, relationIds } from "../fields";
import { lifecycles } from "../models/clients";
import { activeFields } from "../models/store";
import { and, eq, inList } from "../query";
import type { Actor } from "../types/actor";
import type { DatabaseAdapter, SqlStatement } from "../types/database";
import type { JsonObject } from "../types/json";
import type { FieldDefinition, ModelDefinition } from "../types/models";
import type { Row } from "../types/query";
import type { RecordSource } from "../types/records";
import { Outbox } from "./outbox";

/**
 * The statements a record write is made of.
 *
 * Split out of `engine/records.ts` so the import and the bulk operations
 * can write a record, its typed values, its relations and its outbox row
 * inside a batch of their own — one that also holds a list membership or
 * an import row — without a second encoder for the row's shape. Nothing
 * here reads the database or decides access; it turns parsed data into
 * SQL, and the caller owns the batch.
 */

export const recordsTable = "records";
export const recordValuesTable = "record_values";
export const recordRelationsTable = "record_relations";
export const importRowsTable = "import_rows";

export function eventPrefix(model: ModelDefinition): "client" | "record" {
  return model.system ? "client" : "record";
}

/** The outbox row for a record event, as a statement for the batch. */
export function eventStatement(
  adapter: DatabaseAdapter,
  actor: Actor | null,
  model: ModelDefinition,
  type: string,
  data: JsonObject,
  subjectId: string,
  now: Date,
): SqlStatement {
  return adapter.compile({
    kind: "insert",
    table: "outbox",
    returning: false,
    values: Outbox.rowValues(
      { type, data, previous: null },
      { actor, subjectType: model.system ? "client" : "record", subjectId },
      now,
    ),
  });
}

/**
 * A new record as statements: the row, its typed values, its relations.
 *
 * `data` is already parsed and checked; what is decided here is only the
 * shape of the row — a client starts as a `lead`, every record at version 1.
 * A client the SaaS's event creates starts at the lifecycle the event names
 * (`lifecycle`, `lifecycleAt`); nothing else sets them here.
 */
export function insertRecordStatements(
  adapter: DatabaseAdapter,
  model: ModelDefinition,
  input: {
    id: string;
    data: JsonObject;
    ownerId: string | null;
    externalId: string | null;
    source: RecordSource;
    now: Date;
    lifecycle?: string;
    lifecycleAt?: Date;
  },
): SqlStatement[] {
  const row: Row = {
    id: input.id,
    model_id: model.id,
    data: input.data,
    owner_id: input.ownerId,
    external_id: input.externalId,
    lifecycle: model.system ? (input.lifecycle ?? lifecycles[0]) : null,
    lifecycle_at: model.system ? (input.lifecycleAt ?? input.now) : null,
    source: input.source,
    version: 1,
    archived_at: null,
    created_at: input.now,
    updated_at: input.now,
  };
  return [
    adapter.compile({ kind: "insert", table: recordsTable, values: row, returning: false }),
    ...valueStatements(adapter, input.id, input.data, activeFields(model)),
    ...relationStatements(adapter, input.id, input.data, activeFields(model)),
  ];
}

/**
 * The statements that change a record's fields: the guard on the version
 * the caller read, the row, and the typed values and relations of the
 * fields in the patch, rewritten.
 */
export function updateRecordStatements(
  adapter: DatabaseAdapter,
  model: ModelDefinition,
  input: {
    id: string;
    version: number;
    before: JsonObject;
    patch: JsonObject;
    externalId?: string | null;
    now: Date;
  },
): SqlStatement[] {
  const changed = Object.keys(input.patch);
  const fields = activeFields(model).filter((field) => changed.includes(field.name));
  const statements: SqlStatement[] = [
    versionGuard(input.id, input.version),
    adapter.compile({
      kind: "update",
      table: recordsTable,
      where: eq("id", input.id),
      set: {
        data: { ...input.before, ...input.patch },
        version: input.version + 1,
        updated_at: input.now,
        ...(input.externalId === undefined ? {} : { external_id: input.externalId }),
      },
      returning: false,
    }),
  ];
  if (fields.length > 0) {
    statements.push(
      adapter.compile({
        kind: "delete",
        table: recordValuesTable,
        where: and(
          eq("record_id", input.id),
          inList(
            "field_id",
            fields.map((field) => field.id),
          ),
        ),
      }),
    );
    statements.push(
      adapter.compile({
        kind: "delete",
        table: recordRelationsTable,
        where: and(
          eq("record_id", input.id),
          inList(
            "field_id",
            fields.map((field) => field.id),
          ),
        ),
      }),
    );
    statements.push(...valueStatements(adapter, input.id, input.patch, fields));
    statements.push(...relationStatements(adapter, input.id, input.patch, fields));
  }
  return statements;
}

/**
 * The typed mirror rows for the indexed and unique fields in `data`.
 * `unique_key` is the value as text, which is also what the set-based
 * reindex in the schema service computes, so the two agree.
 */
function valueStatements(
  adapter: DatabaseAdapter,
  recordId: string,
  data: JsonObject,
  fields: FieldDefinition[],
): SqlStatement[] {
  const statements: SqlStatement[] = [];
  for (const field of fields) {
    if (!field.indexed) continue;
    const kind = fieldType(field.type).index;
    if (kind === null) continue;
    const value = data[field.name];
    if (value === null || value === undefined) continue;
    statements.push(
      adapter.compile({
        kind: "insert",
        table: recordValuesTable,
        returning: false,
        values: {
          record_id: recordId,
          field_id: field.id,
          value_text: kind === "text" ? String(value) : null,
          value_number:
            kind === "number"
              ? typeof value === "boolean"
                ? value
                  ? 1
                  : 0
                : Number(value)
              : null,
          unique_key: field.unique ? String(value) : null,
        },
      }),
    );
  }
  return statements;
}

function relationStatements(
  adapter: DatabaseAdapter,
  recordId: string,
  data: JsonObject,
  fields: FieldDefinition[],
): SqlStatement[] {
  const statements: SqlStatement[] = [];
  for (const field of fields) {
    if (field.type !== "relation") continue;
    relationIds(data[field.name]).forEach((target, position) => {
      statements.push(
        adapter.compile({
          kind: "insert",
          table: recordRelationsTable,
          returning: false,
          values: { record_id: recordId, field_id: field.id, target_id: target, position },
        }),
      );
    });
  }
  return statements;
}

/**
 * A statement that fails when the record's version is not the one the
 * caller read.
 *
 * `batch()` on D1 has no `SELECT … FOR UPDATE` and no way to abort on a
 * condition, but it does roll everything back when a statement errors. So
 * the guard re-inserts the record's own row *if and only if* its version
 * moved — a duplicate primary key, which is an error — and does nothing
 * when the version is still the one we read. The UPDATE after it can then
 * be unconditional: inside the same transaction, the guard has already
 * proven the precondition.
 */
export function versionGuard(id: string, version: number): SqlStatement {
  return {
    sql: `INSERT INTO "records" SELECT * FROM "records" WHERE "id" = ? AND "version" <> ?`,
    values: [id, version],
  };
}

/**
 * A compiled statement that runs only where `condition` holds.
 *
 * This is how a `batch()` on D1 makes its later statements depend on its
 * earlier ones: there is no interactive transaction to read a result in,
 * so the dependency is written into the statement — `INSERT … SELECT …
 * WHERE EXISTS (…)`, `UPDATE … WHERE … AND EXISTS (…)` — and evaluated
 * under the same lock as the statements before it. The auth service
 * writes these by hand for the users table; the event pipeline has too
 * many shapes to hand-write and takes the compiler's output instead,
 * which is why the rewrite is strict about the shape it accepts and
 * throws on anything else rather than guessing.
 */
export function conditional(
  statement: SqlStatement,
  condition: string,
  conditionValues: unknown[],
): SqlStatement {
  const insert = /^INSERT INTO ("[A-Za-z_][A-Za-z0-9_]*") \((.+?)\) VALUES \((.+?)\)$/s.exec(
    statement.sql,
  );
  if (insert) {
    return {
      sql: `INSERT INTO ${insert[1]} (${insert[2]}) SELECT ${insert[3]} WHERE ${condition}`,
      values: [...(statement.values ?? []), ...conditionValues],
    };
  }
  const update = /^(UPDATE "[A-Za-z_][A-Za-z0-9_]*" SET .+? WHERE )(.+)$/s.exec(statement.sql);
  if (update) {
    return {
      sql: `${update[1]}(${update[2]}) AND ${condition}`,
      values: [...(statement.values ?? []), ...conditionValues],
    };
  }
  throw new Error(`Cannot make this statement conditional: ${statement.sql.slice(0, 60)}`);
}

/** A driver error from a record batch, as the error it means. */
export function translateRecordError(error: unknown, model: ModelDefinition): unknown {
  const message = error instanceof Error ? error.message : String(error);
  if (/UNIQUE constraint failed: records\.id/.test(message)) {
    // The version guard fired: see `versionGuard`.
    return new CrmError(
      "The record changed since it was loaded. Reload it and apply your change again.",
      { status: 409, code: "version_conflict", cause: error },
    );
  }
  // The owner field moved as an allocation of one record (see
  // `Records.moveStatements`): the record was no longer the owner's the
  // form read, or the person chosen stopped being active in between.
  if (
    /CHECK constraint failed: (chk_allocation_batches_assigned|allocation_batches)/.test(message)
  ) {
    return new CrmError(
      `The owner of this ${model.singular.toLowerCase()} changed since it was loaded. Reload it and choose again.`,
      { status: 409, code: "version_conflict", cause: error },
    );
  }
  if (/UNIQUE constraint failed: users\.id/.test(message)) {
    return new CrmError("That team member is no longer an active account. Nothing was changed.", {
      status: 409,
      code: "recipient_inactive",
      details: { fields: { owner_id: "is not an active account" } },
      cause: error,
    });
  }
  if (
    /record_values\.field_id, record_values\.unique_key|uniq_record_values_field_id__unique_key/.test(
      message,
    )
  ) {
    return CrmError.conflict(
      "A unique value was taken by another record a moment ago. Check the values and try again.",
    );
  }
  if (/records\.model_id, records\.external_id|uniq_records_model_id__external_id/.test(message)) {
    return CrmError.conflict(
      `Another ${model.singular.toLowerCase()} already has this external id.`,
      { fields: { external_id: "is already used" } },
    );
  }
  return error;
}

/** Whether a driver error is a unique-index violation of any kind. */
export function isUniqueViolation(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed/.test(message);
}
