import { toIso } from "../engine/rows";
import { CrmError } from "../errors";
import { isOwnerField } from "../fields";
import { eq, inList, orderBy } from "../query";
import type { DatabaseAdapter } from "../types/database";
import type { JsonObject, JsonValue } from "../types/json";
import type { FieldDefinition, ModelDefinition } from "../types/models";
import type { PanelFieldType } from "../types/panel";
import type { Row, Tx } from "../types/query";

export const modelsTable = "models";
export const fieldsTable = "fields";

/**
 * Reading the schema back out of D1.
 *
 * Two queries, every time: the models and all their fields. There is no
 * process-wide cache on purpose — a Worker isolate can live for minutes,
 * an administrator adds a field and expects the next request, on whatever
 * isolate serves it, to know. Two indexed reads on tables with a few dozen
 * rows are cheaper than a cache that has to be invalidated across isolates.
 */
export async function loadModels(
  adapter: DatabaseAdapter,
  tx: Tx,
  options: { includeArchived?: boolean } = {},
): Promise<ModelDefinition[]> {
  const models = await adapter.query(tx, {
    table: modelsTable,
    ...(options.includeArchived ? {} : { where: eq("archived_at", null) }),
    orderBy: [
      orderBy("system", "desc"),
      orderBy("position", "asc"),
      orderBy("created_at", "asc"),
      orderBy("id", "asc"),
    ],
  });
  if (models.length === 0) return [];

  const fields = await adapter.query(tx, {
    table: fieldsTable,
    where: inList(
      "model_id",
      models.map((row) => String(row.id)),
    ),
    orderBy: [orderBy("position", "asc"), orderBy("created_at", "asc"), orderBy("id", "asc")],
  });

  const byModel = new Map<string, FieldDefinition[]>();
  for (const row of fields) {
    const field = toFieldDefinition(row);
    const list = byModel.get(field.modelId) ?? [];
    list.push(field);
    byModel.set(field.modelId, list);
  }
  return models.map((row) => toModelDefinition(row, byModel.get(String(row.id)) ?? []));
}

/** One model, by id or slug, with its fields. Archived included. */
export async function loadModel(
  adapter: DatabaseAdapter,
  tx: Tx,
  idOrSlug: string,
): Promise<ModelDefinition | null> {
  const [row] = await adapter.query(tx, {
    table: modelsTable,
    where: idOrSlug.startsWith("mdl_") ? eq("id", idOrSlug) : eq("slug", idOrSlug),
    limit: 1,
  });
  if (!row) return null;
  const fields = await adapter.query(tx, {
    table: fieldsTable,
    where: eq("model_id", String(row.id)),
    orderBy: [orderBy("position", "asc"), orderBy("created_at", "asc"), orderBy("id", "asc")],
  });
  return toModelDefinition(row, fields.map(toFieldDefinition));
}

export async function requireModel(
  adapter: DatabaseAdapter,
  tx: Tx,
  idOrSlug: string,
): Promise<ModelDefinition> {
  const model = await loadModel(adapter, tx, idOrSlug);
  if (!model) throw CrmError.notFound("No such model.");
  return model;
}

function toModelDefinition(row: Row, fields: FieldDefinition[]): ModelDefinition {
  return {
    id: String(row.id),
    slug: String(row.slug),
    singular: String(row.singular),
    plural: String(row.plural),
    icon: nullable(row.icon),
    system: row.system === true || row.system === 1,
    titleField: nullable(row.title_field),
    defaultColumns: Array.isArray(row.default_columns) ? row.default_columns.map(String) : [],
    editableColumns: Array.isArray(row.editable_columns) ? row.editable_columns.map(String) : [],
    position: Number(row.position ?? 0),
    revision: Number(row.revision ?? 1),
    archivedAt: toIso(row.archived_at),
    createdAt: toIso(row.created_at) ?? new Date(0).toISOString(),
    updatedAt: toIso(row.updated_at) ?? new Date(0).toISOString(),
    fields,
  };
}

function toFieldDefinition(row: Row): FieldDefinition {
  return {
    id: String(row.id),
    modelId: String(row.model_id),
    name: String(row.name),
    type: String(row.type) as PanelFieldType,
    label: String(row.label),
    description: nullable(row.description),
    required: truthy(row.required),
    unique: truthy(row.unique),
    indexed: truthy(row.indexed),
    locked: truthy(row.locked),
    defaultValue:
      row.default_value === null || row.default_value === undefined
        ? undefined
        : (row.default_value as JsonValue),
    options: isObject(row.options) ? (row.options as JsonObject) : {},
    position: Number(row.position ?? 0),
    archivedAt: toIso(row.archived_at),
    createdAt: toIso(row.created_at) ?? new Date(0).toISOString(),
    updatedAt: toIso(row.updated_at) ?? new Date(0).toISOString(),
  };
}

/** The fields a form or a write may touch: not archived. */
export function activeFields(model: ModelDefinition): FieldDefinition[] {
  return model.fields.filter((field) => field.archivedAt === null);
}

/**
 * The model's owner field, when it has an active one: the team member
 * field whose value is the record's `owner_id` (see `fields/builtin.ts`).
 */
export function ownerField(model: ModelDefinition): FieldDefinition | undefined {
  return activeFields(model).find(isOwnerField);
}

function nullable(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function truthy(value: unknown): boolean {
  return value === true || value === 1;
}

function isObject(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
