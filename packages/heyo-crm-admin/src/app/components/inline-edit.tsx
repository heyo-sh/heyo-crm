import type { PanelField, RelatedRecord } from "@heyo-sh/heyo-crm/types";
import { Button, Popover, Select, Switch, cn } from "@heyo-sh/heyo-ui";
import { IconPencil } from "@tabler/icons-react";
import { useId, useMemo, useState, type FormEvent, type ReactNode } from "react";

import { ApiError } from "../lib/api";
import { useMembers } from "../lib/members";
import { choiceLabel } from "../lib/states";
import { toast } from "../lib/toast";
import { sameValue } from "../lib/value";
import { choices, FieldInput } from "./field-input";

/**
 * One cell of a table, changed where it is.
 *
 * Which columns are is the model's (`editableColumns`), chosen by an
 * administrator in the table's Columns menu, so a salesperson working down
 * a list sets each client's status from the row instead of opening every
 * card. What this cell is *for* a given person is decided by the table:
 * a field that is read-only to them, a record that is archived, a model
 * they may not update — the plain cell is drawn instead.
 *
 * The control is the one the field already has, at the table's size:
 *
 * - **A choice** — a select, a team member — is heyo-ui's `Select`, the
 *   same control a role is changed with in a team table. Picking is the
 *   save: there is nothing to type and nothing to confirm.
 * - **Yes / no** is a `Switch`, which applies at once by definition.
 * - **Anything typed** — a note, a date, a number — opens a popover with
 *   the card's own control (`FieldInput`) and Save: Enter saves a one-line
 *   value, ⌘Enter a note, Esc leaves the value as it was. A refusal stays
 *   in the popover with the server's sentence, and the draft is kept.
 *
 * The write itself is the caller's (`onSave`): the record's own `PATCH`,
 * one field, with the version the row was loaded at and the model's
 * revision, so a row that is out of date is refused rather than written
 * over somebody's newer change.
 */
export function EditableCell({
  field,
  value,
  display,
  recordName,
  related,
  onSave,
}: {
  field: PanelField;
  value: unknown;
  /** What the cell shows when the value is typed: the plain cell's rendering. */
  display: ReactNode;
  /** The row's title, for the control's name: "Status of Jan Kowalski". */
  recordName: string;
  related?: Record<string, RelatedRecord>;
  /** Writes the value. Rejects with the server's refusal. */
  onSave: (value: unknown) => Promise<void>;
}) {
  const label = `${field.label} of ${recordName}`;
  // What was just picked, shown while it is being saved — and dropped
  // either way once the save answers: the row then holds what was stored.
  const [pending, setPending] = useState<{ value: unknown } | null>(null);
  const shown = pending ? pending.value : value;

  /**
   * A pick that is the save. One at a time: the next is made from the row
   * the first one answers with, or it would carry a version already spent.
   */
  const commit = async (next: unknown) => {
    if (pending || sameValue(next, value)) return;
    setPending({ value: next });
    try {
      await onSave(next);
    } catch (cause) {
      toast.error(cause);
    } finally {
      setPending(null);
    }
  };

  if (field.type === "select") {
    return (
      <ChoiceSelect
        label={label}
        value={shown}
        items={choiceItems(field)}
        onPick={(next) => void commit(next)}
      />
    );
  }
  if (field.type === "user") {
    return (
      <MemberSelect
        field={field}
        label={label}
        value={shown}
        onPick={(next) => void commit(next)}
        {...(related ? { related } : {})}
      />
    );
  }
  if (field.type === "boolean") {
    return (
      <Switch
        aria-label={label}
        checked={shown === true}
        onCheckedChange={(next) => void commit(next)}
      />
    );
  }
  return (
    <PopoverCell
      field={field}
      value={value}
      display={display}
      label={label}
      onSave={onSave}
      {...(related ? { related } : {})}
    />
  );
}

/** Sent for "nothing chosen": a list item needs a value, and `""` reads as none. */
const none = "__none__";

/** A select field's choices as the table's select lists them, "—" first when it may be empty. */
function choiceItems(field: PanelField): { value: string; label: string }[] {
  return [
    ...(field.required ? [] : [{ value: none, label: "—" }]),
    ...choices(field).map((choice) => ({
      value: choice.value,
      label: choiceLabel(field, choice.value),
    })),
  ];
}

function ChoiceSelect({
  label,
  value,
  items,
  onPick,
}: {
  label: string;
  value: unknown;
  items: { value: string; label: string }[];
  onPick: (value: string | null) => void;
}) {
  const current = value === null || value === undefined || value === "" ? none : String(value);
  return (
    // `items` on the root as well: the trigger reads as the label, not the
    // stored value, before the list has ever been opened.
    <Select
      value={current}
      items={items}
      onValueChange={(next) => onPick(next === none || next === null ? null : String(next))}
    >
      <Select.Trigger size="sm" className="w-36" aria-label={label} />
      <Select.Content items={items} />
    </Select>
  );
}

function MemberSelect({
  field,
  label,
  value,
  related,
  onPick,
}: {
  field: PanelField;
  label: string;
  value: unknown;
  related?: Record<string, RelatedRecord>;
  onPick: (value: string | null) => void;
}) {
  const members = useMembers();
  const selected = typeof value === "string" && value !== "" ? value : null;
  const items = useMemo(() => {
    const list = [
      { value: none, label: field.options.owner === true ? "In the pool" : "—" },
      ...members.map((member) => ({ value: member.id, label: member.name ?? member.email })),
    ];
    // Whoever the record names is offered by the name the server resolved,
    // a colleague since deactivated included.
    if (selected && !members.some((member) => member.id === selected)) {
      const known = related?.[selected];
      list.push({ value: selected, label: known?.title ?? selected });
    }
    return list;
  }, [members, selected, related, field.options.owner]);
  return <ChoiceSelect label={label} value={selected} items={items} onPick={onPick} />;
}

function PopoverCell({
  field,
  value,
  display,
  label,
  related,
  onSave,
}: {
  field: PanelField;
  value: unknown;
  display: ReactNode;
  label: string;
  related?: Record<string, RelatedRecord>;
  onSave: (value: unknown) => Promise<void>;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<unknown>(value);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (event?: FormEvent) => {
    event?.preventDefault();
    if (saving) return;
    if (sameValue(draft, value)) {
      setOpen(false);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onSave(draft);
      setOpen(false);
    } catch (cause) {
      // Kept open, with the draft: the sentence goes under the control it
      // is about; a refusal about nothing in particular — a conflict, a
      // 403 — is the toast.
      const sentence = cause instanceof ApiError ? cause.fields[field.name] : undefined;
      if (sentence) setError(sentence);
      else toast.error(cause);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (saving) return;
        setOpen(next);
        // Every opening starts from the row as it is now, not from a draft
        // that was walked away from.
        if (next) {
          setDraft(value);
          setError(null);
        }
      }}
    >
      <Popover.Trigger
        render={
          <button
            type="button"
            aria-label={label}
            className={cn(
              "group/cell -mx-2 -my-1 inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-left whitespace-nowrap",
              "transition-colors hover:bg-heyo-control-hover data-[popup-open]:bg-heyo-control-hover heyo-focus",
            )}
          >
            {display}
            <IconPencil
              aria-hidden
              className="size-3.5 shrink-0 text-heyo-subtle opacity-0 transition-opacity group-hover/cell:opacity-100 group-focus-visible/cell:opacity-100 group-data-[popup-open]/cell:opacity-100"
            />
          </button>
        }
      />
      <Popover.Content align="start" className={field.type === "textarea" ? "w-96" : "w-80"}>
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => void save(event)}
          onKeyDown={(event) => {
            // A note takes Enter as a new line; ⌘Enter is "done" everywhere.
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              void save();
            }
          }}
        >
          <div className="flex flex-col gap-1.5">
            <label htmlFor={id} className="text-sm leading-5 font-medium text-heyo-default">
              {field.label}
            </label>
            <FieldInput
              id={id}
              field={field}
              value={draft}
              onChange={setDraft}
              disabled={saving}
              {...(related ? { related } : {})}
            />
            {error ? <p className="m-0 text-xs leading-4 text-heyo-danger">{error}</p> : null}
          </div>
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={saving}
              onClick={() => setOpen(false)}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" variant="primary" loading={saving}>
              Save
            </Button>
          </div>
        </form>
      </Popover.Content>
    </Popover>
  );
}
