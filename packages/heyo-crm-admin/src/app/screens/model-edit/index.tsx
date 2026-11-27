import type { FieldDefinition, ModelDefinition, PanelFieldType } from "@heyo-sh/heyo-crm/types";
import { Badge, Button, Dropdown, Kbd, Text, Tooltip, cn } from "@heyo-sh/heyo-ui";
import {
  IconArchive,
  IconArrowBackUp,
  IconDeviceFloppy,
  IconDots,
  IconLock,
  IconPlus,
  IconRotateClockwise,
  IconTrash,
} from "@tabler/icons-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { api } from "../../lib/api";
import { formatRelative } from "../../lib/format";
import { useAsync, useHotkey, useUnsavedWarning } from "../../lib/hooks";
import { iconFor } from "../../lib/icons";
import { usePanel } from "../../lib/panel";
import { Link, useNavigationBlock, useRouter } from "../../lib/router";
import { toast } from "../../lib/toast";
import { sameValue } from "../../lib/value";
import { ErrorNote } from "../../components/chrome";
import { useConfirm } from "../../components/confirm";
import { Page, PageBar, PageBody, PageLoader } from "../../components/page";
import {
  type Draft,
  type FieldDraft,
  type SettingsDraft,
  activeFields,
  alt,
  blankField,
  bodyOf,
  describeChanges,
  draftOf,
  draftOfModel,
  fieldPatch,
  rebase,
  settingsKey,
  settingsOf,
  settingsPatch,
  typeLabel,
  validate,
} from "./draft";
import { ModelHeader, NameSection } from "./header";
import { FieldItem, QuickAdd, SectionTitle, SimpleRow } from "./fields";

/**
 * One model, as the schema editor.
 *
 * One column, read top to bottom: the thing being edited is a heading with
 * its icon, then what it is called, then its fields — and
 * nothing beside it to look across to.
 *
 * - **The model.** The icon is the tile next to the name: click it to pick
 *   another. Under it, the plural and the singular, the field a record is
 *   called by and, for a model of your own, its address. The columns a
 *   table shows are not here: they are chosen on the table, where they are
 *   seen (`records-list.tsx`).
 * - **The fields** are a list. A row says what a person reads it for — the
 *   label, the type, the rules in words — and clicking it opens the field
 *   in place: its label, its type (a new field picks one from tiles; a saved
 *   one may become what its type converts to), the description, the type's
 *   own settings and the rules, each with what it means or why it cannot
 *   apply. One field is open at a time. Under the list, "Add field" and a
 *   tile per type for adding one of that kind in one click.
 * - **Keys.** Enter in a label is done with the field (on to the next one),
 *   Esc closes it, Backspace in the empty label of a new field drops it,
 *   ⌥↑ / ⌥↓ — or the grip — move a field, ⌘S saves.
 * - **What the CRM sets** (Clients' lifecycle and external id) and the
 *   **archived fields** follow, as lists of the same kind.
 *
 * And, as on a record, **no autosave**. Every edit is a draft, the bar says
 * it is unsaved, ⌘S writes it, and leaving with unsaved work asks first. A
 * save is a short series of the engine's own requests — each changed
 * field, each new field, the order, the model — sent one after the other,
 * because each one is checked against the stored records on its own. The
 * first refusal stops the series: what went through stays saved, the
 * sentence is shown on the field it is about (opened), and the rest of the
 * draft stays exactly as it was.
 *
 * A field is called by its label. The name every record keys it by is the
 * engine's to make from the label, so it is neither asked for nor
 * editable; and there is no default value to set. Archiving a field and
 * restoring one are immediate: they are not edits to a draft but things
 * done to the model, and each asks first.
 */
export function ModelEdit({ id }: { id: string }) {
  const loaded = useAsync<{ model: ModelDefinition }>(
    (signal) => api.get(`/models/${id}`, { signal }),
    [id],
  );
  const model = loaded.data?.model;

  if (loaded.loading && !loaded.data) {
    return (
      <Page>
        <PageBar crumbs={[...trail, { label: "…" }]} />
        <PageLoader />
      </Page>
    );
  }

  if (!model) {
    return (
      <Page>
        <PageBar crumbs={trail} />
        <PageBody width="column">
          <ErrorNote error={loaded.error ?? "No such model."} />
          <Button variant="outline" nativeButton={false} render={<Link to="/settings/models" />}>
            Back to the models
          </Button>
        </PageBody>
      </Page>
    );
  }

  return <ModelEditor key={model.id} initial={model} />;
}

const trail = [
  { label: "Settings", to: "/settings/team" },
  { label: "Models", to: "/settings/models" },
];

// ---------------------------------------------------------------------------
// The screen
// ---------------------------------------------------------------------------

/** Where focus goes next: a field's row or its label, or "Add field". */
type Focus = { key: string; target: "header" | "label" } | "add";

function ModelEditor({ initial }: { initial: ModelDefinition }) {
  const { config, reloadConfig } = usePanel();
  const { navigate } = useRouter();
  const confirm = useConfirm();
  const types = config.fieldTypes;
  const id = initial.id;
  const addId = useId();

  const [baseline, setBaseline] = useState(initial);
  const [draft, setDraft] = useState<Draft>(() => draftOfModel(initial));
  /** The one field whose settings are showing. */
  const [open, setOpen] = useState<string | null>(null);
  /** Row key (or `settings`, `order`) to the sentence that refused it. */
  const [errors, setErrors] = useState<Record<string, unknown>>({});
  const [saving, setSaving] = useState(false);
  const [focus, setFocus] = useState<Focus | null>(null);
  /** The row whose grip is held: only it may be dragged, so text in a row stays selectable. */
  const [armed, setArmed] = useState<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const elements = useRef(
    new Map<string, { header?: HTMLElement | null; label?: HTMLElement | null }>(),
  );
  const counter = useRef(0);
  // Read after an `await`, where the render's `baseline` may be stale.
  const current = useRef(baseline);
  current.current = baseline;

  const archived = baseline.archivedAt !== null;
  const disabled = archived || saving;
  const { changes, dirty } = useMemo(
    () => describeChanges(baseline, draft, types),
    [baseline, draft, types],
  );
  const unsaved = changes.length > 0;
  const savable = unsaved && !saving && !archived;

  useUnsavedWarning(unsaved);
  useNavigationBlock(unsaved, () =>
    confirm({
      title: "Leave without saving?",
      description: `Unsaved: ${changes.join(", ")}.`,
      confirmLabel: "Discard changes",
      cancelLabel: "Keep editing",
      destructive: true,
    }),
  );

  // Focus follows the keyboard: the next row after Enter, the label of a
  // field just added, "Add field" after the last one.
  useEffect(() => {
    if (!focus) return;
    const target =
      focus === "add"
        ? document.getElementById(addId)
        : elements.current.get(focus.key)?.[focus.target];
    if (!target) return;
    target.focus();
    if (target instanceof HTMLInputElement) target.select();
    setFocus(null);
  }, [focus, draft, open, addId]);

  const register = (key: string, target: "header" | "label") => (element: HTMLElement | null) => {
    const entry = elements.current.get(key) ?? {};
    entry[target] = element;
    elements.current.set(key, entry);
  };

  /** The model changed on the server: show it, keeping what is still a draft. */
  const settle = (next: ModelDefinition) => {
    const before = current.current;
    current.current = next;
    setBaseline(next);
    setDraft((draft) => rebase(draft, before, next));
  };

  /** Something done to the model at once — archive, restore, remove. */
  const run = async (action: () => Promise<{ model: ModelDefinition }>, message: string) => {
    try {
      const { model: next } = await action();
      settle(next);
      toast.success(message);
      await reloadConfig();
    } catch (error) {
      toast.error(error);
    }
  };

  const clearError = (key: string) =>
    setErrors((errors) => {
      if (!(key in errors)) return errors;
      const next = { ...errors };
      delete next[key];
      return next;
    });

  const changeField = (key: string, patch: Partial<FieldDraft>) => {
    clearError(key);
    setDraft((draft) => ({
      ...draft,
      fields: draft.fields.map((field) => (field.key === key ? { ...field, ...patch } : field)),
    }));
  };

  const changeSettings = (patch: Partial<SettingsDraft>) => {
    clearError(settingsKey);
    setDraft((draft) => ({ ...draft, settings: { ...draft.settings, ...patch } }));
  };

  const nextKey = () => {
    counter.current += 1;
    return `new-${counter.current}`;
  };

  /** A new field, opened with its label to type. After `after`, or last. */
  const addField = (type: PanelFieldType = "text", after?: string, from?: FieldDraft) => {
    if (disabled) return;
    const key = nextKey();
    const target = config.models.find((entry) => entry.system)?.id ?? config.models[0]?.id ?? "";
    const fresh: FieldDraft = from
      ? {
          ...from,
          key,
          id: null,
          name: null,
          locked: false,
          owner: false,
          label: `${from.label} (copy)`,
          unique: false,
        }
      : blankField(key, target, type);
    setDraft((draft) => {
      const index = after
        ? draft.fields.findIndex((field) => field.key === after) + 1
        : draft.fields.length;
      return {
        ...draft,
        fields: [...draft.fields.slice(0, index), fresh, ...draft.fields.slice(index)],
      };
    });
    setOpen(key);
    setFocus({ key, target: "label" });
  };

  const moveTo = (key: string, target: number) =>
    setDraft((draft) => {
      const from = draft.fields.findIndex((field) => field.key === key);
      if (from < 0 || target < 0 || target >= draft.fields.length || from === target) return draft;
      const fields = [...draft.fields];
      const [moved] = fields.splice(from, 1);
      fields.splice(target, 0, moved as FieldDraft);
      return { ...draft, fields };
    });

  const discardField = (key: string) => {
    clearError(key);
    const index = draft.fields.findIndex((field) => field.key === key);
    const neighbour = draft.fields.filter((field) => field.key !== key)[Math.max(0, index - 1)];
    setDraft((draft) => ({ ...draft, fields: draft.fields.filter((field) => field.key !== key) }));
    if (open === key) setOpen(null);
    setFocus(neighbour ? { key: neighbour.key, target: "header" } : "add");
  };

  /** Done with a field: close it and go on to the next one, or to "Add field". */
  const finish = (key: string) => {
    const index = draft.fields.findIndex((field) => field.key === key);
    const next = draft.fields[index + 1];
    setOpen(null);
    setFocus(next ? { key: next.key, target: "header" } : "add");
  };

  const discardAll = () => {
    setDraft(draftOfModel(baseline));
    setErrors({});
    setOpen(null);
  };

  /**
   * Writes the draft: changed fields, new fields, the order, the model —
   * in that order, because the model's title may name a field this same
   * save renames or retypes. Stops at the first refusal.
   */
  const save = async (): Promise<boolean> => {
    if (!savable) return false;
    const problems = validate(draft, types);
    if (Object.keys(problems).length > 0) {
      setErrors(problems);
      const first = draft.fields.find((field) => field.key in problems);
      if (first) setOpen(first.key);
      toast.error(new Error(Object.values(problems)[0]));
      return false;
    }

    setSaving(true);
    setErrors({});
    const start = current.current;
    let model = start;
    let fields = draft.fields;
    let settings = draft.settings;
    let wrote = false;
    const outcome: { failed: { key: string; error: unknown } | null } = { failed: null };

    const step = async (
      key: string,
      request: () => Promise<{ model: ModelDefinition }>,
    ): Promise<boolean> => {
      try {
        model = (await request()).model;
        wrote = true;
        return true;
      } catch (error) {
        outcome.failed = { key, error };
        return false;
      }
    };
    const replace = (key: string, stored: FieldDefinition | undefined) => {
      if (stored)
        fields = fields.map((field) => (field.key === key ? draftOf(stored, key) : field));
    };

    const write = async () => {
      for (const field of fields) {
        if (field.id === null) continue;
        const stored = model.fields.find((entry) => entry.id === field.id);
        const patch = stored ? fieldPatch(stored, field, types) : null;
        if (!patch) continue;
        if (
          !(await step(field.key, () =>
            api.patch(`/models/${id}/fields/${field.id}`, { body: patch }),
          ))
        )
          return;
        replace(
          field.key,
          model.fields.find((entry) => entry.id === field.id),
        );
      }
      for (const field of fields) {
        if (field.id !== null) continue;
        const known = new Set(model.fields.map((entry) => entry.id));
        if (
          !(await step(field.key, () =>
            api.post(`/models/${id}/fields`, { body: bodyOf(field, types) }),
          ))
        )
          return;
        replace(
          field.key,
          model.fields.find((entry) => !known.has(entry.id)),
        );
      }
      const wanted = fields.map((field) => field.id as string);
      if (
        !sameValue(
          wanted,
          activeFields(model).map((field) => field.id),
        )
      ) {
        if (
          !(await step("order", () =>
            api.post(`/models/${id}/fields/reorder`, { body: { order: wanted } }),
          ))
        )
          return;
      }
      const patch = settingsPatch(model, settings);
      if (patch) {
        if (!(await step(settingsKey, () => api.patch(`/models/${id}`, { body: patch })))) return;
        settings = settingsOf(model);
      }
    };

    await write();

    // What went through is the new baseline; the rest stays a draft.
    current.current = model;
    setBaseline(model);
    setDraft(rebase({ settings, fields }, start, model));
    setSaving(false);
    const failed = outcome.failed;
    if (failed) {
      setErrors({ [failed.key]: failed.error });
      if (fields.some((field) => field.key === failed.key)) setOpen(failed.key);
      toast.error(failed.error);
    } else {
      // Saved, the list goes back to one line a field: what was opened to
      // be filled in has been.
      setOpen(null);
      toast.success("Saved.");
    }
    if (wrote) await reloadConfig();
    return failed === null;
  };

  useHotkey("s", () => void save(), { meta: true, enabled: savable });

  const archiveModel = () =>
    confirm({
      title: `Archive ${baseline.plural}?`,
      description:
        "The model leaves the sidebar and refuses new records. Every record it holds stays exactly as it is, and the model can be restored.",
      confirmLabel: "Archive",
      destructive: true,
      run: () => run(() => api.post(`/models/${id}/archive`), "Archived."),
    });

  const removeModel = () =>
    confirm({
      title: `Remove ${baseline.plural} for good?`,
      description:
        "Only an archived model with no records and no relation pointing at it can be removed. The engine refuses otherwise.",
      confirmLabel: "Remove",
      destructive: true,
      run: async () => {
        await api.delete(`/models/${id}`);
        toast.success("Removed.");
        await reloadConfig();
        navigate("/settings/models", { force: true });
      },
    });

  const archiveField = (field: FieldDraft) =>
    void confirm({
      title: `Archive the field "${field.label}"?`,
      description:
        "It leaves the form and the table. Every record keeps its value, and the field can be restored.",
      confirmLabel: "Archive",
      destructive: true,
      run: () => run(() => api.post(`/models/${id}/fields/${field.id}/archive`), "Field archived."),
    });

  const removeField = (field: FieldDefinition) =>
    void confirm({
      title: `Remove the field "${field.label}" for good?`,
      description: "Its value is deleted from every record. This cannot be undone.",
      consequences: [`${field.label} (${typeLabel(types, field.type)})`],
      confirmLabel: "Remove",
      destructive: true,
      run: () => run(() => api.delete(`/models/${id}/fields/${field.id}`), "Field removed."),
    });

  const retired = baseline.fields.filter((field) => field.archivedAt !== null);
  const system = baseline.system
    ? (config.models.find((entry) => entry.id === id)?.fields.filter((field) => field.system) ?? [])
    : [];
  const SavedIcon = iconFor(baseline.icon);
  const count = draft.fields.length;
  /** Every field of the model that is its owner, archived ones too, against the one being edited. */
  const ownerTaken = (field: FieldDraft) =>
    baseline.fields.some(
      (entry) => entry.type === "user" && entry.options.owner === true && entry.id !== field.id,
    ) ||
    draft.fields.some((entry) => entry.key !== field.key && entry.type === "user" && entry.owner);

  const crumbs = [
    ...trail,
    {
      label: (
        <span className="flex min-w-0 items-center gap-2.5">
          <span className="flex min-w-0 items-center gap-2">
            <SavedIcon className="size-4 shrink-0 text-heyo-subtle" />
            <span className="truncate">{baseline.plural}</span>
          </span>
          {unsaved ? (
            <Tooltip content={`Unsaved: ${changes.join(", ")}`}>
              <Badge variant="warning" size="sm" dot>
                unsaved
              </Badge>
            </Tooltip>
          ) : null}
        </span>
      ),
    },
  ];

  const actions = (
    <>
      {unsaved || !baseline.system ? (
        <Dropdown>
          <Dropdown.Trigger
            render={
              <Button
                size="sm"
                variant="ghost"
                shape="square"
                icon={IconDots}
                aria-label="Model actions"
              />
            }
          />
          <Dropdown.Content align="end" className="w-56">
            {unsaved ? (
              <Dropdown.Group>
                <Dropdown.Label>Changes</Dropdown.Label>
                <Dropdown.Item icon={IconArrowBackUp} onClick={discardAll}>
                  Discard changes
                </Dropdown.Item>
              </Dropdown.Group>
            ) : null}
            {!baseline.system ? (
              <Dropdown.Group>
                <Dropdown.Label>{baseline.plural}</Dropdown.Label>
                {archived ? (
                  <>
                    <Dropdown.Item
                      icon={IconRotateClockwise}
                      onClick={() => void run(() => api.post(`/models/${id}/restore`), "Restored.")}
                    >
                      Restore
                    </Dropdown.Item>
                    <Dropdown.Item destructive icon={IconTrash} onClick={() => void removeModel()}>
                      Remove for good…
                    </Dropdown.Item>
                  </>
                ) : (
                  <Dropdown.Item destructive icon={IconArchive} onClick={() => void archiveModel()}>
                    Archive…
                  </Dropdown.Item>
                )}
              </Dropdown.Group>
            ) : null}
          </Dropdown.Content>
        </Dropdown>
      ) : null}
      <Tooltip
        content={
          <Kbd.Group>
            <Kbd>⌘</Kbd>
            <Kbd>S</Kbd>
          </Kbd.Group>
        }
      >
        <Button
          variant="primary"
          size="sm"
          icon={IconDeviceFloppy}
          loading={saving}
          disabled={!savable}
          onClick={() => void save()}
        >
          Save
        </Button>
      </Tooltip>
    </>
  );

  return (
    <Page>
      <PageBar
        crumbs={crumbs}
        status={
          archived ? (
            <Badge size="sm" variant="neutral">
              archived
            </Badge>
          ) : null
        }
        actions={actions}
      />
      <PageBody width="column" className="space-y-9 pb-16">
        {archived ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-heyo-recessed px-3 py-2 ring-1 ring-heyo-line">
            <Text size="xs" tone="subtle">
              Archived. The model is out of the sidebar and refuses new records; restore it to
              change its fields.
            </Text>
            <Button
              size="xs"
              variant="outline"
              onClick={() => void run(() => api.post(`/models/${id}/restore`), "Restored.")}
            >
              Restore
            </Button>
          </div>
        ) : null}

        <ModelHeader
          model={baseline}
          settings={draft.settings}
          count={count}
          disabled={disabled}
          onIcon={(icon) => changeSettings({ icon })}
        />

        <NameSection
          model={baseline}
          draft={draft}
          error={errors[settingsKey]}
          disabled={disabled}
          onChange={changeSettings}
        />

        <section aria-label="Fields" className="space-y-2.5">
          <SectionTitle
            title="Fields"
            count={count}
            description={`In the order the form shows them. Click a field to change it; drag it by its grip, or ${alt}↑ ${alt}↓, to move it.${baseline.system ? " The built-in ones can be relabelled, not removed." : ""}`}
          />
          {errors.order ? <ErrorNote error={errors.order} /> : null}

          <div className="rounded-lg bg-heyo-base ring-1 ring-heyo-line">
            {count > 0 ? (
              <div
                aria-hidden
                className="hidden items-center gap-1 border-b border-heyo-hairline py-2 pr-1.5 pl-1 text-xs text-heyo-subtle sm:flex"
              >
                <span className="size-5 shrink-0" />
                <span className="flex min-w-0 flex-1 items-center gap-3 pr-1">
                  <span className="w-8 shrink-0" />
                  <span className="min-w-0 flex-1">Field</span>
                  <span className="w-28 shrink-0">Type</span>
                  <span className="size-4 shrink-0" />
                </span>
                <span className="size-7 shrink-0" />
              </div>
            ) : null}

            <ul
              className="m-0 list-none p-0"
              onDragOver={(event) => dragging && event.preventDefault()}
            >
              {count === 0 ? (
                <li className="px-4 pt-6 pb-4 text-center">
                  <Text size="sm" weight="medium" tone="strong">
                    No fields yet
                  </Text>
                  <Text size="xs" tone="subtle" className="mx-auto max-w-sm">
                    A model with no fields is a name. Add the first one — the form and the table
                    appear with it.
                  </Text>
                </li>
              ) : null}
              {draft.fields.map((field, index) => (
                <FieldItem
                  key={field.key}
                  field={field}
                  stored={
                    field.id === null
                      ? undefined
                      : baseline.fields.find((entry) => entry.id === field.id)
                  }
                  index={index}
                  count={count}
                  open={open === field.key}
                  dirty={dirty.has(field.key)}
                  title={field.name !== null && field.name === draft.settings.titleField}
                  targets={config.models}
                  error={errors[field.key]}
                  disabled={disabled}
                  ownerTaken={ownerTaken(field)}
                  dragging={dragging === field.key}
                  draggable={armed === field.key && !disabled}
                  register={(target) => register(field.key, target)}
                  onToggle={() => setOpen((current) => (current === field.key ? null : field.key))}
                  onClose={() => {
                    setOpen(null);
                    setFocus({ key: field.key, target: "header" });
                  }}
                  onChange={(patch) => changeField(field.key, patch)}
                  onFinish={() => finish(field.key)}
                  onMove={(by) => moveTo(field.key, index + by)}
                  onTitle={() => field.name && changeSettings({ titleField: field.name })}
                  onDuplicate={() => addField(field.type, field.key, field)}
                  onArchive={() => archiveField(field)}
                  onDiscard={() => discardField(field.key)}
                  onArm={(armedNow) => setArmed(armedNow ? field.key : null)}
                  onDragStart={() => setDragging(field.key)}
                  onDragEnter={() => dragging && moveTo(dragging, index)}
                  onDragEnd={() => {
                    setDragging(null);
                    setArmed(null);
                  }}
                />
              ))}
              <li
                className={cn(
                  "flex items-center gap-1 py-1.5 pr-3 pl-1.5",
                  count > 0 && "border-t border-heyo-hairline",
                  count === 0 && "justify-center pb-5",
                )}
              >
                <Button
                  id={addId}
                  size="sm"
                  variant={count === 0 ? "primary" : "ghost"}
                  icon={IconPlus}
                  disabled={disabled}
                  onClick={() => addField()}
                >
                  Add field
                </Button>
              </li>
            </ul>
          </div>

          <QuickAdd types={types} disabled={disabled} onAdd={(type) => addField(type)} />
        </section>

        {system.length > 0 ? (
          <section aria-label="Set by the CRM" className="space-y-2.5">
            <SectionTitle
              title="Set by the CRM"
              description={`Every ${baseline.singular.toLowerCase()} also carries these. Your SaaS writes them through the API, or an import does; a form shows them and never changes them.`}
            />
            <ul className="m-0 list-none divide-y divide-heyo-hairline rounded-lg bg-heyo-base p-0 ring-1 ring-heyo-line">
              {system.map((field) => (
                <SimpleRow
                  key={field.id}
                  type={field.type}
                  label={field.label}
                  detail={`${typeLabel(types, field.type)} · ${field.description ?? "read-only"}`}
                  aside={
                    <Badge size="sm" variant="outline" icon={IconLock}>
                      read-only
                    </Badge>
                  }
                />
              ))}
            </ul>
          </section>
        ) : null}

        {retired.length > 0 ? (
          <section aria-label="Archived fields" className="space-y-2.5">
            <SectionTitle
              title="Archived fields"
              count={retired.length}
              description="Out of the form and the table. Every record kept its value: restore a field to bring it back, or remove it to delete the values for good."
            />
            <ul className="m-0 list-none divide-y divide-heyo-hairline rounded-lg bg-heyo-base p-0 ring-1 ring-heyo-line">
              {retired.map((field) => (
                <SimpleRow
                  key={field.id}
                  type={field.type}
                  label={field.label}
                  muted
                  detail={`${typeLabel(types, field.type)} · archived ${formatRelative(field.archivedAt)}`}
                  aside={
                    <>
                      <Button
                        size="sm"
                        variant="outline"
                        icon={IconRotateClockwise}
                        disabled={disabled}
                        onClick={() =>
                          void run(
                            () => api.post(`/models/${id}/fields/${field.id}/restore`),
                            "Field restored.",
                          )
                        }
                      >
                        Restore
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        shape="square"
                        icon={IconTrash}
                        aria-label={`Remove ${field.label}`}
                        disabled={disabled}
                        onClick={() => removeField(field)}
                      />
                    </>
                  }
                />
              ))}
            </ul>
          </section>
        ) : null}

        <Text size="xs" tone="subtle" className="flex flex-wrap gap-x-2">
          <span>
            ID <span className="font-mono">{baseline.id}</span>
          </span>
          <span aria-hidden>·</span>
          <span>created {formatRelative(baseline.createdAt)}</span>
          <span aria-hidden>·</span>
          <span>changed {formatRelative(baseline.updatedAt)}</span>
        </Text>
      </PageBody>
    </Page>
  );
}
