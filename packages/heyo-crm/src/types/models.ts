import type { JsonObject, JsonValue } from "./json";
import type { PanelFieldType } from "./panel";

/**
 * A model as the engine holds it: the `models` row with its `fields` rows
 * hydrated.
 *
 * This is the CRM's counterpart of a Heyo CMS collection definition. The
 * difference is where it comes from — a table rather than
 * `heyo-cms.config.ts` — and what it never does: produce DDL. Every record
 * of every model lives in the same `records` table, and the definition only
 * says how to read, validate and index the JSON in it.
 */
export interface ModelDefinition {
  id: string;
  slug: string;
  singular: string;
  plural: string;
  icon: string | null;
  /** The built-in Clients model. */
  system: boolean;
  titleField: string | null;
  defaultColumns: string[];
  /**
   * The columns that can be changed in the table, without opening the
   * record. Presentation only: the write is the record's own `PATCH`.
   */
  editableColumns: string[];
  position: number;
  /** Bumped by every schema change; a stale form is refused by it. */
  revision: number;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Every field, archived ones included, in position order. */
  fields: FieldDefinition[];
}

export interface FieldDefinition {
  id: string;
  modelId: string;
  name: string;
  type: PanelFieldType;
  label: string;
  description: string | null;
  required: boolean;
  unique: boolean;
  indexed: boolean;
  /** Name, type and existence are fixed; label, description and options are not. */
  locked: boolean;
  defaultValue: JsonValue | undefined;
  options: JsonObject;
  position: number;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * What the panel is told about a field type, so the schema editor can show
 * the constraints of each — which may be unique, which can be indexed,
 * which carry choices or a target — without a copy of the vocabulary.
 */
export interface FieldTypeDescription {
  type: PanelFieldType;
  label: string;
  description: string;
  unique: boolean;
  indexed: boolean;
  /**
   * `select`/`multiselect` carry choices; `relation` a target model;
   * `member` (a team member) whether it is the record's owner.
   */
  options: "none" | "choices" | "relation" | "member";
  /** Types this one may be changed into; the change re-validates every value. */
  convertibleTo: PanelFieldType[];
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

export interface ModelInput {
  singular: string;
  plural: string;
  slug?: string;
  icon?: string | null;
  titleField?: string | null;
  defaultColumns?: string[];
  editableColumns?: string[];
}

export type ModelPatch = Partial<ModelInput>;

export interface FieldInput {
  /** The key in every record. Made from the label when omitted. */
  name?: string;
  type: PanelFieldType;
  label?: string;
  description?: string | null;
  required?: boolean;
  unique?: boolean;
  indexed?: boolean;
  defaultValue?: JsonValue;
  options?: JsonObject;
}

export type FieldPatch = Partial<Omit<FieldInput, "name">>;
