import type { PanelField, PanelModel } from "@heyo-sh/heyo-crm/types";

/**
 * Dates and cells, in the browser's own locale.
 *
 * `Intl` rather than a date library: the panel formats three shapes of
 * value and the platform has formatted all three since 2017. Ported from
 * the Heyo CMS panel; the cell renderer knows the CRM's field types instead
 * of the CMS's.
 */

const dateTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

const dateOnly = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : dateTime.format(date);
}

export function formatDate(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : dateOnly.format(date);
}

/** `3 days ago`, `in 2 hours`. */
export function formatRelative(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";

  const seconds = (date.getTime() - Date.now()) / 1000;
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ["year", 31_536_000],
    ["month", 2_592_000],
    ["week", 604_800],
    ["day", 86_400],
    ["hour", 3600],
    ["minute", 60],
  ];
  for (const [unit, size] of units) {
    if (Math.abs(seconds) >= size) {
      return relative.format(Math.round(seconds / size), unit);
    }
  }
  return relative.format(Math.round(seconds), "second");
}

/**
 * What to call a row.
 *
 * `titleField` was already resolved by the server, which knows the field
 * list; this only has to cope with the value being missing, which for a
 * freshly created record it routinely is.
 */
export function recordTitle(model: PanelModel, record: Record<string, unknown>): string {
  const field = model.titleField;
  const value = field ? record[field] : undefined;
  if (typeof value === "string" && value.trim().length > 0) return value;
  if (typeof value === "number") return String(value);
  const id = record.id;
  return typeof id === "string" ? id : "Untitled";
}

/** A short, honest rendering of any field value for a table cell. */
export function cellText(field: PanelField, value: unknown): string {
  if (value === null || value === undefined) return "—";
  switch (field.type) {
    case "boolean":
      return value === true ? "Yes" : "No";
    case "date":
      return typeof value === "string" ? formatDate(value) : "—";
    case "datetime":
      return typeof value === "string" ? formatDateTime(value) : "—";
    case "multiselect":
      return Array.isArray(value) ? value.join(", ") : String(value);
    case "relation":
      return Array.isArray(value) ? `${value.length} linked` : String(value);
    default:
      if (typeof value === "object") return JSON.stringify(value).slice(0, 80);
      return String(value);
  }
}

/**
 * "client", so a button reads like the thing it makes.
 *
 * The model's own singular, lowercased — not an English heuristic over the
 * plural. The CMS panel guessed, because its collections had one label;
 * a CRM model is named in both numbers by the administrator, in whatever
 * language they name things in, and "Umowy" guessed is "umowy", not
 * "umowa".
 */
export function singular(model: { singular: string }): string {
  return model.singular.toLowerCase();
}
