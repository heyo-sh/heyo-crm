import type {
  FieldDefinition,
  FieldTypeDescription,
  PanelFieldType,
} from "@heyo-sh/heyo-crm/types";
import {
  Badge,
  Button,
  Checkbox,
  Dropdown,
  Input,
  Kbd,
  Select,
  Text,
  Tooltip,
  cn,
} from "@heyo-sh/heyo-ui";
import {
  IconArchive,
  IconArrowDown,
  IconArrowUp,
  IconCheck,
  IconChevronDown,
  IconCopy,
  IconDots,
  IconGripVertical,
  IconLock,
  IconTag,
  IconX,
} from "@tabler/icons-react";
import { useId, type KeyboardEvent, type ReactNode } from "react";

import { iconForFieldType } from "../../lib/icons";
import { usePanel } from "../../lib/panel";
import { ErrorNote } from "../../components/chrome";
import {
  type FieldDraft,
  alt,
  labelExamples,
  messageOf,
  parseChoicesText,
  titleTypes,
  typeLabel,
} from "./draft";
import { ChoicesEditor, choiceValues } from "./choices";

// ---------------------------------------------------------------------------
// The fields: a list, a row opened into its settings
// ---------------------------------------------------------------------------

/**
 * One field: a row that says what it is, opened in place into what it is made
 * of: the grip and ⌥↑ / ⌥↓ to move it, the chevron to open it, the menu for the
 * rest.
 */
export function FieldItem({
  field,
  stored,
  index,
  count,
  open,
  dirty,
  title,
  targets,
  error,
  disabled,
  ownerTaken,
  dragging,
  draggable,
  register,
  onToggle,
  onClose,
  onChange,
  onFinish,
  onMove,
  onTitle,
  onDuplicate,
  onArchive,
  onDiscard,
  onArm,
  onDragStart,
  onDragEnter,
  onDragEnd,
}: {
  field: FieldDraft;
  stored: FieldDefinition | undefined;
  index: number;
  count: number;
  open: boolean;
  dirty: boolean;
  /** The field a record is called by. */
  title: boolean;
  targets: { id: string; plural: string }[];
  error: unknown;
  disabled: boolean;
  /** Another field of the model, archived or not, is its owner already. */
  ownerTaken: boolean;
  dragging: boolean;
  draggable: boolean;
  register: (target: "header" | "label") => (element: HTMLElement | null) => void;
  onToggle: () => void;
  onClose: () => void;
  onChange: (patch: Partial<FieldDraft>) => void;
  onFinish: () => void;
  onMove: (by: -1 | 1) => void;
  onTitle: () => void;
  onDuplicate: () => void;
  onArchive: () => void;
  onDiscard: () => void;
  onArm: (armed: boolean) => void;
  onDragStart: () => void;
  onDragEnter: () => void;
  onDragEnd: () => void;
}) {
  const { config } = usePanel();
  const types = config.fieldTypes;
  const panelId = useId();
  const fresh = field.id === null;
  const label = field.label.trim();
  const TypeIcon = iconForFieldType(field.type);
  const message = error ? messageOf(error) : null;
  const canTitle = !fresh && !title && titleTypes.has(field.type);

  const onRowKeyDown = (event: KeyboardEvent<HTMLLIElement>) => {
    // Esc on an open field's row closes it, wherever in it the focus is
    // (an open select or list closes itself first and says so).
    if (event.key === "Escape" && open && !event.defaultPrevented) {
      event.preventDefault();
      onClose();
      return;
    }
    if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    event.preventDefault();
    onMove(event.key === "ArrowUp" ? -1 : 1);
  };

  return (
    <li
      data-field-row={field.id ?? "new"}
      aria-label={label || "New field"}
      draggable={draggable}
      onKeyDown={onRowKeyDown}
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", label);
        onDragStart();
      }}
      onDragEnter={onDragEnter}
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => event.preventDefault()}
      onDragEnd={onDragEnd}
      className={cn(
        "group/row transition-[background-color,opacity] duration-100",
        index > 0 && "border-t border-heyo-hairline",
        index === 0 && "rounded-t-lg sm:rounded-t-none",
        open && "bg-heyo-tint",
        dragging && "opacity-40",
      )}
    >
      <div className="flex items-center gap-1 pr-1.5 pl-1">
        <span
          aria-hidden
          onPointerDown={() => onArm(true)}
          onPointerUp={() => onArm(false)}
          className={cn(
            "flex size-5 shrink-0 items-center justify-center rounded text-heyo-inactive opacity-0 transition-opacity group-hover/row:opacity-100",
            disabled ? "invisible" : "cursor-grab active:cursor-grabbing",
          )}
        >
          <IconGripVertical className="size-3.5" />
        </span>
        <button
          ref={register("header")}
          type="button"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          onClick={onToggle}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-md py-2.5 pr-1 text-left heyo-focus"
        >
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-heyo-base text-heyo-subtle ring-1 ring-heyo-line">
            <TypeIcon className="size-4" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-1.5">
              <span
                className={cn(
                  "truncate text-sm font-medium",
                  label ? "text-heyo-strong" : "text-heyo-inactive",
                )}
              >
                {label || "New field"}
              </span>
              {field.locked ? (
                <Tooltip content="Built in: the product reads it by name. Its label and description are yours.">
                  <IconLock aria-label="Built in" className="size-3 shrink-0 text-heyo-inactive" />
                </Tooltip>
              ) : null}
              {fresh ? (
                <Badge size="sm" variant="brand">
                  new
                </Badge>
              ) : dirty ? (
                <Tooltip content="Changed, not saved yet">
                  <span
                    aria-label="Unsaved"
                    className="size-1.5 shrink-0 rounded-full bg-heyo-warning"
                  />
                </Tooltip>
              ) : null}
            </span>
            <FieldSummary field={field} title={title} targets={targets} types={types} />
            {message && !open ? (
              <Text size="xs" className="mt-0.5 block text-heyo-danger">
                {message}
              </Text>
            ) : null}
          </span>
          <Text
            size="sm"
            tone="subtle"
            as="span"
            className="hidden w-28 shrink-0 truncate sm:inline"
          >
            {typeLabel(types, field.type)}
          </Text>
          <IconChevronDown
            aria-hidden
            className={cn(
              "size-4 shrink-0 text-heyo-subtle transition-transform duration-150",
              open && "rotate-180",
            )}
          />
        </button>
        <FieldMenu
          name={label || (fresh ? "the new field" : (stored?.label ?? "the field"))}
          first={index === 0}
          last={index === count - 1}
          fresh={fresh}
          locked={field.locked}
          disabled={disabled}
          canTitle={canTitle}
          onMove={onMove}
          onTitle={onTitle}
          onDuplicate={onDuplicate}
          onArchive={onArchive}
          onDiscard={onDiscard}
        />
      </div>

      {open ? (
        <FieldPanel
          id={panelId}
          field={field}
          stored={stored}
          error={error}
          disabled={disabled}
          ownerTaken={ownerTaken}
          targets={targets}
          labelRef={register("label")}
          onChange={onChange}
          onFinish={onFinish}
          onDiscard={onDiscard}
        />
      ) : null}
    </li>
  );
}

/** Under a field's label: its rules and settings, in words. */
function FieldSummary({
  field,
  title,
  targets,
  types,
}: {
  field: FieldDraft;
  title: boolean;
  targets: { id: string; plural: string }[];
  types: FieldTypeDescription[];
}) {
  const kind = types.find((entry) => entry.type === field.type)?.options;
  const parts: ReactNode[] = [];
  if (title) {
    parts.push(
      <span key="title" className="inline-flex items-center gap-1 text-heyo-default">
        <IconTag className="size-3.5" aria-hidden />
        names a record
      </span>,
    );
  }
  if (kind === "member" && field.owner) parts.push(<span key="owner">owner of the record</span>);
  if (field.required) parts.push(<span key="required">required</span>);
  if (field.unique) parts.push(<span key="unique">unique</span>);
  else if (field.indexed) parts.push(<span key="indexed">indexed</span>);
  if (kind === "choices") {
    const n = parseChoicesText(field.choices).length;
    parts.push(
      <span key="choices">{n === 0 ? "no choices yet" : `${n} choice${n === 1 ? "" : "s"}`}</span>,
    );
  }
  if (kind === "relation") {
    const target = targets.find((entry) => entry.id === field.target)?.plural ?? "…";
    parts.push(
      <span key="target">
        → {target}
        {field.multiple ? ", many" : ""}
      </span>,
    );
  }
  if (field.type === "number" && (field.min.trim() || field.max.trim())) {
    const min = field.min.trim();
    const max = field.max.trim();
    parts.push(
      <span key="bounds" className="tabular-nums">
        {min && max ? `${min} – ${max}` : min ? `at least ${min}` : `at most ${max}`}
      </span>,
    );
  }
  if (field.type === "number" && field.integer)
    parts.push(<span key="integer">whole numbers</span>);
  if ((field.type === "text" || field.type === "textarea") && field.maxLength.trim()) {
    parts.push(<span key="length">up to {field.maxLength.trim()} characters</span>);
  }
  if (parts.length === 0) parts.push(<span key="optional">optional</span>);
  // Parts apart, no separators: a wrapped line never starts with one.
  return (
    <span className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs whitespace-nowrap text-heyo-subtle">
      {parts}
    </span>
  );
}

/**
 * An open field: its label, its type, the description, what its type
 * takes, and the rules — each rule saying what it means, or why it cannot
 * apply to this type.
 */
function FieldPanel({
  id,
  field,
  stored,
  error,
  disabled,
  ownerTaken,
  targets,
  labelRef,
  onChange,
  onFinish,
  onDiscard,
}: {
  id: string;
  field: FieldDraft;
  stored: FieldDefinition | undefined;
  error: unknown;
  disabled: boolean;
  ownerTaken: boolean;
  targets: { id: string; plural: string }[];
  labelRef: (element: HTMLElement | null) => void;
  onChange: (patch: Partial<FieldDraft>) => void;
  onFinish: () => void;
  onDiscard: () => void;
}) {
  const { config } = usePanel();
  const types = config.fieldTypes;
  const fresh = field.id === null;
  const type = types.find((entry) => entry.type === field.type);
  const kind = type?.options ?? "none";
  const owner = kind === "member" && field.owner;
  const canUnique = !owner && (type?.unique ?? false);
  const canIndex = !owner && (type?.indexed ?? false);
  const noun = (type?.label ?? field.type).toLowerCase();
  const name = field.label.trim() || (fresh ? "the new field" : (stored?.label ?? "the field"));

  // A saved field may become what its stored type converts to; a built-in
  // one keeps its type.
  const from = stored ? types.find((entry) => entry.type === stored.type) : undefined;
  const conversions = stored
    ? types.filter(
        (entry) =>
          entry.type === stored.type ||
          (!stored.locked && from?.convertibleTo.includes(entry.type)),
      )
    : [];
  const typeItems = conversions.map((entry) => ({ value: entry.type, label: entry.label }));
  const targetItems = targets.map((entry) => ({ value: entry.id, label: entry.plural }));

  return (
    <div id={id} className="space-y-5 pt-1 pr-3 pb-5 pl-[3.25rem]">
      {error ? <ErrorNote error={error} /> : null}

      <div className={cn("grid gap-4", !fresh && "sm:grid-cols-[minmax(0,1fr)_13rem]")}>
        <Input
          ref={labelRef as (element: HTMLInputElement | null) => void}
          label="Label"
          value={field.label}
          disabled={disabled}
          placeholder={`e.g. ${labelExamples[field.type] ?? "Website"}`}
          description={fresh ? "What the form, the table and the filters call it." : undefined}
          onChange={(event) => onChange({ label: event.target.value })}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.metaKey && !event.ctrlKey) {
              event.preventDefault();
              onFinish();
            }
            if (event.key === "Backspace" && fresh && field.label === "") {
              event.preventDefault();
              onDiscard();
            }
          }}
        />
        {fresh ? null : (
          <Select
            label="Type"
            value={field.type}
            items={typeItems}
            disabled={disabled || typeItems.length <= 1}
            description={
              stored?.locked
                ? "Built in: the product reads it as it is."
                : typeItems.length <= 1
                  ? `A ${noun} field does not become another type.`
                  : "Every stored value is re-read; refused if one does not fit."
            }
            onValueChange={(next) => onChange({ type: next as PanelFieldType })}
          >
            <Select.Trigger aria-label={`Type of ${name}`} className="w-full" />
            <Select.Content items={typeItems} />
          </Select>
        )}
      </div>

      {fresh ? (
        <TypeTiles
          types={types}
          value={field.type}
          disabled={disabled}
          onChange={(next) => onChange({ type: next })}
        />
      ) : null}

      <Input
        label="Description"
        optional
        value={field.description}
        disabled={disabled}
        placeholder="Shown under the field in the form."
        onChange={(event) => onChange({ description: event.target.value })}
      />

      {kind === "choices" ? (
        <ChoicesEditor
          value={field.choices}
          stored={stored ? choiceValues(stored.options) : []}
          disabled={disabled}
          onChange={(choices) => onChange({ choices })}
        />
      ) : null}

      {kind === "relation" ? (
        <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start">
          <Select
            label="Points to"
            value={field.target}
            items={targetItems}
            // The engine refuses a new target while links exist; a saved
            // relation keeps the one it was made with.
            disabled={disabled || !fresh}
            description={fresh ? "The model whose records it links to." : "Fixed once saved."}
            onValueChange={(next) => onChange({ target: String(next) })}
          >
            <Select.Trigger aria-label="Points to" className="w-full" />
            <Select.Content items={targetItems} />
          </Select>
          <Checkbox
            label="Many"
            description="A record may link to several."
            checked={field.multiple}
            disabled={disabled}
            wrapperClassName="sm:pt-7"
            onCheckedChange={(multiple) => onChange({ multiple })}
          />
        </div>
      ) : null}

      {kind === "member" ? (
        <Checkbox
          label="Owner of the record"
          description={
            ownerTaken && !field.owner
              ? "This model has an owner field already; there is one per model."
              : fresh
                ? "Whose the record is: a salesperson who sees their own records sees the ones they own, and changing it moves the record as an allocation does. Chosen when the field is made."
                : "Chosen when the field was made; it stays as it is."
          }
          checked={field.owner}
          // Fixed once saved: turning it on would move every record's owner,
          // turning it off would leave the owner nowhere.
          disabled={disabled || !fresh || (ownerTaken && !field.owner)}
          onCheckedChange={(checked) => onChange({ owner: checked })}
        />
      ) : null}

      {field.type === "number" ? (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-[8rem_8rem_auto]">
          <Input
            label="Min"
            optional
            type="number"
            value={field.min}
            disabled={disabled}
            onChange={(event) => onChange({ min: event.target.value })}
          />
          <Input
            label="Max"
            optional
            type="number"
            value={field.max}
            disabled={disabled}
            onChange={(event) => onChange({ max: event.target.value })}
          />
          <Checkbox
            label="Whole numbers"
            description="No fractions."
            checked={field.integer}
            disabled={disabled}
            wrapperClassName="col-span-2 sm:col-span-1 sm:pt-7"
            onCheckedChange={(integer) => onChange({ integer })}
          />
        </div>
      ) : null}

      {field.type === "text" || field.type === "textarea" ? (
        <Input
          label="Max length"
          optional
          type="number"
          value={field.maxLength}
          disabled={disabled}
          fieldClassName="max-w-40"
          onChange={(event) => onChange({ maxLength: event.target.value })}
        />
      ) : null}

      <div role="group" aria-label={`Rules of ${name}`} className="space-y-2.5">
        <span className="block text-sm leading-5 font-medium text-heyo-default select-none">
          Rules
        </span>
        <div className="grid gap-x-6 gap-y-3 sm:grid-cols-3">
          <Checkbox
            aria-label="Required"
            label="Required"
            description={
              owner
                ? "Never: a record without an owner is in the pool."
                : "Every record needs a value. Refused while one has none."
            }
            checked={!owner && field.required}
            disabled={disabled || owner}
            onCheckedChange={(required) => onChange({ required })}
          />
          <Checkbox
            aria-label="Unique"
            label="Unique"
            description={
              canUnique
                ? "No two records share a value. Refused while two do."
                : owner
                  ? "Never: one person owns many records."
                  : `A ${noun} field cannot be unique.`
            }
            checked={canUnique && field.unique}
            disabled={disabled || !canUnique}
            onCheckedChange={(unique) =>
              onChange(unique ? { unique: true, indexed: true } : { unique: false })
            }
          />
          <Checkbox
            aria-label="Indexed"
            label="Indexed"
            description={
              owner
                ? "Always: it has an index of its own."
                : !canIndex
                  ? `A ${noun} field cannot be indexed.`
                  : field.unique
                    ? "Always, being unique."
                    : "Quick to filter and sort by, however many records."
            }
            checked={owner || (canIndex && (field.indexed || field.unique))}
            disabled={disabled || !canIndex || field.unique}
            onCheckedChange={(indexed) => onChange({ indexed })}
          />
        </div>
      </div>

      <Text size="xs" tone="subtle" className="text-pretty">
        {field.name ? (
          <>
            Records, imports and the API know it as{" "}
            <span className="font-mono text-heyo-default">{field.name}</span>.
          </>
        ) : (
          "Its name for records, imports and the API is made from the label when it is saved."
        )}
        {field.locked
          ? " Built in: the product reads it by name, so its type stays and it cannot be archived; its label and description are yours."
          : ""}
      </Text>
    </div>
  );
}

/**
 * A new field's type, chosen by looking at it: a tile per type with its
 * glyph, the chosen one ringed, and the type's own sentence under them.
 * A saved field changes type in a select of what it may become instead.
 */
function TypeTiles({
  types,
  value,
  disabled,
  onChange,
}: {
  types: FieldTypeDescription[];
  value: PanelFieldType;
  disabled: boolean;
  onChange: (type: PanelFieldType) => void;
}) {
  const labelId = useId();
  const chosen = types.find((entry) => entry.type === value);
  return (
    <div role="group" aria-labelledby={labelId} className="space-y-2">
      <span
        id={labelId}
        className="block text-sm leading-5 font-medium text-heyo-default select-none"
      >
        Type
      </span>
      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
        {types.map((entry) => {
          const Glyph = iconForFieldType(entry.type);
          const selected = entry.type === value;
          return (
            <button
              key={entry.type}
              type="button"
              aria-pressed={selected}
              title={entry.description}
              disabled={disabled}
              onClick={() => onChange(entry.type)}
              className={cn(
                "flex h-9 items-center gap-2 rounded-lg px-2.5 text-left text-sm transition-colors duration-100 ease-heyo heyo-focus",
                selected
                  ? "bg-heyo-base font-medium text-heyo-strong ring-2 ring-heyo-strong"
                  : "bg-heyo-base text-heyo-default ring-1 ring-heyo-line enabled:hover:ring-heyo-subtle",
                disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer",
              )}
            >
              <Glyph
                aria-hidden
                className={cn(
                  "size-4 shrink-0",
                  selected ? "text-heyo-strong" : "text-heyo-subtle",
                )}
              />
              <span className="min-w-0 flex-1 truncate">{entry.label}</span>
              {selected ? <IconCheck aria-hidden className="size-3.5 shrink-0" /> : null}
            </button>
          );
        })}
      </div>
      {chosen ? (
        <Text size="xs" tone="subtle">
          {chosen.description}
        </Text>
      ) : null}
    </div>
  );
}

function FieldMenu({
  name,
  first,
  last,
  fresh,
  locked,
  disabled,
  canTitle,
  onMove,
  onTitle,
  onDuplicate,
  onArchive,
  onDiscard,
}: {
  name: string;
  first: boolean;
  last: boolean;
  fresh: boolean;
  locked: boolean;
  disabled: boolean;
  canTitle: boolean;
  onMove: (by: -1 | 1) => void;
  onTitle: () => void;
  onDuplicate: () => void;
  onArchive: () => void;
  onDiscard: () => void;
}) {
  return (
    <Dropdown>
      <Dropdown.Trigger
        render={
          <Button
            size="sm"
            variant="ghost"
            shape="square"
            icon={IconDots}
            disabled={disabled}
            aria-label={`Actions for ${name}`}
            className="shrink-0 text-heyo-subtle"
          />
        }
      />
      <Dropdown.Content align="end" className="w-56">
        <Dropdown.Item
          icon={IconArrowUp}
          disabled={first}
          shortcut={<Kbd>{alt} ↑</Kbd>}
          onClick={() => onMove(-1)}
        >
          Move up
        </Dropdown.Item>
        <Dropdown.Item
          icon={IconArrowDown}
          disabled={last}
          shortcut={<Kbd>{alt} ↓</Kbd>}
          onClick={() => onMove(1)}
        >
          Move down
        </Dropdown.Item>
        {canTitle ? (
          <Dropdown.Item icon={IconTag} onClick={onTitle}>
            Name records by it
          </Dropdown.Item>
        ) : null}
        <Dropdown.Item icon={IconCopy} onClick={onDuplicate}>
          Duplicate
        </Dropdown.Item>
        {fresh ? (
          <>
            <Dropdown.Separator />
            <Dropdown.Item destructive icon={IconX} onClick={onDiscard}>
              Discard
            </Dropdown.Item>
          </>
        ) : !locked ? (
          <>
            <Dropdown.Separator />
            <Dropdown.Item destructive icon={IconArchive} onClick={onArchive}>
              Archive…
            </Dropdown.Item>
          </>
        ) : null}
      </Dropdown.Content>
    </Dropdown>
  );
}

/** Under the list: a field of a given type, added and opened in one click. */
export function QuickAdd({
  types,
  disabled,
  onAdd,
}: {
  types: FieldTypeDescription[];
  disabled: boolean;
  onAdd: (type: PanelFieldType) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1">
      <Text size="xs" tone="subtle" as="span" className="mr-0.5">
        Add quickly:
      </Text>
      {types.map((entry) => {
        const Glyph = iconForFieldType(entry.type);
        return (
          <button
            key={entry.type}
            type="button"
            disabled={disabled}
            title={entry.description}
            aria-label={`Add a ${entry.label.toLowerCase()} field`}
            onClick={() => onAdd(entry.type)}
            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md bg-heyo-base px-1.5 text-xs text-heyo-default ring-1 ring-heyo-line transition-colors hover:bg-heyo-tint heyo-focus disabled:cursor-not-allowed disabled:opacity-60"
          >
            <Glyph aria-hidden className="size-3 shrink-0 text-heyo-subtle" />
            {entry.label}
          </button>
        );
      })}
    </div>
  );
}

/** A row of a list that does not open: the CRM's own fields, the archived ones. */
export function SimpleRow({
  type,
  label,
  detail,
  aside,
  muted,
}: {
  type: string;
  label: string;
  detail: string;
  aside: ReactNode;
  muted?: boolean;
}) {
  const Glyph = iconForFieldType(type);
  return (
    <li className="flex items-center gap-3 py-2.5 pr-3 pl-[1.625rem]">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-heyo-base text-heyo-subtle ring-1 ring-heyo-line">
        <Glyph className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span
          className={cn(
            "block truncate text-sm font-medium",
            muted ? "text-heyo-subtle" : "text-heyo-strong",
          )}
        >
          {label}
        </span>
        <span className="mt-0.5 block truncate text-xs text-heyo-subtle">{detail}</span>
      </span>
      <span className="flex shrink-0 items-center gap-1.5">{aside}</span>
    </li>
  );
}

/** A section's title, the line under it, and how many there are. */
export function SectionTitle({
  title,
  description,
  count,
}: {
  title: string;
  description: string;
  count?: number;
}) {
  return (
    <div>
      <Text size="sm" weight="medium" tone="strong" as="h2">
        {title}
        {count !== undefined ? (
          <span className="ml-1.5 font-normal text-heyo-subtle tabular-nums">{count}</span>
        ) : null}
      </Text>
      <Text size="xs" tone="subtle" className="text-pretty">
        {description}
      </Text>
    </div>
  );
}
