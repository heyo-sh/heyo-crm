import { CrmError } from "../errors";
import type { JsonObject, JsonValue } from "../types/json";
import { FieldValueError, defineFieldType } from "./registry";

/**
 * The built-in field types: text, long text, number, boolean, date, date-time,
 * email, phone, URL, select, multi-select and a relation to another model
 * (single or multiple) — and a thirteenth, a team member, which is a relation
 * to the people rather than the data.
 *
 * Each parses leniently where a CSV or an API client would reasonably send
 * the other shape — a number as `"42"`, a boolean as `"true"`, a select as
 * one of its labels — and strictly where leniency would hide a mistake.
 * Every parsed value is JSON that survives a round trip through the
 * `records.data` column unchanged.
 */

// ---------------------------------------------------------------------------
// Option readers
// ---------------------------------------------------------------------------

function optionalInteger(raw: JsonObject, key: string, min: number): number | undefined {
  const value = raw[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    throw CrmError.validation(`"options.${key}" has to be an integer of at least ${min}.`);
  }
  return value;
}

function optionalNumber(raw: JsonObject, key: string): number | undefined {
  const value = raw[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw CrmError.validation(`"options.${key}" has to be a number.`);
  }
  return value;
}

function optionalBoolean(raw: JsonObject, key: string): boolean | undefined {
  const value = raw[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") {
    throw CrmError.validation(`"options.${key}" has to be true or false.`);
  }
  return value;
}

function optionalString(raw: JsonObject, key: string, maxLength = 200): string | undefined {
  const value = raw[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw CrmError.validation(`"options.${key}" has to be a string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > maxLength) {
    throw CrmError.validation(`"options.${key}" cannot be longer than ${maxLength} characters.`);
  }
  return trimmed;
}

function pick(entries: Record<string, unknown>): JsonObject {
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined) out[key] = value as JsonValue;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Value readers
// ---------------------------------------------------------------------------

function asText(value: JsonValue): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  throw new FieldValueError("has to be text");
}

function lengthWithin(value: string, options: JsonObject): string {
  const min = typeof options.minLength === "number" ? options.minLength : undefined;
  const max = typeof options.maxLength === "number" ? options.maxLength : undefined;
  if (min !== undefined && value.length < min) {
    throw new FieldValueError(`has to be at least ${min} characters`);
  }
  if (max !== undefined && value.length > max) {
    throw new FieldValueError(`cannot be longer than ${max} characters`);
  }
  return value;
}

/** Choices are `["a", "b"]` or `[{ value, label }]`; both are accepted and normalised to the latter. */
interface Choice {
  value: string;
  label: string;
}

function choicesOf(options: JsonObject): Choice[] {
  const raw = options.options;
  if (!Array.isArray(raw)) return [];
  return raw.map((entry) =>
    typeof entry === "string"
      ? { value: entry, label: entry }
      : {
          value: String((entry as { value?: unknown }).value ?? ""),
          label: String(
            (entry as { label?: unknown; value?: unknown }).label ??
              (entry as { value?: unknown }).value ??
              "",
          ),
        },
  );
}

function parseChoices(raw: JsonObject): Choice[] {
  const list = raw.options;
  if (!Array.isArray(list) || list.length === 0) {
    throw CrmError.validation('"options.options" has to list at least one choice.');
  }
  if (list.length > 200) {
    throw CrmError.validation('"options.options" cannot list more than 200 choices.');
  }
  const seen = new Set<string>();
  const choices: Choice[] = [];
  for (const entry of list) {
    let choice: Choice;
    if (typeof entry === "string") {
      choice = { value: entry.trim(), label: entry.trim() };
    } else if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
      const value = (entry as { value?: unknown }).value;
      const label = (entry as { label?: unknown }).label;
      if (typeof value !== "string") {
        throw CrmError.validation('every choice needs a string "value".');
      }
      choice = {
        value: value.trim(),
        label: typeof label === "string" && label.trim().length > 0 ? label.trim() : value.trim(),
      };
    } else {
      throw CrmError.validation(
        '"options.options" entries have to be strings or { value, label } objects.',
      );
    }
    if (choice.value.length === 0) {
      throw CrmError.validation("a choice cannot be empty.");
    }
    if (choice.value.length > 100) {
      throw CrmError.validation(
        `the choice "${choice.value.slice(0, 20)}…" is longer than 100 characters.`,
      );
    }
    if (seen.has(choice.value)) {
      throw CrmError.validation(`the choice "${choice.value}" is listed twice.`);
    }
    seen.add(choice.value);
    choices.push(choice);
  }
  return choices;
}

/** One of the choices, by value or — for a CSV cell — by label. */
function matchChoice(value: JsonValue, choices: Choice[]): string {
  const text = asText(value).trim();
  const byValue = choices.find((choice) => choice.value === text);
  if (byValue) return byValue.value;
  const byLabel = choices.find((choice) => choice.label.toLowerCase() === text.toLowerCase());
  if (byLabel) return byLabel.value;
  throw new FieldValueError(`has to be one of ${choices.map((choice) => choice.value).join(", ")}`);
}

const emailFormat = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const dayFormat = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * A calendar day, as `YYYY-MM-DD`.
 *
 * Deliberately not an instant: "next contact on the 3rd" is the same day in
 * Warsaw and in Lisbon, and storing midnight UTC would move it for one of
 * them. A date-time string is accepted and cut to its day.
 */
function parseDay(value: JsonValue): string {
  const text = asText(value).trim();
  const day = dayFormat.exec(text) ?? dayFormat.exec(text.slice(0, 10));
  if (!day) throw new FieldValueError("has to be a date like 2026-03-01");
  const [, year, month, date] = day;
  const probe = new Date(Date.UTC(Number(year), Number(month) - 1, Number(date)));
  if (
    Number.isNaN(probe.getTime()) ||
    probe.getUTCMonth() !== Number(month) - 1 ||
    probe.getUTCDate() !== Number(date)
  ) {
    throw new FieldValueError("is not a calendar date");
  }
  return `${year}-${month}-${date}`;
}

function parseInstant(value: JsonValue): string {
  const text = asText(value).trim();
  if (text.length === 0 || !Number.isNaN(Number(text))) {
    throw new FieldValueError("has to be an ISO 8601 date-time");
  }
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) {
    throw new FieldValueError("has to be an ISO 8601 date-time");
  }
  return parsed.toISOString();
}

// ---------------------------------------------------------------------------
// text, textarea
// ---------------------------------------------------------------------------

defineFieldType({
  name: "text",
  label: "Text",
  description: "One line of text.",
  index: "text",
  uniqueable: true,
  convertibleTo: ["textarea", "email", "phone", "url", "select"],
  options: "none",
  parseOptions: (raw) =>
    pick({
      minLength: optionalInteger(raw, "minLength", 0),
      maxLength: optionalInteger(raw, "maxLength", 1),
      placeholder: optionalString(raw, "placeholder"),
    }),
  parse: (value, options) => lengthWithin(asText(value).trim(), options),
});

defineFieldType({
  name: "textarea",
  label: "Long text",
  description: "Several lines of text: notes, a description.",
  index: null,
  uniqueable: false,
  convertibleTo: ["text"],
  options: "none",
  parseOptions: (raw) =>
    pick({
      maxLength: optionalInteger(raw, "maxLength", 1),
      rows: optionalInteger(raw, "rows", 1),
      placeholder: optionalString(raw, "placeholder"),
    }),
  parse: (value, options) => lengthWithin(asText(value).trimEnd(), options),
});

// ---------------------------------------------------------------------------
// number, boolean
// ---------------------------------------------------------------------------

defineFieldType({
  name: "number",
  label: "Number",
  description: "An amount, a count, a price.",
  index: "number",
  uniqueable: true,
  convertibleTo: ["text"],
  options: "none",
  parseOptions: (raw) => {
    const options = pick({
      min: optionalNumber(raw, "min"),
      max: optionalNumber(raw, "max"),
      integer: optionalBoolean(raw, "integer"),
    });
    if (
      typeof options.min === "number" &&
      typeof options.max === "number" &&
      options.min > options.max
    ) {
      throw CrmError.validation('"options.min" cannot be greater than "options.max".');
    }
    return options;
  },
  parse: (value, options) => {
    const parsed =
      typeof value === "number"
        ? value
        : typeof value === "string" && value.trim().length > 0
          ? Number(value.replace(",", ".").replace(/\s/g, ""))
          : Number.NaN;
    if (!Number.isFinite(parsed)) throw new FieldValueError("has to be a number");
    if (options.integer === true && !Number.isInteger(parsed)) {
      throw new FieldValueError("has to be a whole number");
    }
    if (typeof options.min === "number" && parsed < options.min) {
      throw new FieldValueError(`has to be at least ${options.min}`);
    }
    if (typeof options.max === "number" && parsed > options.max) {
      throw new FieldValueError(`cannot be more than ${options.max}`);
    }
    return parsed;
  },
});

defineFieldType({
  name: "boolean",
  label: "Yes / no",
  description: "A switch.",
  index: "number",
  uniqueable: false,
  convertibleTo: [],
  options: "none",
  parseOptions: () => ({}),
  parse: (value) => {
    if (typeof value === "boolean") return value;
    if (typeof value === "number" && (value === 0 || value === 1)) return value === 1;
    if (typeof value === "string") {
      const lowered = value.trim().toLowerCase();
      if (["true", "yes", "1", "tak", "on"].includes(lowered)) return true;
      if (["false", "no", "0", "nie", "off"].includes(lowered)) return false;
    }
    throw new FieldValueError("has to be yes or no");
  },
});

// ---------------------------------------------------------------------------
// date, datetime
// ---------------------------------------------------------------------------

defineFieldType({
  name: "date",
  label: "Date",
  description: "A calendar day, without a time.",
  index: "text",
  uniqueable: false,
  convertibleTo: ["datetime", "text"],
  options: "none",
  parseOptions: () => ({}),
  parse: parseDay,
});

defineFieldType({
  name: "datetime",
  label: "Date and time",
  description: "An instant, stored in UTC and shown in the viewer's time zone.",
  index: "text",
  uniqueable: false,
  convertibleTo: ["text"],
  options: "none",
  parseOptions: () => ({}),
  parse: parseInstant,
});

// ---------------------------------------------------------------------------
// email, phone, url
// ---------------------------------------------------------------------------

defineFieldType({
  name: "email",
  label: "Email",
  description: "An address, compared after trimming and lowercasing.",
  index: "text",
  uniqueable: true,
  convertibleTo: ["text"],
  options: "none",
  parseOptions: () => ({}),
  parse: (value) => {
    const address = asText(value).trim().toLowerCase();
    if (address.length > 254 || !emailFormat.test(address)) {
      throw new FieldValueError("has to be an email address");
    }
    return address;
  },
  uniqueKey: (value) => String(value).toLowerCase(),
});

defineFieldType({
  name: "phone",
  label: "Phone",
  description:
    "A number, kept as typed apart from surrounding whitespace. Not normalised without a known country.",
  index: "text",
  uniqueable: true,
  convertibleTo: ["text"],
  options: "none",
  parseOptions: () => ({}),
  parse: (value) => {
    const digits = asText(value).trim().replace(/\s+/g, " ");
    if (digits.length === 0 || digits.length > 40 || !/^\+?[0-9 ().\-]+$/.test(digits)) {
      throw new FieldValueError("has to be a phone number");
    }
    return digits;
  },
  uniqueKey: (value) => String(value).replace(/[^0-9+]/g, ""),
});

defineFieldType({
  name: "url",
  label: "URL",
  description: "A web address, http or https.",
  index: "text",
  uniqueable: true,
  convertibleTo: ["text"],
  options: "none",
  parseOptions: () => ({}),
  parse: (value) => {
    const text = asText(value).trim();
    let parsed: URL;
    try {
      parsed = new URL(text);
    } catch {
      throw new FieldValueError("has to be a URL such as https://example.com");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new FieldValueError("has to start with http:// or https://");
    }
    return parsed.href;
  },
});

// ---------------------------------------------------------------------------
// select, multiselect
// ---------------------------------------------------------------------------

defineFieldType({
  name: "select",
  label: "Select",
  description: "One of a fixed list of choices.",
  index: "text",
  uniqueable: false,
  convertibleTo: ["text", "multiselect"],
  options: "choices",
  parseOptions: (raw) => ({ options: parseChoices(raw) as unknown as JsonValue }),
  parse: (value, options) => matchChoice(value, choicesOf(options)),
});

defineFieldType({
  name: "multiselect",
  label: "Multi-select",
  description: "Any number of a fixed list of choices.",
  index: null,
  uniqueable: false,
  convertibleTo: [],
  options: "choices",
  parseOptions: (raw) => ({ options: parseChoices(raw) as unknown as JsonValue }),
  parse: (value, options) => {
    const choices = choicesOf(options);
    const list = Array.isArray(value)
      ? value
      : typeof value === "string"
        ? value
            .split(/[;,]/)
            .map((part) => part.trim())
            .filter(Boolean)
        : [value];
    const picked: string[] = [];
    for (const entry of list) {
      const matched = matchChoice(entry, choices);
      if (!picked.includes(matched)) picked.push(matched);
    }
    return picked;
  },
});

// ---------------------------------------------------------------------------
// relation
// ---------------------------------------------------------------------------

/**
 * A link to records of another model, by id.
 *
 * The type only checks the shape; whether the targets exist, are not
 * archived and are visible to the caller is the record engine's question,
 * because it needs the database and the actor to answer it. `target` is a
 * model id, so renaming a model's slug does not break its relations.
 */
defineFieldType({
  name: "relation",
  label: "Relation",
  description: "A link to one or many records of another model.",
  index: null,
  uniqueable: false,
  convertibleTo: [],
  options: "relation",
  parseOptions: (raw) => {
    const target = optionalString(raw, "target", 100);
    if (target === undefined) {
      throw CrmError.validation('"options.target" has to name the model the relation points to.');
    }
    return pick({
      target,
      multiple: optionalBoolean(raw, "multiple") ?? false,
    });
  },
  parse: (value, options) => {
    const multiple = options.multiple === true;
    const list = Array.isArray(value) ? value : [value];
    const ids: string[] = [];
    for (const entry of list) {
      if (typeof entry !== "string" || entry.trim().length === 0 || entry.length > 64) {
        throw new FieldValueError("has to be a record id");
      }
      if (!ids.includes(entry)) ids.push(entry);
    }
    if (ids.length === 0) throw new FieldValueError("has to be a record id");
    if (!multiple && ids.length > 1) {
      throw new FieldValueError("can link to one record only");
    }
    return multiple ? ids : (ids[0] as string);
  },
});

// ---------------------------------------------------------------------------
// user (a team member)
// ---------------------------------------------------------------------------

/**
 * A person on the team: a foreign key to `users`, by id.
 *
 * As with a relation, the type checks the shape and the record engine the
 * rest — that the person exists and is active — because that needs the
 * database. An email is accepted as well and resolved to the id by the
 * engine, so an API client can name somebody the way people do.
 *
 * One field per model may carry `owner: true`. Its value is not kept in
 * the record's JSON but in the `owner_id` column, which is what everything
 * about ownership has always read: a salesperson's row-level access, the
 * pool, allocation, the sales overview and the `client.assigned` webhook.
 * Declaring the owner as a field is what lets a model say whose its
 * records are, and lets the form show and change it like any other value;
 * keeping it in the column keeps every rule that depends on it in one
 * place. The field is always named `owner_id`, so the API has one word for
 * it whatever the label says.
 */
defineFieldType({
  name: "user",
  label: "Team member",
  description: "A person on the team. One such field per model may be the record's owner.",
  index: "text",
  uniqueable: false,
  convertibleTo: [],
  options: "member",
  parseOptions: (raw) => pick({ owner: optionalBoolean(raw, "owner") === true ? true : undefined }),
  parse: (value) => {
    const text = typeof value === "string" ? value.trim() : "";
    if (text.length === 0 || text.length > 254) {
      throw new FieldValueError("has to be a team member");
    }
    return text;
  },
});

/** The field that is the record's owner: a team member field marked so. */
export function isOwnerField(field: { type: string; options: JsonObject }): boolean {
  return field.type === "user" && field.options.owner === true;
}

/** The ids a relation value holds, whatever its arity. */
export function relationIds(value: JsonValue | undefined): string[] {
  if (value === null || value === undefined) return [];
  return (Array.isArray(value) ? value : [value]).filter(
    (entry): entry is string => typeof entry === "string",
  );
}
