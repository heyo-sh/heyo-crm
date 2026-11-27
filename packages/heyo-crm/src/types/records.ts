import type { Actor } from "./actor";
import type { JsonObject, JsonValue } from "./json";
import type { FieldInput, FieldPatch, ModelDefinition, ModelInput, ModelPatch } from "./models";
import type { Comparator } from "./query";
import type { TimelineEntry } from "./timeline";

/**
 * `crm.models` and `crm.records`: the typed local API over the schema and
 * the data. Interfaces rather than the classes, so the
 * public surface is what these say and not every method the engine grew.
 */
export interface CrmModels {
  list(options?: { includeArchived?: boolean }): Promise<ModelDefinition[]>;
  get(idOrSlug: string): Promise<ModelDefinition | null>;
  create(input: ModelInput, actor: Actor | null): Promise<ModelDefinition>;
  update(modelId: string, patch: ModelPatch, actor: Actor | null): Promise<ModelDefinition>;
  archive(modelId: string, actor: Actor | null): Promise<ModelDefinition>;
  restore(modelId: string, actor: Actor | null): Promise<ModelDefinition>;
  remove(modelId: string, actor: Actor | null): Promise<void>;
  addField(modelId: string, input: FieldInput, actor: Actor | null): Promise<ModelDefinition>;
  updateField(
    modelId: string,
    fieldId: string,
    patch: FieldPatch,
    actor: Actor | null,
  ): Promise<ModelDefinition>;
  archiveField(modelId: string, fieldId: string, actor: Actor | null): Promise<ModelDefinition>;
  restoreField(modelId: string, fieldId: string, actor: Actor | null): Promise<ModelDefinition>;
  removeField(modelId: string, fieldId: string, actor: Actor | null): Promise<ModelDefinition>;
  reorderFields(modelId: string, order: string[], actor: Actor | null): Promise<ModelDefinition>;
}

export type RecordSource = "panel" | "api" | "import" | "saas" | "cli";

export interface RecordWriteOptions {
  source: RecordSource;
  /** The engine's own code is calling; `external_id` may be set from a session. */
  trusted?: boolean;
}

export interface RecordFilter {
  field: string;
  op: Comparator;
  value?: JsonValue;
}

export interface RecordListOptions {
  search?: string;
  filter?: RecordFilter[];
  /** `me`, `none`, or a user id. */
  owner?: string;
  /** Administrators only; a salesperson always gets `exclude`. */
  archived?: "exclude" | "only" | "all";
  /** A saved view of the built-in model. */
  view?: "to-contact" | "registered";
  /**
   * The records one CSV import created or updated, by its id. Needs
   * `imports:read`. Read from the import's row results, so a record the
   * import only matched and skipped is not one of them.
   */
  import?: string;
  /** The records an allocation batch moved, by its id. Needs `allocations:read`. */
  batch?: string;
  ids?: string[];
  /** `updated_at`, `-updated_at`, a field name. */
  sort?: string;
  limit?: number;
  offset?: number;
  count?: boolean;
}

export interface RelatedRecord {
  id: string;
  model: string;
  title: string | null;
  archived: boolean;
}

/** A record as the API answers it: the data flat, the system columns beside it. */
export type PublicRecord = Record<string, JsonValue>;

export interface RecordPage {
  records: PublicRecord[];
  /**
   * The targets of the page's relation values, by id, as far as the caller
   * may see them — and the people its team member fields name, owner
   * included, as `model: "users"`.
   */
  related: Record<string, RelatedRecord>;
  limit: number;
  offset: number;
  total: number | null;
  hasNextPage: boolean;
}

export interface RecordCreateInput {
  data: JsonObject;
  ownerId?: string | null;
  externalId?: string | null;
  schemaRevision?: number;
}

export interface RecordUpdateInput {
  data: JsonObject;
  externalId?: string | null;
  version?: number;
  schemaRevision?: number;
}

export type BulkAction = "archive" | "restore" | "update";

/**
 * A bulk operation: on named ids, or on everything a list query matches.
 *
 * The two scopes are "selection of the page" and "all matching": `ids` is
 * what the checkboxes hold, `all` is the query the table was
 * showing, and the engine runs the second against the whole result, not
 * the page. At most 1000 records change per call; `remaining` says how many
 * more the same call would reach, so a caller loops rather than guesses.
 */
export interface BulkInput {
  action: BulkAction;
  ids?: string[];
  all?: Omit<RecordListOptions, "ids" | "sort" | "limit" | "offset" | "count">;
  /**
   * `update` only: the fields every record in the scope is set to, read
   * the way a record's own `PATCH` reads `data`. The model's owner field
   * among them moves the records as allocations, one batch per previous
   * owner. A unique field cannot be set to one value on many records.
   */
  data?: JsonObject;
}

export interface BulkResult {
  affected: number;
  remaining: number;
}

export interface CrmRecords {
  list(actor: Actor, model: ModelDefinition, options?: RecordListOptions): Promise<RecordPage>;
  get(
    actor: Actor,
    model: ModelDefinition,
    id: string,
  ): Promise<{ record: PublicRecord; related: Record<string, RelatedRecord> } | null>;
  /** The record's history, newest first. `null` when the caller may not see the record. */
  timeline(
    actor: Actor,
    model: ModelDefinition,
    id: string,
    options?: { limit?: number },
  ): Promise<TimelineEntry[] | null>;
  create(
    actor: Actor,
    model: ModelDefinition,
    input: RecordCreateInput,
    options: RecordWriteOptions,
  ): Promise<PublicRecord>;
  update(
    actor: Actor,
    model: ModelDefinition,
    id: string,
    input: RecordUpdateInput,
    options: RecordWriteOptions,
  ): Promise<PublicRecord>;
  archive(
    actor: Actor,
    model: ModelDefinition,
    id: string,
    options: RecordWriteOptions,
  ): Promise<PublicRecord>;
  restore(
    actor: Actor,
    model: ModelDefinition,
    id: string,
    options: RecordWriteOptions,
  ): Promise<PublicRecord>;
  remove(
    actor: Actor,
    model: ModelDefinition,
    id: string,
    options: RecordWriteOptions,
  ): Promise<void>;
  bulk(
    actor: Actor,
    model: ModelDefinition,
    input: BulkInput,
    options: RecordWriteOptions,
  ): Promise<BulkResult>;
}
