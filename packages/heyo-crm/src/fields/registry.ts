import { CrmError } from "../errors";
import type { JsonObject, JsonValue } from "../types/json";
import type { FieldTypeDescription } from "../types/models";
import type { PanelFieldType } from "../types/panel";

/**
 * The vocabulary of field types.
 *
 * Heyo CMS's `fields/registry.ts`, with one change: a definition here is
 * hydrated from a row in `fields`, not from a call in a configuration file.
 * What stays is the shape of the contract — one object per type that knows how
 * to validate its options, parse a value and say how the value is indexed — so
 * a new type is one definition, not an implementation in the validator, another
 * in the list screen and a third in the form. (`field-input.tsx` in the panel
 * maps the same names to controls; it is the one place outside this file that
 * knows them.)
 *
 * No Zod: the engine has no runtime dependencies, and the options of these
 * types are small enough to check by hand with better messages.
 */
export interface FieldTypeDefinition {
  name: PanelFieldType;
  label: string;
  description: string;
  /**
   * Which `record_values` column a value is mirrored into when the field is
   * unique or indexed. `null` for types whose values are not scalars.
   */
  index: "text" | "number" | null;
  /** Whether `unique` may be set. */
  uniqueable: boolean;
  /** Types this one may be converted to; every stored value is re-parsed. */
  convertibleTo: PanelFieldType[];
  /** Which kind of extra options the panel's editor asks for. */
  options: FieldTypeDescription["options"];
  /** Normalises the options, refusing what cannot be. */
  parseOptions(raw: JsonObject): JsonObject;
  /**
   * Parses one value. `null` is "empty" and never reaches here; a value that
   * cannot be read for this type throws a `FieldValueError` with a sentence
   * the form can show under the control.
   */
  parse(value: JsonValue, options: JsonObject): JsonValue;
  /**
   * The string two values are compared by for uniqueness. Defaults to the
   * parsed value as a string; `email` lowercases first.
   */
  uniqueKey?(value: JsonValue, options: JsonObject): string;
}

/** A value that does not fit its field: the message is for the form. */
export class FieldValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FieldValueError";
  }
}

const registry = new Map<string, FieldTypeDefinition>();

export function defineFieldType(type: FieldTypeDefinition): FieldTypeDefinition {
  const existing = registry.get(type.name);
  if (existing !== undefined && existing !== type) {
    throw new Error(`A different field type named "${type.name}" is already registered.`);
  }
  registry.set(type.name, type);
  return type;
}

export function fieldType(name: string): FieldTypeDefinition {
  const type = registry.get(name);
  if (!type) {
    throw CrmError.validation(
      `"${name}" is not a field type. Use one of ${registeredFieldTypes().join(", ")}.`,
    );
  }
  return type;
}

export function registeredFieldTypes(): string[] {
  return [...registry.keys()];
}

/** What `GET /panel` lists, so the schema editor shows each type's limits. */
export function describeFieldTypes(): FieldTypeDescription[] {
  return [...registry.values()].map((type) => ({
    type: type.name,
    label: type.label,
    description: type.description,
    unique: type.uniqueable,
    indexed: type.index !== null,
    options: type.options,
    convertibleTo: [...type.convertibleTo],
  }));
}
