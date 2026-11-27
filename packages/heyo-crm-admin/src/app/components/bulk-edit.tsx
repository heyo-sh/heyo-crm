import type { PanelField, PanelModel } from "@heyo-sh/heyo-crm/types";
import { Button, Dialog, Field, Label, Select } from "@heyo-sh/heyo-ui";
import { IconPencil, IconPlus } from "@tabler/icons-react";
import { useEffect, useId, useState, type FormEvent } from "react";

import { ApiError } from "../lib/api";
import { ErrorNote } from "./chrome";
import { FieldInput } from "./field-input";

/**
 * The same values, set on every ticked record — or on everything the
 * table matches.
 *
 * What the selection bar offers instead of a menu of fixed actions: which
 * field, and what every record gets — the status, the next contact, the
 * owner — with another field added when one change is several. Laid out
 * as every form dialog in the panel is: a form in the dialog, one labelled
 * control under another, the refusal in the dialog and the submit in the
 * footer. The value is typed in the card's own control (`FieldInput`), and
 * the engine reads it as a record's `PATCH` reads it (`POST …/bulk`,
 * `action: "update"`).
 *
 * Which fields: whatever this person may change on a record, less what
 * cannot be one value on many records — a unique field — and what the CRM
 * writes itself. The owner is among them for an administrator, and
 * changing it is allocation, which its description says.
 */
export function BulkEditDialog({
  open,
  onOpenChange,
  model,
  count,
  allMatching,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  model: PanelModel;
  /** How many records the change is about. */
  count: number;
  /** The change is about everything the table matches, not the ticks. */
  allMatching: boolean;
  /** Runs the change. Rejects with the engine's refusal. */
  onSubmit: (data: Record<string, unknown>) => Promise<void>;
}) {
  const fields = bulkFields(model);
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  // Every opening starts afresh, on the field the table already changes in
  // place when there is one — a client's status.
  useEffect(() => {
    if (!open) return;
    const first =
      fields.find((field) => model.editableColumns.includes(field.name)) ?? fields[0] ?? null;
    setRows(first ? [blank(first)] : []);
    setError(null);
    // `fields` is derived from the model on every render.
  }, [open, model]);

  const chosen = new Set(rows.map((row) => row.field));
  const errors = error instanceof ApiError ? error.fields : {};
  const noun = count === 1 ? model.singular.toLowerCase() : model.plural.toLowerCase();
  const ready =
    rows.length > 0 &&
    rows.every((row) => {
      const field = fields.find((entry) => entry.name === row.field);
      return field !== undefined && !(field.required && isEmpty(row.value));
    });

  const close = (next: boolean) => {
    if (busy) return;
    onOpenChange(next);
  };

  const update = (index: number, next: Row) => {
    setRows((current) => current.map((row, position) => (position === index ? next : row)));
    setError(null);
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(Object.fromEntries(rows.map((row) => [row.field, row.value ?? null])));
      setBusy(false);
      onOpenChange(false);
    } catch (cause) {
      setError(cause);
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={close} dismissible={!busy}>
      <Dialog.Content>
        <form onSubmit={(event) => void submit(event)}>
          <Dialog.Header>
            <Dialog.Title>
              Change {count} {noun}
            </Dialog.Title>
            <Dialog.Description>
              {allMatching
                ? `Every ${model.singular.toLowerCase()} the table matches gets the values below.`
                : `The ${count === 1 ? "ticked" : `${count} ticked`} ${noun} ${count === 1 ? "gets" : "get"} the values below.`}{" "}
              {count === 1 ? "" : `${model.plural} that already have them are left as they are.`}
            </Dialog.Description>
          </Dialog.Header>
          <Dialog.Body className="space-y-4">
            {rows.map((row, index) => (
              <BulkRow
                key={index}
                index={index}
                model={model}
                row={row}
                field={fields.find((entry) => entry.name === row.field)}
                items={fields
                  .filter((entry) => entry.name === row.field || !chosen.has(entry.name))
                  .map((entry) => ({ value: entry.name, label: entry.label }))}
                error={errors[row.field]}
                removable={rows.length > 1}
                disabled={busy}
                onPick={(name) => {
                  const picked = fields.find((entry) => entry.name === name);
                  if (picked) update(index, blank(picked));
                }}
                onValue={(value) => update(index, { field: row.field, value })}
                onRemove={() => {
                  setRows((current) => current.filter((_, position) => position !== index));
                  setError(null);
                }}
              />
            ))}
            {rows.length > 0 && rows.length < fields.length ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                icon={IconPlus}
                disabled={busy}
                className="-ml-2"
                onClick={() => {
                  const next = fields.find((entry) => !chosen.has(entry.name));
                  if (next) setRows((current) => [...current, blank(next)]);
                }}
              >
                Change another field
              </Button>
            ) : null}
            {/* A refusal about one field is said under it; anything else, here. */}
            <ErrorNote error={rows.some((row) => errors[row.field]) ? null : error} />
          </Dialog.Body>
          <Dialog.Footer>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => close(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              icon={IconPencil}
              loading={busy}
              disabled={!ready}
            >
              Apply to {count} {noun}
            </Button>
          </Dialog.Footer>
        </form>
      </Dialog.Content>
    </Dialog>
  );
}

interface Row {
  field: string;
  value: unknown;
}

/**
 * One field of the change: which one, and the value it gets.
 *
 * The picker is labelled by hand rather than by a `Field`: Base UI's field
 * names its control after the visible label, and every row's label is
 * "Field" — so a screen reader, and a test, could not tell the second
 * picker from the first. The value is a `Field` like any form's.
 */
function BulkRow({
  index,
  model,
  row,
  field,
  items,
  error,
  removable,
  disabled,
  onPick,
  onValue,
  onRemove,
}: {
  index: number;
  model: PanelModel;
  row: Row;
  field: PanelField | undefined;
  items: { value: string; label: string }[];
  error: string | undefined;
  removable: boolean;
  disabled: boolean;
  onPick: (name: string) => void;
  onValue: (value: unknown) => void;
  onRemove: () => void;
}) {
  const id = useId();
  return (
    <div className={index === 0 ? "space-y-3" : "space-y-3 border-t border-heyo-hairline pt-4"}>
      <div className="flex flex-col gap-1.5">
        <Label
          htmlFor={id}
          aside={
            removable ? (
              <button
                type="button"
                disabled={disabled}
                aria-label={`Remove ${field?.label ?? "this field"}`}
                className="cursor-pointer text-xs font-normal text-heyo-subtle transition-colors hover:text-heyo-default disabled:cursor-not-allowed heyo-focus"
                onClick={onRemove}
              >
                Remove
              </button>
            ) : undefined
          }
        >
          Field
        </Label>
        {/* `items` on the root too, so the trigger reads as the label at once. */}
        <Select
          value={row.field}
          items={items}
          disabled={disabled}
          onValueChange={(next) => onPick(String(next ?? ""))}
        >
          <Select.Trigger id={id} className="w-full" aria-label={`Field ${index + 1}`} />
          <Select.Content items={items} />
        </Select>
      </div>
      {field ? (
        <Field
          label={`New ${field.label.toLowerCase()}`}
          description={describe(field, model)}
          error={error}
        >
          <FieldInput
            field={
              field.type === "select" || field.type === "relation"
                ? { ...field, options: { placeholder: "Choose…", ...field.options } }
                : field
            }
            value={row.value}
            onChange={onValue}
            disabled={disabled}
          />
        </Field>
      ) : null}
    </div>
  );
}

/**
 * The fields a change may set on many records: what this person may
 * change on one, less a unique field and the CRM's own columns.
 */
export function bulkFields(model: PanelModel): PanelField[] {
  return model.fields.filter((field) => !field.readOnly && !field.system && !field.unique);
}

/** What the value's field says under it: the owner's consequence, else the model's own words. */
function describe(field: PanelField, model: PanelModel): string | undefined {
  if (field.type === "user" && field.options.owner === true) {
    return `Moves them as allocations: one batch in the history per previous owner, and a webhook per ${model.singular.toLowerCase()}.`;
  }
  return field.description;
}

/** A row for a field, starting where its control starts: off for a switch, empty otherwise. */
function blank(field: PanelField): Row {
  return { field: field.name, value: field.type === "boolean" ? false : null };
}

function isEmpty(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    value === "" ||
    (Array.isArray(value) && value.length === 0)
  );
}
