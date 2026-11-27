import type { PanelField, PanelModel, RelatedRecord } from "@heyo-sh/heyo-crm/types";
import { Avatar, Badge, Label, Text, Tooltip, cn } from "@heyo-sh/heyo-ui";
import { IconInfoCircle, IconLock } from "@tabler/icons-react";
import { useId } from "react";

import { cellText } from "../lib/format";
import { choiceLabel, choiceTone } from "../lib/states";
import { FieldInput } from "./field-input";

/**
 * The form, generated from the model's fields.
 *
 * Nothing in this file knows about any particular model, and that is the
 * point: the panel has no per-installation code, so a field the
 * administrator adds appears here on the next page load. What it does know
 * is the two things that decide how a field is presented, both of which
 * arrive in `PanelField`:
 *
 * - **Read-only.** `lifecycle` and `external_id` are written by the SaaS
 *   through the API, never by a form; the owner is moved by an
 *   administrator. They are shown, not hidden, so the salesperson sees
 *   the value that is there and knows why it will not take a keystroke.
 * - **Required.** Marked with an asterisk; optional is not marked, because
 *   on a model where three fields matter and eleven are optional a tag on
 *   every optional row says nothing.
 *
 * Two layouts, as in the Heyo CMS form. Stacked — the label over the
 * control — for a new record, which is one column of fields. `horizontal`
 * for the details pane of a record that exists: the label beside the
 * control, the description behind a glyph, and a read-only value drawn as
 * the value rather than as a greyed-out control, which is what the CMS's
 * fields pane does next to its editor.
 */

export interface RecordFormProps {
  model: PanelModel;
  value: Record<string, unknown>;
  onChange: (name: string, value: unknown) => void;
  /** Field name to message, as the server reported them. */
  errors?: Record<string, string>;
  disabled?: boolean;
  /** Titles of the record's relation targets, from the server. */
  related?: Record<string, RelatedRecord>;
  /** A subset, in order; the model's fields when omitted. */
  fields?: PanelField[];
  /** The details pane: label beside control. */
  horizontal?: boolean;
}

export function RecordForm({
  model,
  value,
  onChange,
  errors,
  disabled,
  related,
  fields,
  horizontal,
}: RecordFormProps) {
  return (
    <div className={horizontal ? "space-y-2.5" : "space-y-4"}>
      {(fields ?? model.fields).map((field) => (
        <FieldRow
          key={field.id}
          field={field}
          record={value}
          onChange={onChange}
          {...(errors?.[field.name] ? { error: errors[field.name] as string } : {})}
          {...(related ? { related } : {})}
          disabled={disabled === true}
          {...(horizontal ? { horizontal } : {})}
        />
      ))}
    </div>
  );
}

function FieldRow({
  field,
  record,
  onChange,
  error,
  disabled,
  related,
  horizontal,
}: {
  field: PanelField;
  record: Record<string, unknown>;
  onChange: (name: string, value: unknown) => void;
  error?: string;
  disabled: boolean;
  related?: Record<string, RelatedRecord>;
  horizontal?: boolean;
}) {
  const id = useId();
  const readOnly = disabled || field.readOnly;
  const value = record[field.name];

  // A textarea beside a 7rem label is a letterbox: it takes the width.
  const paired = horizontal === true && field.type !== "textarea";

  return (
    <div className={cn("w-full", paired && "flex min-w-0 items-start gap-3")}>
      <div
        className={cn(
          "mb-1.5 flex min-h-6 items-center gap-1.5",
          paired && "mb-0 min-h-8 w-28 shrink-0",
        )}
      >
        {/*
         * The label is the quietest thing in the row: the value is what
         * the person is reading, and a column of bold names down the left
         * competes with it. Muted, like every other piece of chrome that
         * names something rather than being it.
         */}
        <Label htmlFor={id} className="min-w-0 truncate text-heyo-subtle">
          {field.label}
          {field.required && !field.readOnly ? (
            <span aria-hidden title="Required" className="ml-0.5 text-heyo-danger">
              *
            </span>
          ) : null}
        </Label>

        {horizontal && field.description ? (
          <Tooltip content={field.description}>
            <IconInfoCircle
              aria-label={field.description}
              className="size-3.5 shrink-0 text-heyo-inactive"
            />
          </Tooltip>
        ) : null}

        {field.readOnly && !horizontal ? (
          <Tooltip content={readOnlyReason(field)}>
            <Badge variant="outline" size="sm" icon={IconLock}>
              read-only
            </Badge>
          </Tooltip>
        ) : null}

        <span className="flex-1" />
      </div>

      <div className={cn(paired && "min-w-0 flex-1")}>
        {field.readOnly && horizontal ? (
          <ReadOnlyValue id={id} field={field} value={value} {...(related ? { related } : {})} />
        ) : (
          <FieldInput
            id={id}
            field={field}
            value={value}
            disabled={readOnly}
            {...(related ? { related } : {})}
            onChange={(next) => onChange(field.name, next)}
          />
        )}

        {field.description && !horizontal ? (
          <Text size="xs" tone="subtle" className="mt-1">
            {field.description}
          </Text>
        ) : null}
        {error ? (
          <Text size="xs" className="mt-1 text-heyo-danger">
            {error}
          </Text>
        ) : null}
      </div>
    </div>
  );
}

/** A team member by the name the server resolved, else by the id it holds. */
function personName(value: unknown, related: Record<string, RelatedRecord> | undefined): string {
  const known = related?.[String(value)];
  return known?.title ?? String(value);
}

/** Why a field will not take a keystroke, in the words of who does set it. */
function readOnlyReason(field: PanelField): string {
  if (field.type === "user") return "Only an administrator changes this.";
  return "Set by the SaaS through the API, or by an import. Not editable here.";
}

/** What the SaaS wrote, as the value: a badge for a state, text for the rest. */
function ReadOnlyValue({
  id,
  field,
  value,
  related,
}: {
  id: string;
  field: PanelField;
  value: unknown;
  related?: Record<string, RelatedRecord>;
}) {
  const empty = value === null || value === undefined || value === "";
  return (
    <Tooltip content={readOnlyReason(field)}>
      <output
        id={id}
        aria-label={field.label}
        className="flex min-h-8 items-center gap-1.5 text-sm"
      >
        {empty ? (
          <Text size="sm" tone="inactive" as="span">
            —
          </Text>
        ) : field.type === "select" ? (
          <Badge size="sm" variant={choiceTone(field, value)}>
            {choiceLabel(field, value)}
          </Badge>
        ) : field.type === "user" ? (
          <>
            <Avatar name={personName(value, related)} size="xs" />
            <Text size="sm" as="span" truncate>
              {personName(value, related)}
            </Text>
          </>
        ) : (
          <Text size="sm" as="span" mono={field.name === "external_id"} truncate>
            {cellText(field, value)}
          </Text>
        )}
        <IconLock className="size-3 shrink-0 text-heyo-inactive" />
      </output>
    </Tooltip>
  );
}
