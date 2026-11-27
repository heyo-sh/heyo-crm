import type { PanelField, PanelModel } from "@heyo-sh/heyo-crm/types";
import { Badge, Button, Input, Popover, Select, Text } from "@heyo-sh/heyo-ui";
import { IconFilter, IconPlus, IconX } from "@tabler/icons-react";
import { useState } from "react";

import { useMembers } from "../lib/members";
import { choices } from "./field-input";

/**
 * Filters, drawn from the model's fields.
 *
 * Nothing here knows a field by name. The fields come from `GET /panel`,
 * the operators each type allows are listed below, and what leaves this
 * component is the `filter` JSON the engine compiles against the same
 * fields — so a model created a minute ago is filterable the way Clients
 * is, and a filter can only ever name a field that exists.
 *
 * The rows are edited in a popover and applied together: a table that
 * refetched on every keystroke of a half-typed condition would flicker
 * through results nobody asked for.
 */
export interface Condition {
  field: string;
  op: string;
  value: unknown;
}

const textOps = [
  { value: "like", label: "contains" },
  { value: "eq", label: "is" },
  { value: "ne", label: "is not" },
  { value: "exists", label: "is set" },
  { value: "missing", label: "is empty" },
];
const orderedOps = [
  { value: "eq", label: "is" },
  { value: "ne", label: "is not" },
  { value: "gt", label: "after / more than" },
  { value: "lt", label: "before / less than" },
  { value: "gte", label: "at least" },
  { value: "lte", label: "at most" },
  { value: "exists", label: "is set" },
  { value: "missing", label: "is empty" },
];
const choiceOps = [
  { value: "eq", label: "is" },
  { value: "ne", label: "is not" },
  { value: "exists", label: "is set" },
  { value: "missing", label: "is empty" },
];
const listOps = [
  { value: "contains", label: "includes" },
  { value: "exists", label: "is set" },
  { value: "missing", label: "is empty" },
];
const presenceOps = [
  { value: "exists", label: "is set" },
  { value: "missing", label: "is empty" },
];
const booleanOps = [{ value: "eq", label: "is" }];

function opsFor(field: PanelField) {
  switch (field.type) {
    case "number":
    case "date":
    case "datetime":
      return orderedOps;
    case "boolean":
      return booleanOps;
    case "select":
      return choiceOps;
    case "multiselect":
      return listOps;
    case "relation":
      return field.options.multiple === true ? listOps : presenceOps;
    case "user":
      return choiceOps;
    default:
      return textOps;
  }
}

/** Every field the panel was told about, the built-in model's system fields included. */
function filterableFields(model: PanelModel): PanelField[] {
  return model.fields;
}

/** The engine's shape: `missing` is the panel's word for `exists: false`. */
export function toQuery(conditions: Condition[]): string | undefined {
  const complete = conditions.filter((condition) => condition.field && condition.op);
  if (complete.length === 0) return undefined;
  return JSON.stringify(
    complete.map((condition) =>
      condition.op === "missing"
        ? { field: condition.field, op: "exists", value: false }
        : condition.op === "exists"
          ? { field: condition.field, op: "exists", value: true }
          : { field: condition.field, op: condition.op, value: condition.value ?? null },
    ),
  );
}

/**
 * The address's `filter` back into conditions: the same JSON `toQuery`
 * wrote, read leniently — a hand-edited link with something that is not a
 * condition list is no filter, never an error.
 */
export function fromQuery(text: string | null | undefined): Condition[] {
  if (!text) return [];
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) => {
      if (typeof entry !== "object" || entry === null) return [];
      const { field, op, value } = entry as { field?: unknown; op?: unknown; value?: unknown };
      if (typeof field !== "string" || typeof op !== "string") return [];
      if (op === "exists")
        return [{ field, op: value === false ? "missing" : "exists", value: null }];
      return [{ field, op, value: value ?? null }];
    });
  } catch {
    return [];
  }
}

export function FilterButton({
  model,
  conditions,
  onChange,
}: {
  model: PanelModel;
  conditions: Condition[];
  onChange: (conditions: Condition[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Condition[]>(conditions);
  const fields = filterableFields(model);
  const active = conditions.length;

  const edit = (index: number, patch: Partial<Condition>) =>
    setDraft((current) =>
      current.map((condition, position) =>
        position === index ? { ...condition, ...patch } : condition,
      ),
    );

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setDraft(conditions.length > 0 ? conditions : [blank(fields)]);
      }}
    >
      <Popover.Trigger
        render={
          <Button
            size="sm"
            variant={active > 0 ? "secondary" : "ghost"}
            icon={IconFilter}
            aria-label="Filters"
          >
            Filter
            {active > 0 ? (
              <Badge variant="contrast" size="sm" className="ml-1">
                {active}
              </Badge>
            ) : null}
          </Button>
        }
      />
      <Popover.Content
        align="start"
        className="w-[min(36rem,calc(100vw-2rem))]"
        title="Filters"
        description="Every condition has to hold. Applied on the server, to the whole set."
      >
        <div className="space-y-2">
          {draft.map((condition, index) => {
            const field = fields.find((entry) => entry.name === condition.field);
            const ops = field ? opsFor(field) : textOps;
            // `items` on the root too: Base UI shows the raw value until the list
            // has been opened once unless the root knows the labels.
            const fieldItems = fields.map((entry) => ({ value: entry.name, label: entry.label }));
            const needsValue = !["exists", "missing"].includes(condition.op);
            return (
              <div key={index} className="flex flex-wrap items-center gap-2">
                <Select
                  value={condition.field}
                  items={fieldItems}
                  onValueChange={(next) => {
                    const chosen = fields.find((entry) => entry.name === String(next));
                    edit(index, {
                      field: String(next),
                      op: chosen ? (opsFor(chosen)[0]?.value ?? "eq") : "eq",
                      value: null,
                    });
                  }}
                >
                  <Select.Trigger size="sm" className="w-40" aria-label={`Field ${index + 1}`} />
                  <Select.Content items={fieldItems} />
                </Select>
                <Select
                  value={condition.op}
                  items={ops}
                  onValueChange={(next) => edit(index, { op: String(next) })}
                >
                  <Select.Trigger size="sm" className="w-36" aria-label={`Operator ${index + 1}`} />
                  <Select.Content items={ops} />
                </Select>
                {needsValue && field ? (
                  <ValueInput
                    field={field}
                    value={condition.value}
                    onChange={(value) => edit(index, { value })}
                    label={`Value ${index + 1}`}
                  />
                ) : null}
                <Button
                  size="sm"
                  variant="ghost"
                  shape="square"
                  icon={IconX}
                  aria-label={`Remove condition ${index + 1}`}
                  onClick={() =>
                    setDraft((current) => current.filter((_, position) => position !== index))
                  }
                />
              </div>
            );
          })}
          {draft.length === 0 ? (
            <Text size="xs" tone="subtle">
              No conditions. Add one, or apply to clear.
            </Text>
          ) : null}
          <div className="flex items-center justify-between gap-2 pt-1">
            <Button
              size="sm"
              variant="ghost"
              icon={IconPlus}
              onClick={() => setDraft((current) => [...current, blank(fields)])}
            >
              Add condition
            </Button>
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  onChange([]);
                  setOpen(false);
                }}
              >
                Clear
              </Button>
              <Button
                size="sm"
                variant="primary"
                onClick={() => {
                  onChange(draft.filter((condition) => condition.field && condition.op));
                  setOpen(false);
                }}
              >
                Apply
              </Button>
            </div>
          </div>
        </div>
      </Popover.Content>
    </Popover>
  );
}

function blank(fields: PanelField[]): Condition {
  const first = fields[0];
  return {
    field: first?.name ?? "",
    op: first ? (opsFor(first)[0]?.value ?? "eq") : "like",
    value: null,
  };
}

/** The control for a condition's value, by the field's type. */
function ValueInput({
  field,
  value,
  onChange,
  label,
}: {
  field: PanelField;
  value: unknown;
  onChange: (value: unknown) => void;
  label: string;
}) {
  if (field.type === "boolean") {
    const items = [
      { value: "true", label: "yes" },
      { value: "false", label: "no" },
    ];
    return (
      <Select
        value={value === false ? "false" : "true"}
        items={items}
        onValueChange={(next) => onChange(next === "true")}
      >
        <Select.Trigger size="sm" className="w-28" aria-label={label} />
        <Select.Content items={items} />
      </Select>
    );
  }
  if (field.type === "user") {
    return <MemberValue value={value} onChange={onChange} label={label} />;
  }
  if (field.type === "select" || field.type === "multiselect") {
    const items = choices(field);
    return (
      <Select
        value={typeof value === "string" ? value : ""}
        items={items}
        onValueChange={(next) => onChange(String(next))}
      >
        <Select.Trigger size="sm" className="w-40" aria-label={label} placeholder="Choose…" />
        <Select.Content items={items} />
      </Select>
    );
  }
  const type =
    field.type === "number"
      ? "number"
      : field.type === "date"
        ? "date"
        : field.type === "datetime"
          ? "datetime-local"
          : "text";
  return (
    <Input
      size="sm"
      type={type}
      className="w-44"
      aria-label={label}
      value={value === null || value === undefined ? "" : String(value)}
      onChange={(event) => {
        const raw = event.target.value;
        onChange(raw === "" ? null : type === "number" ? Number(raw) : raw);
      }}
    />
  );
}

/** A team member to compare with: somebody active, by name. */
function MemberValue({
  value,
  onChange,
  label,
}: {
  value: unknown;
  onChange: (value: unknown) => void;
  label: string;
}) {
  const members = useMembers();
  const items = members.map((member) => ({ value: member.id, label: member.name ?? member.email }));
  return (
    <Select
      value={typeof value === "string" ? value : ""}
      items={items}
      onValueChange={(next) => onChange(String(next))}
    >
      <Select.Trigger size="sm" className="w-44" aria-label={label} placeholder="Choose…" />
      <Select.Content items={items} />
    </Select>
  );
}
