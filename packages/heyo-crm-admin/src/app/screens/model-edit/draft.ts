import type {
  FieldDefinition,
  FieldTypeDescription,
  ModelDefinition,
  PanelFieldType,
} from "@heyo-sh/heyo-crm/types";

import { sameValue } from "../../lib/value";

// ---------------------------------------------------------------------------
// The draft
// ---------------------------------------------------------------------------

/**
 * A field as the screen edits it: every control's value, as the control
 * holds it. `key` is what React and the error map know the row by — the
 * field's id, or a made-up one until a new field has been created.
 */
export interface FieldDraft {
  key: string;
  id: string | null;
  name: string | null;
  locked: boolean;
  type: PanelFieldType;
  label: string;
  description: string;
  required: boolean;
  unique: boolean;
  indexed: boolean;
  choices: string;
  target: string;
  multiple: boolean;
  /** A team member field that is the record's owner (`owner_id`). */
  owner: boolean;
  min: string;
  max: string;
  integer: boolean;
  maxLength: string;
  /** The stored options, so a key this screen does not edit (`rows`, `placeholder`) survives. */
  stored: Record<string, unknown>;
}

export interface SettingsDraft {
  singular: string;
  plural: string;
  slug: string;
  icon: string;
  /** `""` for none: the select's own value for "nothing". */
  titleField: string;
}

export interface Draft {
  settings: SettingsDraft;
  /** Active fields and new ones, in the order wanted. */
  fields: FieldDraft[];
}

/** The error map's key for the model's own settings: its names, icon, address and title. */
export const settingsKey = "settings";

const settingLabels: Record<string, string> = {
  singular: "singular",
  plural: "plural",
  slug: "address",
  icon: "icon",
  titleField: "title field",
};

export function activeFields(model: ModelDefinition): FieldDefinition[] {
  return model.fields.filter((field) => field.archivedAt === null);
}

export function draftOf(field: FieldDefinition, key: string = field.id): FieldDraft {
  const options = field.options as Record<string, unknown>;
  return {
    key,
    id: field.id,
    name: field.name,
    locked: field.locked,
    type: field.type,
    label: field.label,
    description: field.description ?? "",
    required: field.required,
    unique: field.unique,
    indexed: field.indexed,
    choices: choicesText(options.options),
    target: typeof options.target === "string" ? options.target : "",
    multiple: options.multiple === true,
    owner: field.type === "user" && options.owner === true,
    min: numberText(options.min),
    max: numberText(options.max),
    integer: options.integer === true,
    maxLength: numberText(options.maxLength),
    stored: options,
  };
}

export function blankField(key: string, target: string, type: PanelFieldType = "text"): FieldDraft {
  return {
    key,
    id: null,
    name: null,
    locked: false,
    type,
    label: "",
    description: "",
    required: false,
    unique: false,
    indexed: false,
    choices: "",
    target,
    multiple: false,
    owner: false,
    min: "",
    max: "",
    integer: false,
    maxLength: "",
    stored: {},
  };
}

export function settingsOf(model: ModelDefinition): SettingsDraft {
  return {
    singular: model.singular,
    plural: model.plural,
    slug: model.slug,
    icon: model.icon ?? "table",
    titleField: model.titleField ?? "",
  };
}

export function draftOfModel(model: ModelDefinition): Draft {
  return {
    settings: settingsOf(model),
    fields: activeFields(model).map((field) => draftOf(field)),
  };
}

/**
 * The field as the engine would be sent it: trimmed, the rules the type
 * cannot have switched off, the options the type takes. Both sides of
 * every "has this changed?" go through it, so a choice list read back from
 * the server and the same list typed in compare equal.
 */
export function bodyOf(field: FieldDraft, types: FieldTypeDescription[]) {
  const type = types.find((entry) => entry.type === field.type);
  const canUnique = type?.unique ?? false;
  const canIndex = type?.indexed ?? false;
  const options: Record<string, unknown> = { ...field.stored };
  for (const key of [
    "options",
    "target",
    "multiple",
    "owner",
    "min",
    "max",
    "integer",
    "maxLength",
  ])
    delete options[key];
  if (type?.options === "choices") options.options = parseChoicesText(field.choices);
  if (type?.options === "relation") {
    options.target = field.target;
    options.multiple = field.multiple;
  }
  // The owner lives in a column with an index of its own, and a record
  // without one is in the pool: never required, unique or indexed.
  const owner = type?.options === "member" && field.owner;
  if (owner) options.owner = true;
  if (field.type === "number") {
    if (field.min.trim() !== "") options.min = Number(field.min);
    if (field.max.trim() !== "") options.max = Number(field.max);
    if (field.integer) options.integer = true;
  }
  if ((field.type === "text" || field.type === "textarea") && field.maxLength.trim() !== "")
    options.maxLength = Number(field.maxLength);
  return {
    type: field.type,
    label: field.label.trim(),
    description: field.description.trim() === "" ? null : field.description.trim(),
    required: !owner && field.required,
    unique: !owner && canUnique && field.unique,
    indexed: !owner && canIndex && (field.indexed || field.unique),
    options,
  };
}

/** What a `PATCH` of this field carries, or `null` when nothing changed. */
export function fieldPatch(
  stored: FieldDefinition,
  field: FieldDraft,
  types: FieldTypeDescription[],
): Record<string, unknown> | null {
  const before = bodyOf(draftOf(stored), types);
  const after = bodyOf(field, types);
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(after) as (keyof typeof after)[]) {
    if (!sameValue(before[key], after[key])) patch[key] = after[key];
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

/** What a `PATCH` of the model carries, or `null` when nothing changed. */
export function settingsPatch(
  model: ModelDefinition,
  settings: SettingsDraft,
): Record<string, unknown> | null {
  const patch: Record<string, unknown> = {};
  if (settings.singular.trim() !== model.singular) patch.singular = settings.singular.trim();
  if (settings.plural.trim() !== model.plural) patch.plural = settings.plural.trim();
  if (!model.system && settings.slug.trim().toLowerCase() !== model.slug)
    patch.slug = settings.slug.trim().toLowerCase();
  if (settings.icon !== (model.icon ?? "table")) patch.icon = settings.icon;
  const title = settings.titleField === "" ? null : settings.titleField;
  if (title !== model.titleField) patch.titleField = title;
  return Object.keys(patch).length > 0 ? patch : null;
}

/** The names of what is unsaved, for the badge; empty when nothing is. */
export function describeChanges(
  model: ModelDefinition,
  draft: Draft,
  types: FieldTypeDescription[],
): { changes: string[]; dirty: Set<string> } {
  const changes: string[] = [];
  const dirty = new Set<string>();
  for (const field of draft.fields) {
    const stored =
      field.id === null ? undefined : model.fields.find((entry) => entry.id === field.id);
    if (stored && !fieldPatch(stored, field, types)) continue;
    dirty.add(field.key);
    changes.push(field.label.trim() || stored?.label || "a new field");
  }
  const saved = draft.fields.flatMap((field) => (field.id === null ? [] : [field.id]));
  const order = activeFields(model)
    .map((field) => field.id)
    .filter((id) => saved.includes(id));
  if (!sameValue(saved, order)) changes.push("the order");
  for (const key of Object.keys(settingsPatch(model, draft.settings) ?? {})) {
    changes.push(settingLabels[key] ?? key);
  }
  return { changes, dirty };
}

/**
 * The draft after the model changed underneath it — a field archived or
 * restored from this screen, or a save that went part of the way.
 *
 * What the person had not touched follows the server; what they had stays
 * theirs. A field that is no longer active leaves the draft, and with it
 * any mention of its name as the title, which the engine
 * would refuse.
 */
export function rebase(draft: Draft, before: ModelDefinition, after: ModelDefinition): Draft {
  const was = settingsOf(before);
  const now = settingsOf(after);
  const settings = { ...draft.settings };
  for (const key of Object.keys(settings) as (keyof SettingsDraft)[]) {
    if (sameValue(settings[key], was[key])) (settings as Record<string, unknown>)[key] = now[key];
  }
  const names = new Set([
    ...activeFields(after).map((field) => field.name),
    ...(after.system ? ["lifecycle", "external_id"] : []),
  ]);
  if (settings.titleField !== "" && !names.has(settings.titleField)) settings.titleField = "";

  const live = activeFields(after);
  const fields: FieldDraft[] = [];
  for (const field of draft.fields) {
    if (field.id === null) {
      fields.push(field);
      continue;
    }
    const next = live.find((entry) => entry.id === field.id);
    if (!next) continue;
    const previous = before.fields.find((entry) => entry.id === field.id);
    const untouched = previous !== undefined && sameValue(field, draftOf(previous, field.key));
    fields.push(untouched ? draftOf(next, field.key) : field);
  }
  for (const field of live) {
    if (fields.some((entry) => entry.id === field.id)) continue;
    // A restored field comes back after the saved ones, before the new.
    const index = fields.findIndex((entry) => entry.id === null);
    fields.splice(index < 0 ? fields.length : index, 0, draftOf(field));
  }
  return { settings, fields };
}

/** The sentences the screen can say before asking the engine anything. */
export function validate(draft: Draft, types: FieldTypeDescription[]): Record<string, string> {
  const problems: Record<string, string> = {};
  for (const field of draft.fields) {
    const kind = types.find((entry) => entry.type === field.type)?.options;
    if (field.label.trim() === "") problems[field.key] = "Every field needs a label.";
    else if (kind === "choices" && parseChoicesText(field.choices).length === 0)
      problems[field.key] = "List at least one choice, one per line.";
    else if (kind === "relation" && field.target === "")
      problems[field.key] = "Choose the model it points to.";
  }
  const owners = draft.fields.filter((field) => field.type === "user" && field.owner);
  for (const field of owners.slice(1))
    problems[field.key] = "A model has one owner field; this one would be the second.";
  if (draft.settings.singular.trim() === "" || draft.settings.plural.trim() === "") {
    problems[settingsKey] = "A model needs a singular and a plural name.";
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

export const titleTypes = new Set<PanelFieldType>([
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

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
export const alt = isMac ? "⌥" : "Alt";

/** What a new field of each type is likely to be called: its label's placeholder. */
export const labelExamples: Partial<Record<PanelFieldType, string>> = {
  text: "Website",
  textarea: "Summary",
  number: "Deal value",
  boolean: "Newsletter",
  date: "Renewal date",
  datetime: "Last call",
  email: "Billing email",
  phone: "Mobile",
  url: "LinkedIn",
  select: "Stage",
  multiselect: "Interests",
  relation: "Company",
  user: "Account manager",
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The sentence a refusal carries, for the row it is about. */
export function messageOf(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return "Not saved.";
}

export function typeLabel(types: FieldTypeDescription[], type: string): string {
  return types.find((entry) => entry.type === type)?.label ?? type;
}

function choicesText(raw: unknown): string {
  if (!Array.isArray(raw)) return "";
  return raw
    .map((entry) => {
      if (typeof entry === "string") return entry;
      const { value, label } = entry as { value?: string; label?: string };
      return label && label !== value ? `${value} | ${label}` : String(value ?? "");
    })
    .join("\n");
}

export function parseChoicesText(text: string): { value: string; label: string }[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [value, label] = line.split("|").map((part) => part.trim());
      return { value: value ?? "", label: label || (value ?? "") };
    });
}

function numberText(value: unknown): string {
  return typeof value === "number" ? String(value) : "";
}
