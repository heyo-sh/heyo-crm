import type { PanelField, RelatedRecord } from "@heyo-sh/heyo-crm/types";
import { Checkbox, Combobox, Input, Select, Switch, Text, Textarea } from "@heyo-sh/heyo-ui";
import { useMemo } from "react";

import { api } from "../lib/api";
import { recordTitle } from "../lib/format";
import { useAsync } from "../lib/hooks";
import { useMembers } from "../lib/members";
import { apiPath } from "../lib/models";
import { usePanel } from "../lib/panel";

/**
 * One field, rendered from its description.
 *
 * The panel never imports a field's component: the model lives in the
 * database, and a function cannot be sent over HTTP. What arrives instead
 * is `PanelField` — the type name and the options — and this file maps a
 * type name to a heyo-ui control. A type the panel does not know is drawn
 * as text, which is honest and editable rather than hidden.
 *
 * Labels are not passed to the controls here even though heyo-ui's `Input`
 * would draw one: `RecordForm` owns the label row because it carries the
 * read-only badge and the required mark alongside it. Ported from the Heyo
 * CMS panel; the CMS-only types (rich text, media, slug, list, JSON) are
 * not here because the CRM has no such fields.
 */

export interface FieldInputProps {
  field: PanelField;
  value: unknown;
  onChange: (value: unknown) => void;
  disabled?: boolean;
  id?: string;
  /**
   * The titles the server resolved for the record's relation targets, so a
   * relation control can name what is selected before — or without — the
   * target list having loaded.
   */
  related?: Record<string, RelatedRecord>;
}

export function FieldInput(props: FieldInputProps) {
  const { field, value, onChange, disabled, id } = props;
  const placeholder = stringOption(field, "placeholder");

  switch (field.type) {
    case "textarea":
      return (
        <Textarea
          id={id}
          rows={numberOption(field, "rows") ?? 4}
          value={asString(value)}
          disabled={disabled}
          aria-label={field.label}
          {...(placeholder === undefined ? {} : { placeholder })}
          onChange={(event) => onChange(event.target.value || null)}
        />
      );

    case "number":
      return (
        <Input
          id={id}
          type="number"
          inputMode={field.options.integer === true ? "numeric" : "decimal"}
          value={value === null || value === undefined ? "" : String(value)}
          disabled={disabled}
          aria-label={field.label}
          {...numberBounds(field)}
          onChange={(event) => {
            const next = event.target.value;
            onChange(next === "" ? null : Number(next));
          }}
        />
      );

    case "boolean":
      return (
        <div className="flex h-8 items-center">
          <Switch
            id={id}
            checked={value === true}
            disabled={disabled}
            aria-label={field.label}
            onCheckedChange={onChange}
          />
        </div>
      );

    case "date":
    case "datetime":
      return <DateInput {...props} />;

    case "select": {
      // `items` on the root as well: Base UI shows the raw value until the
      // list has been opened once unless the root knows the labels, and a
      // choice written `value | Label` has to read as its label from the start.
      const items = choices(field);
      return (
        <Select
          value={asString(value)}
          items={items}
          disabled={disabled}
          onValueChange={(next) => onChange(next)}
        >
          <Select.Trigger
            id={id}
            aria-label={field.label}
            {...(placeholder === undefined ? {} : { placeholder })}
          />
          <Select.Content items={items} />
        </Select>
      );
    }

    case "multiselect":
      return <MultiselectInput {...props} />;

    case "relation":
      return <RelationInput {...props} />;

    case "user":
      return <MemberInput {...props} />;

    case "email":
    case "phone":
    case "url":
    case "text":
    default:
      return (
        <Input
          id={id}
          type={inputType(field.type)}
          inputMode={field.type === "phone" ? "tel" : undefined}
          autoComplete="off"
          value={asString(value)}
          disabled={disabled}
          aria-label={field.label}
          {...(placeholder === undefined ? {} : { placeholder })}
          onChange={(event) => onChange(event.target.value || null)}
        />
      );
  }
}

function inputType(type: PanelField["type"]): "email" | "tel" | "url" | "text" {
  if (type === "email") return "email";
  if (type === "phone") return "tel";
  if (type === "url") return "url";
  return "text";
}

/**
 * A date, in the browser's own picker.
 *
 * heyo-ui ships a `DatePicker`, and it opens a calendar rather than parsing
 * text — the right call for a date somebody chooses. "Next contact" is
 * often a day with an hour on it, which a calendar cannot express, so the
 * native control is used and the only work here is between
 * `2024-05-01T09:30:00.000Z` and what `<input type="datetime-local">`
 * wants, which is local time without a zone.
 */
function DateInput({ field, value, onChange, disabled, id }: FieldInputProps) {
  const mode = field.type === "date" ? "date" : "datetime-local";
  const text = toInputDate(asString(value), mode);

  return (
    <Input
      id={id}
      type={mode}
      value={text}
      disabled={disabled}
      aria-label={field.label}
      onChange={(event) => {
        const next = event.target.value;
        if (next === "") {
          onChange(null);
          return;
        }
        const parsed = new Date(next);
        if (Number.isNaN(parsed.getTime())) {
          onChange(null);
          return;
        }
        // A date-only field stores the day, not the instant the day started
        // in somebody's time zone: `2026-03-01` stays `2026-03-01`.
        onChange(mode === "date" ? next : parsed.toISOString());
      }}
    />
  );
}

/**
 * A relation: a combobox over the target model's records.
 *
 * The candidates are the first page of the target, fetched with the same
 * `GET` the list screen uses — so they are already the records this account
 * may read, and a salesperson is never offered a colleague's client to link
 * to. The list is capped; a target with more records than that is searched
 * by typing, within what was loaded, and the hint says so. The engine
 * validates the ids again on save, with the same access rule.
 */
const relationPageSize = 200;

function RelationInput({ field, value, onChange, disabled, id, related }: FieldInputProps) {
  const { config } = usePanel();
  const multiple = field.options.multiple === true;
  const target = config.models.find(
    (model) => model.id === field.options.target || model.slug === field.options.target,
  );
  const selected = Array.isArray(value)
    ? (value as string[])
    : typeof value === "string" && value
      ? [value]
      : [];

  const page = useAsync<{ records: Record<string, unknown>[]; total: number | null }>(
    async (signal) => {
      if (!target || disabled) return { records: [], total: null };
      return api.get(apiPath(target), {
        signal,
        query: {
          limit: relationPageSize,
          count: true,
          ...(target.titleField ? { sort: target.titleField } : {}),
        },
      });
    },
    [target?.slug, disabled],
  );

  const options = useMemo(() => {
    const seen = new Map<string, string>();
    for (const record of page.data?.records ?? []) {
      if (target) seen.set(String(record.id), recordTitle(target, record));
    }
    // What is selected is always offered, with the title the server resolved
    // for it — even when it is past the loaded page, or archived.
    for (const selectedId of selected) {
      if (seen.has(selectedId)) continue;
      const known = related?.[selectedId];
      seen.set(
        selectedId,
        known ? `${known.title ?? selectedId}${known.archived ? " (archived)" : ""}` : selectedId,
      );
    }
    return [...seen].map(([optionValue, label]) => ({ value: optionValue, label }));
  }, [page.data, related, selected.join("|"), target?.id]);

  if (!target) {
    return (
      <Text size="sm" tone="subtle">
        The model this field points to is not available.
      </Text>
    );
  }

  const more = (page.data?.total ?? 0) > relationPageSize;
  const placeholder = page.loading
    ? "Loading…"
    : `Choose ${multiple ? target.plural.toLowerCase() : target.singular.toLowerCase()}`;

  return (
    <div className="space-y-1">
      {multiple ? (
        <Combobox
          multiple
          id={id}
          aria-label={field.label}
          options={options}
          value={selected}
          disabled={disabled}
          placeholder={placeholder}
          emptyMessage={`No ${target.plural.toLowerCase()} match`}
          onValueChange={(next) => onChange(next.length === 0 ? null : next)}
        />
      ) : (
        <Combobox
          id={id}
          aria-label={field.label}
          options={options}
          value={selected[0] ?? null}
          disabled={disabled}
          placeholder={placeholder}
          emptyMessage={`No ${target.plural.toLowerCase()} match`}
          onValueChange={(next) => onChange(next ?? null)}
        />
      )}
      {more ? (
        <Text size="xs" tone="subtle">
          Showing the first {relationPageSize} of {page.data?.total} {target.plural.toLowerCase()};
          type to narrow the list.{" "}
        </Text>
      ) : null}
    </div>
  );
}

/**
 * A team member: a select over the active team, with "nobody" first.
 *
 * The people come from `GET /members`, shared by every such control on the
 * screen. Whoever the record already names is always offered, by the name
 * the server resolved — a colleague who has since been deactivated reads
 * as such, and stays chosen until somebody chooses again. On a record's
 * owner field "nobody" is the pool, and saying so is the whole point of
 * the field; the engine turns a change into the allocation of this one
 * record.
 */
const nobody = "__nobody__";

function MemberInput({ field, value, onChange, disabled, id, related }: FieldInputProps) {
  const members = useMembers(!disabled);
  const selected = typeof value === "string" && value !== "" ? value : null;
  const owner = field.options.owner === true;
  const items = useMemo(() => {
    const list = [
      { value: nobody, label: owner ? "Nobody — in the pool" : "Nobody" },
      ...members.map((member) => ({ value: member.id, label: member.name ?? member.email })),
    ];
    if (selected && !members.some((member) => member.id === selected)) {
      const known = related?.[selected];
      list.push({
        value: selected,
        label: known
          ? `${known.title ?? selected}${known.archived ? " (deactivated)" : ""}`
          : selected,
      });
    }
    return list;
  }, [members, selected, related, owner]);

  return (
    <Select
      value={selected ?? nobody}
      items={items}
      disabled={disabled}
      onValueChange={(next) => onChange(next === nobody || next === null ? null : String(next))}
    >
      <Select.Trigger id={id} aria-label={field.label} />
      <Select.Content items={items} />
    </Select>
  );
}

function MultiselectInput({ field, value, onChange, disabled }: FieldInputProps) {
  const selected = new Set(Array.isArray(value) ? (value as string[]) : []);
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-2 rounded-lg bg-heyo-control px-2.5 py-2 ring-1 ring-heyo-line">
      {choices(field).map((choice) => (
        <Checkbox
          key={choice.value}
          label={choice.label}
          checked={selected.has(choice.value)}
          disabled={disabled}
          onCheckedChange={(checked) => {
            const next = new Set(selected);
            if (checked) next.add(choice.value);
            else next.delete(choice.value);
            onChange(next.size === 0 ? null : [...next]);
          }}
        />
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Option readers
// ---------------------------------------------------------------------------

export function choices(field: PanelField): { value: string; label: string }[] {
  const raw = field.options.options;
  if (!Array.isArray(raw)) return [];
  return raw.map((choice) =>
    typeof choice === "string"
      ? { value: choice, label: choice }
      : {
          value: String((choice as { value?: unknown }).value ?? ""),
          label: String(
            (choice as { label?: unknown; value?: unknown }).label ??
              (choice as { value?: unknown }).value ??
              "",
          ),
        },
  );
}

function numberOption(field: PanelField, key: string): number | undefined {
  const value = field.options[key];
  return typeof value === "number" ? value : undefined;
}

function stringOption(field: PanelField, key: string): string | undefined {
  const value = field.options[key];
  return typeof value === "string" ? value : undefined;
}

function numberBounds(field: PanelField): {
  min?: number;
  max?: number;
  step?: number;
} {
  const min = numberOption(field, "min");
  const max = numberOption(field, "max");
  return {
    ...(min === undefined ? {} : { min }),
    ...(max === undefined ? {} : { max }),
    ...(field.options.integer === true ? { step: 1 } : {}),
  };
}

function asString(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

function toInputDate(value: string, mode: "date" | "datetime-local"): string {
  if (value === "") return "";
  // A day is already in the control's format; only an instant needs the
  // local-time conversion.
  if (mode === "date" && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (part: number) => String(part).padStart(2, "0");
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  if (mode === "date") return day;
  return `${day}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
