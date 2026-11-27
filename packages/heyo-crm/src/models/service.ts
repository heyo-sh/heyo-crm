import { auditRow, auditTable } from "../engine/audit";
import { CrmError } from "../errors";
import { FieldValueError, fieldType, isOwnerField } from "../fields";
import { createId } from "../ids";
import { and, eq, ne } from "../query";
import type { Actor } from "../types/actor";
import type { DatabaseAdapter, SqlStatement } from "../types/database";
import type { JsonObject, JsonValue } from "../types/json";
import type {
  FieldDefinition,
  FieldInput,
  FieldPatch,
  ModelDefinition,
  ModelInput,
  ModelPatch,
} from "../types/models";
import type { Mutation, Row } from "../types/query";
import {
  assertFieldName,
  assertLabel,
  assertSlug,
  fieldNameFor,
  ownerColumn,
  slugify,
} from "./names";
import {
  activeFields,
  fieldsTable,
  loadModel,
  loadModels,
  modelsTable,
  requireModel,
} from "./store";

export interface ModelServiceDependencies {
  database(): Promise<DatabaseAdapter>;
  now?: () => Date;
}

/**
 * The schema editor's engine: models and fields as rows.
 *
 * Heyo CMS has no counterpart — there, a collection is TypeScript and a
 * change is a migration `heyo-cms generate` writes. Here the administrator
 * changes the schema from a form, with data already in it, so every change
 * is checked against that data first and refused with a 409 that says what
 * is in the way: a `required` added over records that have no value, a
 * `unique` added over duplicates, a type the stored values cannot be read
 * as, a select choice still in use. The alternative — accepting the change
 * and leaving records that no longer fit their own schema — is silent data
 * loss.
 *
 * Every change bumps the model's `revision` in the same batch, which is
 * what lets a form that was opened before the change be refused on save.
 */
export class ModelService {
  private readonly now: () => Date;

  constructor(private readonly dependencies: ModelServiceDependencies) {
    this.now = dependencies.now ?? (() => new Date());
  }

  async list(options: { includeArchived?: boolean } = {}): Promise<ModelDefinition[]> {
    const adapter = await this.dependencies.database();
    return adapter.transaction((tx) => loadModels(adapter, tx, options));
  }

  async get(idOrSlug: string): Promise<ModelDefinition | null> {
    const adapter = await this.dependencies.database();
    return adapter.transaction((tx) => loadModel(adapter, tx, idOrSlug));
  }

  // -------------------------------------------------------------------------
  // Models
  // -------------------------------------------------------------------------

  async create(input: ModelInput, actor: Actor | null): Promise<ModelDefinition> {
    const adapter = await this.dependencies.database();
    const singular = assertLabel(input.singular, "singular");
    const plural = assertLabel(input.plural, "plural");
    const slug = assertSlug((input.slug ?? slugify(plural)).trim().toLowerCase());
    const icon = optionalIcon(input.icon);
    if (input.titleField !== undefined && input.titleField !== null) {
      throw CrmError.validation(
        "A new model has no fields yet; set the title field after adding one.",
      );
    }
    const now = this.now();
    const id = createId("mdl");

    const position = await adapter.transaction(async (tx) => {
      const rows = await adapter.query(tx, { table: modelsTable, select: ["position"] });
      return rows.reduce((max, row) => Math.max(max, Number(row.position ?? 0)), -1) + 1;
    });

    await this.run(adapter, [
      adapter.compile({
        kind: "insert",
        table: modelsTable,
        returning: false,
        values: {
          id,
          slug,
          singular,
          plural,
          icon,
          system: false,
          title_field: null,
          default_columns: [],
          editable_columns: [],
          position,
          revision: 1,
          archived_at: null,
          created_at: now,
          updated_at: now,
        },
      }),
      this.audit(adapter, actor, "model.created", "model", id, { slug }),
    ]);
    return this.reload(adapter, id);
  }

  async update(modelId: string, patch: ModelPatch, actor: Actor | null): Promise<ModelDefinition> {
    const adapter = await this.dependencies.database();
    const model = await adapter.transaction((tx) => requireModel(adapter, tx, modelId));
    const set: Row = {};
    const changed: string[] = [];

    if (patch.singular !== undefined) {
      set.singular = assertLabel(patch.singular, "singular");
      changed.push("singular");
    }
    if (patch.plural !== undefined) {
      set.plural = assertLabel(patch.plural, "plural");
      changed.push("plural");
    }
    if (patch.slug !== undefined) {
      if (model.system) throw CrmError.conflict("The built-in model keeps its slug.");
      set.slug = assertSlug(String(patch.slug).trim().toLowerCase());
      changed.push("slug");
    }
    if (patch.icon !== undefined) {
      set.icon = optionalIcon(patch.icon);
      changed.push("icon");
    }
    if (patch.titleField !== undefined) {
      set.title_field = titleFieldOf(model, patch.titleField);
      changed.push("titleField");
    }
    if (patch.defaultColumns !== undefined) {
      set.default_columns = defaultColumnsOf(model, patch.defaultColumns);
      changed.push("defaultColumns");
    }
    if (patch.editableColumns !== undefined) {
      set.editable_columns = editableColumnsOf(model, patch.editableColumns);
      changed.push("editableColumns");
    }
    if (changed.length === 0) return model;

    await this.commit(adapter, model, actor, "model.updated", { changed }, [
      adapter.compile({
        kind: "update",
        table: modelsTable,
        where: eq("id", model.id),
        set,
        returning: false,
      }),
    ]);
    return this.reload(adapter, model.id);
  }

  async archive(modelId: string, actor: Actor | null): Promise<ModelDefinition> {
    const adapter = await this.dependencies.database();
    const model = await adapter.transaction((tx) => requireModel(adapter, tx, modelId));
    if (model.system) throw CrmError.conflict("The built-in Clients model cannot be archived.");
    if (model.archivedAt !== null) return model;
    await this.commit(adapter, model, actor, "model.archived", {}, [
      adapter.compile({
        kind: "update",
        table: modelsTable,
        where: eq("id", model.id),
        set: { archived_at: this.now() },
        returning: false,
      }),
    ]);
    return this.reload(adapter, model.id);
  }

  async restore(modelId: string, actor: Actor | null): Promise<ModelDefinition> {
    const adapter = await this.dependencies.database();
    const model = await adapter.transaction((tx) => requireModel(adapter, tx, modelId));
    if (model.archivedAt === null) return model;
    await this.commit(adapter, model, actor, "model.restored", {}, [
      adapter.compile({
        kind: "update",
        table: modelsTable,
        where: eq("id", model.id),
        set: { archived_at: null },
        returning: false,
      }),
    ]);
    return this.reload(adapter, model.id);
  }

  /**
   * Removes an archived model that holds nothing.
   *
   * Records are never deleted by deleting their model: an administrator
   * who wants the data gone deletes the records, with the confirmation
   * that carries, and only then the empty model. A model another model's
   * relation points to stays until that field is archived.
   */
  async remove(modelId: string, actor: Actor | null): Promise<void> {
    const adapter = await this.dependencies.database();
    const model = await adapter.transaction((tx) => requireModel(adapter, tx, modelId));
    if (model.system) throw CrmError.conflict("The built-in Clients model cannot be removed.");
    if (model.archivedAt === null) {
      throw CrmError.conflict("Archive the model first; removal is for archived models.");
    }
    const [records, referrers] = await adapter.transaction(async (tx) => {
      const [count] = await adapter.query(tx, {
        table: "records",
        where: eq("model_id", model.id),
        count: true,
      });
      const others = await loadModels(adapter, tx, { includeArchived: true });
      const pointing = others
        .filter((other) => other.id !== model.id)
        .flatMap((other) =>
          activeFields(other)
            .filter((field) => field.type === "relation" && field.options.target === model.id)
            .map((field) => `${other.plural} → ${field.label}`),
        );
      return [Number(count?.count ?? 0), pointing] as const;
    });
    if (records > 0) {
      throw CrmError.conflict(
        `The model still holds ${records} record${records === 1 ? "" : "s"}; delete them first.`,
        { records },
      );
    }
    if (referrers.length > 0) {
      throw CrmError.conflict(
        `A relation still points to this model: ${referrers.join(", ")}. Archive those fields first.`,
        { referrers },
      );
    }
    await this.run(adapter, [
      adapter.compile({ kind: "delete", table: fieldsTable, where: eq("model_id", model.id) }),
      adapter.compile({ kind: "delete", table: modelsTable, where: eq("id", model.id) }),
      this.audit(adapter, actor, "model.removed", "model", model.id, { slug: model.slug }),
    ]);
  }

  // -------------------------------------------------------------------------
  // Fields
  // -------------------------------------------------------------------------

  async addField(
    modelId: string,
    input: FieldInput,
    actor: Actor | null,
  ): Promise<ModelDefinition> {
    const adapter = await this.dependencies.database();
    const model = await adapter.transaction((tx) => requireModel(adapter, tx, modelId));
    if (model.archivedAt !== null)
      throw CrmError.conflict("The model is archived; restore it to change its fields.");

    // The name is the caller's when given — the API keeps that — and the
    // label's otherwise: the panel asks for a label and nothing else.
    const given = String(input.name ?? "").trim();
    if (given === "" && input.label === undefined) {
      throw CrmError.validation('"label" is required; the field\'s name is made from it.', {
        fields: { label: "is required" },
      });
    }
    const label = input.label === undefined ? humanise(given) : assertLabel(input.label, "label");
    const type = fieldType(String(input.type));
    const options = await this.parseOptions(adapter, type.name, input.options ?? {});
    // The owner field has one name on every model — the column it stands
    // for — and a model has at most one, archived or not: two fields both
    // claiming the same column would be two answers to "whose is this?".
    const owner = isOwnerField({ type: type.name, options });
    if (owner) {
      const existing = model.fields.find(isOwnerField);
      if (existing) {
        throw CrmError.conflict(
          `${model.plural} already has an owner field, "${existing.label}"${existing.archivedAt === null ? "" : " (archived — restore it instead)"}.`,
          { fields: { options: "has an owner already" } },
        );
      }
      if (given !== "" && given !== ownerColumn) {
        throw CrmError.validation(`The owner field is always named "${ownerColumn}".`, {
          fields: { name: `has to be ${ownerColumn}` },
        });
      }
      if (
        input.required === true ||
        input.unique === true ||
        (input.defaultValue !== undefined && input.defaultValue !== null)
      ) {
        throw CrmError.validation(
          "The owner field cannot be required, unique or have a default: a record without an owner is in the pool.",
        );
      }
    }
    const name = owner
      ? ownerColumn
      : given === ""
        ? fieldNameFor(
            label,
            model.fields.map((field) => field.name),
          )
        : assertFieldName(given);
    if (model.fields.some((field) => field.name === name)) {
      throw CrmError.conflict(
        `A field named "${name}" already exists on this model (it may be archived).`,
        { fields: { name: "is already used" } },
      );
    }
    const description = optionalDescription(input.description);
    const required = input.required === true;
    const unique = input.unique === true;
    // Never indexed in `record_values`: the column has its own index.
    const indexed = !owner && (input.indexed === true || unique);
    if (unique && !type.uniqueable) {
      throw CrmError.validation(`A ${type.label.toLowerCase()} field cannot be unique.`);
    }
    if (indexed && type.index === null) {
      throw CrmError.validation(`A ${type.label.toLowerCase()} field cannot be indexed.`);
    }
    const defaultValue = parseDefault(type.name, input.defaultValue, options);

    const records = await this.countRecords(adapter, model.id);
    if (required && records > 0 && defaultValue === undefined) {
      throw CrmError.conflict(
        `${records} existing record${records === 1 ? " has" : "s have"} no value for "${label}". Give the field a default, or add it as optional and fill it in first.`,
        { records },
      );
    }
    if (required && unique && records > 1 && defaultValue !== undefined) {
      throw CrmError.conflict(
        `A required, unique field cannot be backfilled with one default on ${records} records.`,
        { records },
      );
    }

    const now = this.now();
    const id = createId("fld");
    const position = model.fields.reduce((max, field) => Math.max(max, field.position), -1) + 1;
    const statements: SqlStatement[] = [
      adapter.compile({
        kind: "insert",
        table: fieldsTable,
        returning: false,
        values: {
          id,
          model_id: model.id,
          name,
          type: type.name,
          label,
          description,
          required,
          unique,
          indexed,
          locked: false,
          default_value: defaultValue === undefined ? null : defaultValue,
          options,
          position,
          archived_at: null,
          created_at: now,
          updated_at: now,
        },
      }),
    ];
    if (required && records > 0 && defaultValue !== undefined) {
      // Backfill, so "required" is true of every record and not only of
      // the ones written after today.
      statements.push(backfillStatement(model.id, name, defaultValue));
      if (indexed)
        statements.push(
          ...reindexStatements(model.id, { id, name, type: type.name, unique, indexed }),
        );
    }
    await this.commit(
      adapter,
      model,
      actor,
      "field.created",
      { field: id, name, type: type.name },
      statements,
    );
    return this.reload(adapter, model.id);
  }

  async updateField(
    modelId: string,
    fieldId: string,
    patch: FieldPatch,
    actor: Actor | null,
  ): Promise<ModelDefinition> {
    const adapter = await this.dependencies.database();
    const model = await adapter.transaction((tx) => requireModel(adapter, tx, modelId));
    if (model.archivedAt !== null)
      throw CrmError.conflict("The model is archived; restore it to change its fields.");
    const field = fieldOf(model, fieldId);
    if (field.archivedAt !== null)
      throw CrmError.conflict("The field is archived; restore it to change it.");

    const set: Row = {};
    const changed: string[] = [];
    const statements: SqlStatement[] = [];
    const next = { ...field };

    if (patch.label !== undefined) {
      set.label = next.label = assertLabel(patch.label, "label");
      changed.push("label");
    }
    if (patch.description !== undefined) {
      set.description = next.description = optionalDescription(patch.description);
      changed.push("description");
    }

    // Type first: the options and the default are then read for the new
    // type, which is what somebody changing text → select means.
    if (patch.type !== undefined && patch.type !== field.type) {
      if (field.locked)
        throw CrmError.conflict(`"${field.label}" is a built-in field; its type cannot change.`);
      const from = fieldType(field.type);
      if (!from.convertibleTo.includes(patch.type)) {
        throw CrmError.conflict(
          `A ${from.label.toLowerCase()} field cannot become ${fieldType(patch.type).label.toLowerCase()}. It can become: ${from.convertibleTo.join(", ") || "nothing else"}.`,
        );
      }
      next.type = patch.type;
      set.type = patch.type;
      changed.push("type");
      const target = fieldType(patch.type);
      if (next.unique && !target.uniqueable) {
        set.unique = next.unique = false;
      }
      if (next.indexed && target.index === null) {
        set.indexed = next.indexed = false;
      }
    }
    const type = fieldType(next.type);

    if (patch.options !== undefined || changed.includes("type")) {
      // On a type change the old options are offered to the new type: a
      // select becoming a multi-select keeps its choices, while text
      // becoming a select is told, by the type, that it needs some.
      const raw = patch.options ?? field.options;
      next.options = await this.parseOptions(adapter, type.name, raw);
      set.options = next.options;
      changed.push("options");
      if (!changed.includes("type")) {
        await this.assertOptionsKeepValues(adapter, model, field, next.options);
      }
    }

    if (
      patch.defaultValue !== undefined ||
      changed.includes("type") ||
      changed.includes("options")
    ) {
      const raw = patch.defaultValue !== undefined ? patch.defaultValue : field.defaultValue;
      next.defaultValue = raw === null ? undefined : parseDefault(type.name, raw, next.options);
      set.default_value = next.defaultValue === undefined ? null : next.defaultValue;
      if (patch.defaultValue !== undefined) changed.push("defaultValue");
    }

    if (patch.unique !== undefined && patch.unique !== next.unique) {
      if (patch.unique && !type.uniqueable) {
        throw CrmError.validation(`A ${type.label.toLowerCase()} field cannot be unique.`);
      }
      set.unique = next.unique = patch.unique;
      changed.push("unique");
      if (patch.unique) set.indexed = next.indexed = true;
    }
    if (patch.indexed !== undefined && patch.indexed !== next.indexed) {
      if (patch.indexed && type.index === null) {
        throw CrmError.validation(`A ${type.label.toLowerCase()} field cannot be indexed.`);
      }
      if (!patch.indexed && next.unique) {
        throw CrmError.validation("A unique field is always indexed; remove the uniqueness first.");
      }
      set.indexed = next.indexed = patch.indexed;
      changed.push("indexed");
    }
    if (patch.required !== undefined && patch.required !== next.required) {
      set.required = next.required = patch.required;
      changed.push("required");
    }

    // Whether a field is the owner is decided when it is made: turning it
    // on would move every record's owner into a column that has another
    // answer already, and turning it off would leave the answer nowhere.
    if (isOwnerField(field) !== isOwnerField(next)) {
      throw CrmError.conflict(
        `Whether "${field.label}" is the owner field is decided when the field is created.`,
      );
    }
    if (
      isOwnerField(next) &&
      (next.required || next.unique || next.indexed || next.defaultValue !== undefined)
    ) {
      throw CrmError.validation(
        "The owner field cannot be required, unique, indexed or have a default: a record without an owner is in the pool.",
      );
    }

    if (changed.length === 0) return model;

    // Now the data. Each check reads what is stored and either refuses or
    // adds the statements that bring the stored values to the new shape.
    if (changed.includes("type")) {
      statements.push(...(await this.convertValues(adapter, model, field, next)));
    }
    if (next.required && !field.required) {
      const missing = await this.countMissing(adapter, model.id, field.name);
      if (missing > 0 && next.defaultValue === undefined) {
        throw CrmError.conflict(
          `${missing} record${missing === 1 ? " has" : "s have"} no value for "${next.label}". Fill them in, or give the field a default.`,
          { records: missing },
        );
      }
      if (missing > 0)
        statements.push(backfillStatement(model.id, field.name, next.defaultValue as JsonValue));
    }
    if (next.unique && (!field.unique || changed.includes("type"))) {
      const duplicates = await this.duplicates(adapter, model.id, field.name);
      if (duplicates.length > 0) {
        throw CrmError.conflict(
          `"${next.label}" cannot be unique: ${duplicates.length === 1 ? "a value appears" : `${duplicates.length} values appear`} more than once (${duplicates
            .slice(0, 5)
            .map((entry) => `"${entry.value}" ×${entry.count}`)
            .join(", ")}).`,
          { duplicates },
        );
      }
    }
    const reindex =
      next.indexed !== field.indexed ||
      next.unique !== field.unique ||
      changed.includes("type") ||
      (next.required && !field.required && next.indexed);
    if (reindex) {
      statements.push(
        ...reindexStatements(model.id, {
          id: field.id,
          name: field.name,
          type: next.type,
          unique: next.unique,
          indexed: next.indexed,
        }),
      );
    }

    statements.push(
      adapter.compile({
        kind: "update",
        table: fieldsTable,
        where: eq("id", field.id),
        set: { ...set, updated_at: this.now() },
        returning: false,
      }),
    );
    await this.commit(
      adapter,
      model,
      actor,
      "field.updated",
      { field: field.id, name: field.name, changed },
      statements,
    );
    return this.reload(adapter, model.id);
  }

  async archiveField(
    modelId: string,
    fieldId: string,
    actor: Actor | null,
  ): Promise<ModelDefinition> {
    const adapter = await this.dependencies.database();
    const model = await adapter.transaction((tx) => requireModel(adapter, tx, modelId));
    const field = fieldOf(model, fieldId);
    if (field.locked)
      throw CrmError.conflict(
        `"${field.label}" is a built-in field the product reads; it cannot be archived.`,
      );
    if (field.archivedAt !== null) return model;

    const statements: SqlStatement[] = [
      adapter.compile({
        kind: "update",
        table: fieldsTable,
        where: eq("id", field.id),
        set: { archived_at: this.now(), updated_at: this.now() },
        returning: false,
      }),
    ];
    // The model must not name a field that is no longer there.
    const modelSet: Row = {};
    if (model.titleField === field.name) modelSet.title_field = null;
    if (model.defaultColumns.includes(field.name)) {
      modelSet.default_columns = model.defaultColumns.filter((name) => name !== field.name);
    }
    if (model.editableColumns.includes(field.name)) {
      modelSet.editable_columns = model.editableColumns.filter((name) => name !== field.name);
    }
    if (Object.keys(modelSet).length > 0) {
      statements.push(
        adapter.compile({
          kind: "update",
          table: modelsTable,
          where: eq("id", model.id),
          set: modelSet,
          returning: false,
        }),
      );
    }
    await this.commit(
      adapter,
      model,
      actor,
      "field.archived",
      { field: field.id, name: field.name },
      statements,
    );
    return this.reload(adapter, model.id);
  }

  async restoreField(
    modelId: string,
    fieldId: string,
    actor: Actor | null,
  ): Promise<ModelDefinition> {
    const adapter = await this.dependencies.database();
    const model = await adapter.transaction((tx) => requireModel(adapter, tx, modelId));
    const field = fieldOf(model, fieldId);
    if (field.archivedAt === null) return model;
    await this.commit(
      adapter,
      model,
      actor,
      "field.restored",
      { field: field.id, name: field.name },
      [
        adapter.compile({
          kind: "update",
          table: fieldsTable,
          where: eq("id", field.id),
          set: { archived_at: null, updated_at: this.now() },
          returning: false,
        }),
      ],
    );
    return this.reload(adapter, model.id);
  }

  /**
   * Deletes an archived field and its values from every record.
   *
   * The one schema change that loses data, and it is two steps away from
   * a working field on purpose: archive first (reversible, the values
   * stay), then remove (not reversible, the values go).
   */
  async removeField(
    modelId: string,
    fieldId: string,
    actor: Actor | null,
  ): Promise<ModelDefinition> {
    const adapter = await this.dependencies.database();
    const model = await adapter.transaction((tx) => requireModel(adapter, tx, modelId));
    const field = fieldOf(model, fieldId);
    if (field.locked)
      throw CrmError.conflict(`"${field.label}" is a built-in field; it cannot be removed.`);
    if (field.archivedAt === null) {
      throw CrmError.conflict("Archive the field first; removal is for archived fields.");
    }
    await this.commit(
      adapter,
      model,
      actor,
      "field.removed",
      { field: field.id, name: field.name },
      [
        adapter.compile({
          kind: "delete",
          table: "record_values",
          where: eq("field_id", field.id),
        }),
        adapter.compile({
          kind: "delete",
          table: "record_relations",
          where: eq("field_id", field.id),
        }),
        {
          sql: `UPDATE "records" SET "data" = json_remove("data", ?) WHERE "model_id" = ?`,
          values: [jsonPath(field.name), model.id],
        },
        adapter.compile({ kind: "delete", table: fieldsTable, where: eq("id", field.id) }),
      ],
    );
    return this.reload(adapter, model.id);
  }

  /** `order` lists every active field's id, in the order wanted. */
  async reorderFields(
    modelId: string,
    order: string[],
    actor: Actor | null,
  ): Promise<ModelDefinition> {
    const adapter = await this.dependencies.database();
    const model = await adapter.transaction((tx) => requireModel(adapter, tx, modelId));
    const active = activeFields(model).map((field) => field.id);
    const wanted = [...new Set(order)];
    if (wanted.length !== active.length || !active.every((id) => wanted.includes(id))) {
      throw CrmError.validation(
        '"order" has to list every active field of the model exactly once.',
      );
    }
    const now = this.now();
    await this.commit(
      adapter,
      model,
      actor,
      "fields.reordered",
      {},
      wanted.map((id, position) =>
        adapter.compile({
          kind: "update",
          table: fieldsTable,
          where: eq("id", id),
          set: { position, updated_at: now },
          returning: false,
        }),
      ),
    );
    return this.reload(adapter, model.id);
  }

  // -------------------------------------------------------------------------
  // Checks against the stored data
  // -------------------------------------------------------------------------

  private async parseOptions(
    adapter: DatabaseAdapter,
    type: string,
    raw: JsonObject,
  ): Promise<JsonObject> {
    const definition = fieldType(type);
    const options = definition.parseOptions(raw);
    if (type === "relation") {
      // The target is stored by id, so a slug change later breaks nothing.
      const target = await adapter.transaction((tx) =>
        loadModel(adapter, tx, String(options.target)),
      );
      if (!target || target.archivedAt !== null) {
        throw CrmError.validation(
          `"options.target" has to name an active model; "${String(options.target)}" is not one.`,
        );
      }
      options.target = target.id;
    }
    return options;
  }

  /** A choice removed from a select, or a relation narrowed, must not strand a value. */
  private async assertOptionsKeepValues(
    adapter: DatabaseAdapter,
    model: ModelDefinition,
    field: FieldDefinition,
    options: JsonObject,
  ): Promise<void> {
    if (field.type === "select" || field.type === "multiselect") {
      const before = choiceValues(field.options);
      const after = new Set(choiceValues(options));
      const removed = before.filter((value) => !after.has(value));
      if (removed.length === 0) return;
      const path = jsonPath(field.name);
      const sql =
        field.type === "select"
          ? `SELECT COUNT(*) AS n FROM "records" WHERE "model_id" = ? AND json_extract("data", ?) IN (SELECT value FROM json_each(?))`
          : `SELECT COUNT(*) AS n FROM "records" WHERE "model_id" = ? AND EXISTS (SELECT 1 FROM json_each("data", ?) WHERE value IN (SELECT value FROM json_each(?)))`;
      const [result] = await adapter.batch([
        { sql, values: [model.id, path, JSON.stringify(removed)] },
      ]);
      const count = Number(result?.rows[0]?.n ?? 0);
      if (count > 0) {
        throw CrmError.conflict(
          `${count} record${count === 1 ? " uses" : "s use"} a choice you are removing (${removed.join(", ")}). Change those records first.`,
          { records: count, removed },
        );
      }
      return;
    }
    if (field.type === "relation") {
      const [links] = await adapter.transaction((tx) =>
        adapter.query(tx, {
          table: "record_relations",
          where: eq("field_id", field.id),
          count: true,
        }),
      );
      const count = Number(links?.count ?? 0);
      if (options.target !== field.options.target && count > 0) {
        throw CrmError.conflict(
          `${count} link${count === 1 ? "" : "s"} already point at the current target; the target cannot change while they exist.`,
          { links: count },
        );
      }
      if (field.options.multiple === true && options.multiple !== true && count > 0) {
        const [result] = await adapter.batch([
          {
            sql: `SELECT COUNT(*) AS n FROM (SELECT "record_id" FROM "record_relations" WHERE "field_id" = ? GROUP BY "record_id" HAVING COUNT(*) > 1)`,
            values: [field.id],
          },
        ]);
        const many = Number(result?.rows[0]?.n ?? 0);
        if (many > 0) {
          throw CrmError.conflict(
            `${many} record${many === 1 ? " links" : "s link"} to more than one target; the relation cannot become single while they do.`,
            { records: many },
          );
        }
      }
    }
  }

  /**
   * Re-reads every stored value as the new type and writes back the ones
   * whose representation changed. Refused — with the records that do not
   * fit — rather than converting what can be converted and leaving the rest.
   */
  private async convertValues(
    adapter: DatabaseAdapter,
    model: ModelDefinition,
    field: FieldDefinition,
    next: FieldDefinition,
  ): Promise<SqlStatement[]> {
    const type = fieldType(next.type);
    const rows = await adapter.transaction((tx) =>
      adapter.query(tx, {
        table: "records",
        select: ["id", `data.${field.name}`],
        where: and(eq("model_id", model.id), ne(`data.${field.name}`, null)),
        limit: conversionLimit + 1,
      }),
    );
    if (rows.length > conversionLimit) {
      throw CrmError.conflict(
        `More than ${conversionLimit} records hold a value for "${field.label}"; a type change that large is not done online.`,
      );
    }
    const statements: SqlStatement[] = [];
    const conflicts: { id: string; message: string }[] = [];
    for (const row of rows) {
      const id = String(row.id);
      const stored = row[`data.${field.name}`] as JsonValue;
      try {
        const parsed = type.parse(stored, next.options);
        if (JSON.stringify(parsed) !== JSON.stringify(stored)) {
          statements.push({
            sql: `UPDATE "records" SET "data" = json_set("data", ?, json(?)) WHERE "id" = ?`,
            values: [jsonPath(field.name), JSON.stringify(parsed), id],
          });
        }
      } catch (error) {
        if (!(error instanceof FieldValueError)) throw error;
        conflicts.push({ id, message: error.message });
      }
    }
    if (conflicts.length > 0) {
      throw CrmError.conflict(
        `${conflicts.length} record${conflicts.length === 1 ? " cannot" : "s cannot"} be read as ${type.label.toLowerCase()}: ${conflicts
          .slice(0, 3)
          .map((entry) => `${entry.id} ${entry.message}`)
          .join("; ")}${conflicts.length > 3 ? "; …" : ""}.`,
        { conflicts: conflicts.slice(0, 20), count: conflicts.length },
      );
    }
    return statements;
  }

  private async countRecords(adapter: DatabaseAdapter, modelId: string): Promise<number> {
    const [count] = await adapter.transaction((tx) =>
      adapter.query(tx, { table: "records", where: eq("model_id", modelId), count: true }),
    );
    return Number(count?.count ?? 0);
  }

  private async countMissing(
    adapter: DatabaseAdapter,
    modelId: string,
    name: string,
  ): Promise<number> {
    const [count] = await adapter.transaction((tx) =>
      adapter.query(tx, {
        table: "records",
        where: and(eq("model_id", modelId), eq(`data.${name}`, null)),
        count: true,
      }),
    );
    return Number(count?.count ?? 0);
  }

  private async duplicates(
    adapter: DatabaseAdapter,
    modelId: string,
    name: string,
  ): Promise<{ value: string; count: number }[]> {
    const [result] = await adapter.batch([
      {
        sql: `SELECT CAST(json_extract("data", ?) AS TEXT) AS v, COUNT(*) AS n FROM "records" WHERE "model_id" = ? AND json_extract("data", ?) IS NOT NULL GROUP BY v HAVING n > 1 ORDER BY n DESC LIMIT 20`,
        values: [jsonPath(name), modelId, jsonPath(name)],
      },
    ]);
    return (result?.rows ?? []).map((row) => ({ value: String(row.v), count: Number(row.n) }));
  }

  // -------------------------------------------------------------------------
  // Plumbing
  // -------------------------------------------------------------------------

  /** The change, the revision bump and the audit line: one batch. */
  private async commit(
    adapter: DatabaseAdapter,
    model: ModelDefinition,
    actor: Actor | null,
    action: string,
    details: JsonObject,
    statements: SqlStatement[],
  ): Promise<void> {
    const now = this.now();
    await this.run(adapter, [
      ...statements,
      {
        sql: `UPDATE "models" SET "revision" = "revision" + 1, "updated_at" = ? WHERE "id" = ?`,
        values: [now.getTime(), model.id],
      },
      this.audit(adapter, actor, action, "model", model.id, {
        ...details,
        revision: model.revision + 1,
      }),
    ]);
  }

  private async run(adapter: DatabaseAdapter, statements: SqlStatement[]): Promise<void> {
    try {
      await adapter.batch(statements);
    } catch (error) {
      throw translate(error);
    }
  }

  private audit(
    adapter: DatabaseAdapter,
    actor: Actor | null,
    action: string,
    subjectType: string,
    subjectId: string,
    details: JsonObject,
  ): SqlStatement {
    const mutation: Mutation = {
      kind: "insert",
      table: auditTable,
      returning: false,
      values: auditRow({ action, actor, subjectType, subjectId, details }, this.now()),
    };
    return adapter.compile(mutation);
  }

  private reload(adapter: DatabaseAdapter, id: string): Promise<ModelDefinition> {
    return adapter.transaction((tx) => requireModel(adapter, tx, id));
  }
}

/** The most values a type change rewrites in one batch. */
const conversionLimit = 1000;

// ---------------------------------------------------------------------------
// Statements
// ---------------------------------------------------------------------------

/** `$."name"` — the name was validated to be a plain identifier, the quotes are belt and braces. */
function jsonPath(name: string): string {
  return `$."${name.replaceAll('"', "")}"`;
}

function backfillStatement(modelId: string, name: string, value: JsonValue): SqlStatement {
  return {
    sql: `UPDATE "records" SET "data" = json_set("data", ?, json(?)) WHERE "model_id" = ? AND json_extract("data", ?) IS NULL`,
    values: [jsonPath(name), JSON.stringify(value), modelId, jsonPath(name)],
  };
}

/**
 * Rebuilds a field's rows in `record_values` from the JSON, set-based: one
 * DELETE and one INSERT … SELECT whatever the number of records, so a
 * field becoming indexed on ten thousand records is two statements and not
 * ten thousand. The unique index on `(field_id, unique_key)` fires inside
 * the INSERT when duplicates exist, which is also why the caller checks for
 * them first — to answer with the values rather than with a bare 409.
 */
function reindexStatements(
  modelId: string,
  field: {
    id: string;
    name: string;
    type: string;
    unique: boolean;
    indexed: boolean;
  },
): SqlStatement[] {
  const statements: SqlStatement[] = [
    { sql: `DELETE FROM "record_values" WHERE "field_id" = ?`, values: [field.id] },
  ];
  if (!field.indexed) return statements;
  const kind = fieldType(field.type).index;
  if (kind === null) return statements;
  const path = jsonPath(field.name);
  const text = kind === "text" ? `CAST(json_extract("data", ?) AS TEXT)` : "NULL";
  const num = kind === "number" ? `CAST(json_extract("data", ?) AS REAL)` : "NULL";
  const key = field.unique ? `CAST(json_extract("data", ?) AS TEXT)` : "NULL";
  const values: unknown[] = [field.id];
  if (kind === "text") values.push(path);
  if (kind === "number") values.push(path);
  if (field.unique) values.push(path);
  values.push(modelId, path);
  statements.push({
    sql: `INSERT INTO "record_values" ("record_id", "field_id", "value_text", "value_number", "unique_key") SELECT "id", ?, ${text}, ${num}, ${key} FROM "records" WHERE "model_id" = ? AND json_extract("data", ?) IS NOT NULL`,
    values,
  });
  return statements;
}

// ---------------------------------------------------------------------------
// Readers
// ---------------------------------------------------------------------------

function fieldOf(model: ModelDefinition, fieldId: string): FieldDefinition {
  const field = model.fields.find((entry) => entry.id === fieldId || entry.name === fieldId);
  if (!field) throw CrmError.notFound("No such field on this model.");
  return field;
}

function optionalIcon(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw CrmError.validation('"icon" has to be a string.');
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (!/^[a-z0-9-]{1,50}$/.test(trimmed)) {
    throw CrmError.validation('"icon" has to be an icon name such as "building".');
  }
  return trimmed;
}

function optionalDescription(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw CrmError.validation('"description" has to be a string.');
  const trimmed = value.trim();
  if (trimmed.length > 500)
    throw CrmError.validation('"description" cannot be longer than 500 characters.');
  return trimmed.length === 0 ? null : trimmed;
}

/** Types whose value reads as a row's name. */
const titleTypes = new Set([
  "text",
  "textarea",
  "email",
  "phone",
  "url",
  "select",
  "number",
  "date",
  "datetime",
]);

function titleFieldOf(model: ModelDefinition, value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string")
    throw CrmError.validation('"titleField" has to be a field name or null.');
  const field = activeFields(model).find((entry) => entry.name === value);
  if (!field)
    throw CrmError.validation(`"titleField": the model has no active field named "${value}".`);
  if (!titleTypes.has(field.type)) {
    throw CrmError.validation(`"titleField": a ${field.type} field cannot name a record.`);
  }
  return field.name;
}

function defaultColumnsOf(model: ModelDefinition, value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw CrmError.validation('"defaultColumns" has to be an array of field names.');
  }
  const names = new Set(activeFields(model).map((field) => field.name));
  if (model.system) {
    names.add("lifecycle");
    names.add("external_id");
  }
  const columns = [...new Set(value as string[])];
  for (const name of columns) {
    if (!names.has(name))
      throw CrmError.validation(`"defaultColumns": the model has no active field named "${name}".`);
  }
  if (columns.length > 12)
    throw CrmError.validation('"defaultColumns" cannot list more than 12 columns.');
  return columns;
}

/**
 * The columns a table may change in place.
 *
 * Fields only — rows in `fields`. Clients' `lifecycle` and `external_id`
 * are columns the SaaS writes and a form never does, so a table cannot
 * either. Nothing else is decided here: who may change what is the
 * record's `PATCH`, asked again with the row in hand.
 */
function editableColumnsOf(model: ModelDefinition, value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw CrmError.validation('"editableColumns" has to be an array of field names.');
  }
  const names = new Set(activeFields(model).map((field) => field.name));
  const columns = [...new Set(value as string[])];
  for (const name of columns) {
    if (model.system && (name === "lifecycle" || name === "external_id")) {
      throw CrmError.validation(
        `"editableColumns": "${name}" is written by the SaaS, never by hand.`,
      );
    }
    if (!names.has(name))
      throw CrmError.validation(
        `"editableColumns": the model has no active field named "${name}".`,
      );
  }
  if (columns.length > 12)
    throw CrmError.validation('"editableColumns" cannot list more than 12 columns.');
  return columns;
}

function parseDefault(
  type: string,
  raw: JsonValue | undefined,
  options: JsonObject,
): JsonValue | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (type === "relation") throw CrmError.validation("A relation cannot have a default value.");
  if (type === "user")
    throw CrmError.validation("A team member field cannot have a default value.");
  try {
    return fieldType(type).parse(raw, options);
  } catch (error) {
    if (error instanceof FieldValueError) {
      throw CrmError.validation(`"defaultValue" ${error.message}.`);
    }
    throw error;
  }
}

function choiceValues(options: JsonObject): string[] {
  const raw = options.options;
  if (!Array.isArray(raw)) return [];
  return raw.map((entry) =>
    typeof entry === "string" ? entry : String((entry as { value?: unknown }).value ?? ""),
  );
}

/** `next_contact_at` → `Next contact at`. */
function humanise(name: string): string {
  const words = name.replaceAll("_", " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** A driver error from a schema batch, as the 409 it is. */
function translate(error: unknown): unknown {
  const message = error instanceof Error ? error.message : String(error);
  if (/UNIQUE constraint failed: models\.slug|uniq_models_slug/.test(message)) {
    return CrmError.conflict("A model with this slug already exists.", {
      fields: { slug: "is already used" },
    });
  }
  if (
    /UNIQUE constraint failed: fields\.model_id, fields\.name|uniq_fields_model_id__name/.test(
      message,
    )
  ) {
    return CrmError.conflict("A field with this name already exists on the model.", {
      fields: { name: "is already used" },
    });
  }
  if (
    /UNIQUE constraint failed: record_values\.field_id, record_values\.unique_key|uniq_record_values_field_id__unique_key/.test(
      message,
    )
  ) {
    return CrmError.conflict(
      "The field cannot be unique: the same value appears on more than one record.",
    );
  }
  return error;
}
