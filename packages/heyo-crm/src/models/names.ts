import { CrmError } from "../errors";
import { systemTableNames } from "../schema/system";
import { trimTrailing } from "../strings";

/**
 * What a model or a field may be called.
 *
 * Names are the keys inside a record's JSON document and slugs are path
 * segments in the panel and the API, so both have one shape: lowercase
 * letters, digits and underscores (slugs: hyphens), starting with a letter.
 * The shape is also what keeps a name from reaching SQL in any form the
 * compiler would not quote — a name that passes this test is a JSON key
 * and nothing else.
 */
const namePattern = /^[a-z][a-z0-9_]{0,62}$/;
const slugPattern = /^[a-z][a-z0-9-]{0,62}$/;

/**
 * The keys every record already has. A field with one of these names would
 * either shadow a system column in the flat record the API answers or be
 * shadowed by it, so they are refused rather than resolved.
 */
export const systemRecordKeys = new Set([
  "id",
  "model",
  "data",
  "owner",
  "owner_id",
  "external_id",
  "lifecycle",
  "lifecycle_at",
  "source",
  "version",
  "created_at",
  "updated_at",
  "archived_at",
  "related",
]);

/**
 * The name of every model's owner field: the column it stands for, so the
 * API has one word for whose a record is, whatever the field's label says.
 * The one field allowed a name from `systemRecordKeys`.
 */
export const ownerColumn = "owner_id";

/**
 * Slugs that are route segments the engine answers itself, or table names.
 *
 * `/clients` is the built-in model; the rest are the handler's own routes
 * and the panel's own screens. A user model is served under `/records/:slug`
 * and `/m/:slug`, so a collision would not be a routing problem — it would
 * be a confusing name, and confusing names are refused with a sentence.
 */
const reservedSlugs = new Set([
  "clients",
  "records",
  "models",
  "fields",
  "users",
  "auth",
  "panel",
  "admin",
  "health",
  "jobs",
  "webhooks",
  "imports",
  "sales",
  "unmatched",
  "settings",
  "events",
  "openapi",
  "api",
  "v1",
  "new",
  "m",
  ...systemTableNames(),
]);

export function assertFieldName(name: string): string {
  if (!namePattern.test(name)) {
    throw CrmError.validation(
      `"${name}" is not a field name: lowercase letters, digits and underscores, starting with a letter, up to 63 characters.`,
    );
  }
  if (systemRecordKeys.has(name)) {
    throw CrmError.validation(
      `"${name}" is a system field every record already has; choose another name.`,
    );
  }
  return name;
}

export function assertSlug(slug: string): string {
  if (!slugPattern.test(slug)) {
    throw CrmError.validation(
      `"${slug}" is not a slug: lowercase letters, digits and hyphens, starting with a letter, up to 63 characters.`,
    );
  }
  if (reservedSlugs.has(slug)) {
    throw CrmError.validation(`"${slug}" is reserved; choose another slug.`);
  }
  return slug;
}

/** `Umowy najmu` → `umowy-najmu`; `Next contact` → `next_contact`. */
export function slugify(value: string, separator: "-" | "_" = "-"): string {
  let slug = slugPieces(value).join(separator).slice(0, 63);
  if (!/^[a-z]/.test(slug)) slug = `x${separator}${slug}`.slice(0, 63);
  return slug.replace(new RegExp(`[${separator}]+$`), "");
}

function slugPieces(value: string): string[] {
  const ascii = value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replaceAll("ł", "l")
    .replaceAll("Ł", "L")
    .toLowerCase();
  return ascii.split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * The name a field gets from its label when the caller does not choose one:
 * `Next contact` → `next_contact`, then `next_contact_2` while that is taken.
 *
 * The panel never asks for a name — it is the key in every record and the
 * person adding a field thinks in labels — so the engine owns the rule, and
 * it picks a free name rather than refusing one nobody typed. `taken` is
 * every name on the model, archived fields included; a system key such as
 * `owner_id` counts as taken, and a label with nothing to spell a name
 * with (`Цена`, `—`) is a `field`.
 */
export function fieldNameFor(label: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const pieces = slugPieces(label);
  let base = pieces.length === 0 ? "field" : pieces.join("_");
  if (!/^[a-z]/.test(base)) base = `f_${base}`;
  // Room for a `_99` suffix inside the 63 characters a name may have.
  base = trimTrailing(base.slice(0, 59), "_");
  let name = base;
  for (let suffix = 2; used.has(name) || systemRecordKeys.has(name); suffix += 1) {
    name = `${base}_${suffix}`;
  }
  return name;
}

export function assertLabel(value: unknown, key: string, max = 100): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw CrmError.validation(`"${key}" is required.`);
  }
  const trimmed = value.trim();
  if (trimmed.length > max) {
    throw CrmError.validation(`"${key}" cannot be longer than ${max} characters.`);
  }
  return trimmed;
}
