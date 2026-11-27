import type { ModelDefinition } from "@heyo-sh/heyo-crm/types";
import { Input, Popover, Select, cn } from "@heyo-sh/heyo-ui";
import { IconPencil } from "@tabler/icons-react";
import { useState } from "react";

import { formatRelative } from "../../lib/format";
import { iconFor } from "../../lib/icons";
import { ErrorNote } from "../../components/chrome";
import { IconPicker } from "../../components/icon-picker";
import { type Draft, type SettingsDraft, titleTypes } from "./draft";
import { SectionTitle } from "./fields";

// ---------------------------------------------------------------------------
// The model: its icon and its names
// ---------------------------------------------------------------------------

/**
 * The model as a heading: its icon in a tile, its name, one line of facts.
 *
 * The tile is the icon picker — click it, choose, and it closes — the way
 * a logo is changed by clicking the logo. The name follows the Plural field
 * below as it is typed.
 */
export function ModelHeader({
  model,
  settings,
  count,
  disabled,
  onIcon,
}: {
  model: ModelDefinition;
  settings: SettingsDraft;
  count: number;
  disabled: boolean;
  onIcon: (icon: string) => void;
}) {
  const [picking, setPicking] = useState(false);
  const Icon = iconFor(settings.icon);
  const facts = [
    `${count} field${count === 1 ? "" : "s"}`,
    model.system ? "built in" : `/m/${settings.slug.trim() || model.slug}`,
    `changed ${formatRelative(model.updatedAt)}`,
  ];

  return (
    <header className="flex items-center gap-4">
      <Popover open={picking} onOpenChange={setPicking}>
        <Popover.Trigger
          disabled={disabled}
          render={
            <button
              type="button"
              aria-label={`Icon of ${settings.plural.trim() || model.plural}: change it`}
              className={cn(
                "group relative flex size-14 shrink-0 items-center justify-center rounded-xl bg-heyo-base text-heyo-strong shadow-xs ring-1 ring-heyo-line heyo-focus",
                "transition-colors duration-100 ease-heyo",
                disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer hover:bg-heyo-tint",
              )}
            />
          }
        >
          <Icon className="size-6" />
          {disabled ? null : (
            <span
              aria-hidden
              className="absolute -right-1.5 -bottom-1.5 flex size-5 items-center justify-center rounded-full bg-heyo-base text-heyo-subtle shadow-xs ring-1 ring-heyo-line transition-colors group-hover:text-heyo-strong"
            >
              <IconPencil className="size-3" />
            </span>
          )}
        </Popover.Trigger>
        <Popover.Content
          align="start"
          className="w-[19rem]"
          title="Icon"
          description="Beside the name in the sidebar, the trail and ⌘K."
        >
          <IconPicker
            bare
            value={settings.icon}
            onChange={(icon) => {
              onIcon(icon);
              setPicking(false);
            }}
          />
        </Popover.Content>
      </Popover>

      <div className="min-w-0 flex-1 space-y-1">
        <h1 className="m-0 truncate text-xl font-semibold tracking-tight text-heyo-strong">
          {settings.plural.trim() || model.plural}
        </h1>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-heyo-subtle">
          {facts.map((fact, index) => (
            <span key={fact} className="flex items-center gap-2">
              {index > 0 ? <span aria-hidden>·</span> : null}
              <span>{fact}</span>
            </span>
          ))}
        </div>
      </div>
    </header>
  );
}

/**
 * What they are called: the plural and the singular side by side, then the
 * field a record is called by and — for a model of your own — where it
 * lives. Labelled fields with a line under each saying where the words
 * appear, so nobody has to guess which name is which.
 */
export function NameSection({
  model,
  draft,
  error,
  disabled,
  onChange,
}: {
  model: ModelDefinition;
  draft: Draft;
  error: unknown;
  disabled: boolean;
  onChange: (patch: Partial<SettingsDraft>) => void;
}) {
  const settings = draft.settings;
  const one = (settings.singular.trim() || model.singular).toLowerCase();
  // Saved fields only: a new field has no name to point at until it exists.
  const saved = draft.fields.filter((field) => field.name !== null);
  // `items` on the root as well as on the content: Base UI shows the raw
  // value until the list has been opened once unless the root knows the labels.
  const titleItems = [
    { value: "", label: "Nothing — the record's id" },
    ...saved
      .filter((field) => titleTypes.has(field.type))
      .map((field) => ({
        value: field.name as string,
        label: field.label.trim() || (field.name as string),
      })),
  ];

  return (
    <section aria-label="Model" className="space-y-4">
      <SectionTitle
        title="Name"
        description="What the sidebar, the tables and the trail call them, and which field names one of them."
      />
      <ErrorNote error={error} />
      <div className="grid gap-4 sm:grid-cols-2">
        <Input
          label="Plural"
          value={settings.plural}
          disabled={disabled}
          placeholder={model.plural}
          description="The sidebar, the table and its trail."
          onChange={(event) => onChange({ plural: event.target.value })}
        />
        <Input
          label="Singular"
          value={settings.singular}
          disabled={disabled}
          placeholder={model.singular}
          description={`“New ${one}”, “1 ${one}”.`}
          onChange={(event) => onChange({ singular: event.target.value })}
        />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Select
          label="Called by"
          description="Names a record in tables, relations, search and on its card."
          value={settings.titleField}
          items={titleItems}
          disabled={disabled}
          onValueChange={(next) => onChange({ titleField: String(next ?? "") })}
        >
          <Select.Trigger aria-label="Title field" className="w-full" />
          <Select.Content items={titleItems} />
        </Select>
        {model.system ? (
          <Input
            label="Address"
            value="/clients"
            disabled
            className="font-mono text-xs"
            description="Built in: Clients lives at /clients, in the panel and the API."
          />
        ) : (
          <Input
            label="Address"
            value={settings.slug}
            disabled={disabled}
            prefix="/m/"
            className="font-mono text-xs"
            description={`In the API: /records/${settings.slug.trim() || "…"}.`}
            onChange={(event) => onChange({ slug: event.target.value })}
          />
        )}
      </div>
    </section>
  );
}
