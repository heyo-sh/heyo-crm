import type {
  CrmUser,
  PanelField,
  PanelModel,
  RelatedRecord,
  TimelineEntry,
} from "@heyo-sh/heyo-crm/types";
import { Avatar, Badge, Button, Dropdown, Kbd, Text, Timeline, Tooltip } from "@heyo-sh/heyo-ui";
import {
  IconArchive,
  IconArrowRight,
  IconBolt,
  IconChevronDown,
  IconChevronUp,
  IconDeviceFloppy,
  IconDots,
  IconFileImport,
  IconPencil,
  IconPlus,
  IconRotateClockwise,
  IconUserCheck,
  IconUserMinus,
} from "@tabler/icons-react";
import { useEffect, useMemo, useState } from "react";

import { api, ApiError } from "../lib/api";
import { useBrowse, type Stepper } from "../lib/browse";
import { cellText, formatDateTime, formatRelative, recordTitle } from "../lib/format";
import { useAsync, useHotkey, useUnsavedWarning } from "../lib/hooks";
import { apiPath, panelPath } from "../lib/models";
import { choiceLabel, choiceTone } from "../lib/states";
import { usePanel } from "../lib/panel";
import { Link, useNavigationBlock, useRouter } from "../lib/router";
import { toast } from "../lib/toast";
import { sameValue } from "../lib/value";
import { ErrorNote } from "../components/chrome";
import { useConfirm } from "../components/confirm";
import { RecordForm } from "../components/record-form";
import { Page, PageBar, PageBody, PageLoader } from "../components/page";

type Rec = Record<string, unknown>;
type Loaded = Rec & { related?: Record<string, RelatedRecord> };

/**
 * One record: who it is, what happened, and the fields.
 *
 * Whose the record is is one of the fields: the model's owner field (a
 * team member field, `owner_id`), drawn in the details like everything
 * else and saved with them — the engine makes
 * the change the allocation of this one record, with its history line and
 * its webhook. A salesperson sees it read-only.
 *
 * Opened from a table, the card can step through that table's rows —
 * Previous and Next in the bar, `K` and `J` on the keyboard — in its order
 * and under its filters, and the trail leads back to it as it was
 * (`lib/browse.ts`).
 *
 * Laid out like the Heyo CMS document screen, which a CRM card maps onto almost
 * exactly. The CMS puts the writing in the wide column and every other field in
 * a pane on the right; the CRM's writing is the notes, and its story is the
 * timeline. So the wide column is the person — name, company, the two states,
 * the owner — then the notes, then everything that happened, newest first; the
 * pane on the right is the details, label beside value. A record that does not
 * exist yet is still that one column: there is nothing to tell about it.
 *
 * Save, archive, restore — and **no autosave**, which is a decision rather
 * than an omission. The form holds a draft in memory, the bar says it is
 * unsaved, ⌘S writes it, and leaving with unsaved work asks first. The
 * timeline — events from the SaaS, allocations, status changes, the import
 * that made the record — sits under the form, read from
 * `GET …/:id/timeline` after every save so the line for the save is there.
 *
 * Only changed fields are sent. A `PATCH` with the whole record would
 * overwrite a field a colleague edited while this tab was open, and it
 * would fight the read-only fields by sending values the form may not
 * write. The version the form was loaded from travels with the save, so a
 * save that would overwrite somebody else's work is refused instead.
 * Ported from the Heyo CMS document screen.
 */
export function RecordEdit({ model, id }: { model: PanelModel; id: string | null }) {
  const { navigate } = useRouter();
  const { can } = usePanel();
  const confirm = useConfirm();
  const base = panelPath(model);
  const resource = apiPath(model);

  const [draft, setDraft] = useState<Rec>({});
  const [dirty, setDirty] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);
  /** Set by a 409 `version_conflict`: somebody else wrote while this form was open. */
  const [conflict, setConflict] = useState(false);
  /** Set by a 409 `schema_conflict`: the model changed under this form. */
  const [stale, setStale] = useState(false);
  /** Field name → the server's sentence, from the last refused save. */
  const [errors, setErrors] = useState<Record<string, string>>({});
  /** The table this card was opened from, when it was. */
  const stepper = useBrowse(model, id);
  const list = stepper?.list ?? base;

  const loaded = useAsync<Loaded | null>(
    async (signal) => (id ? api.get<Loaded>(`${resource}/${id}`, { signal }) : null),
    [resource, id],
  );
  // Reloaded with the record: a save, an archive, a restore each add a line.
  const history = useAsync<{ entries: TimelineEntry[] }>(
    async (signal) =>
      id
        ? api.get(`${resource}/${id}/timeline`, { signal, query: { limit: 100 } })
        : { entries: [] },
    [resource, id, loaded.data],
  );
  // The team, for the allocation lines in the history: an administrator
  // may list it and reads "Allocated to Anna"; a salesperson may not, and
  // reads "to you" or "to a colleague" — the ids are in `data` either way.
  const team = useAsync<{ users: CrmUser[] }>(
    async (signal) =>
      id && can("users:read")
        ? api.get("/users", { signal, query: { limit: 200 } })
        : { users: [] },
    [id],
  );

  /**
   * What the form was given: the stored record, or the model's defaults
   * for one that does not exist yet.
   *
   * Every "has this changed?" question is asked against this and nothing
   * else, which is what keeps the unsaved badge honest.
   */
  const baseline = useMemo<Rec>(() => {
    if (!loaded.data) return defaults(model);
    // `related` is the server's lookup table, not a field of the record.
    const record: Loaded = { ...loaded.data };
    delete record.related;
    return record;
  }, [loaded.data, model]);
  const related = loaded.data?.related;

  useEffect(() => {
    setDraft(baseline);
    setDirty(new Set());
    setConflict(false);
    setErrors({});
  }, [baseline]);

  // The version this form was loaded from. Sent with every save, so a save
  // that would overwrite somebody else's work is refused instead.
  const baselineVersion = typeof loaded.data?.version === "number" ? loaded.data.version : null;

  useUnsavedWarning(dirty.size > 0);

  // The same question the browser asks on a close, in the panel's words and
  // with the option that actually helps: keep editing.
  useNavigationBlock(dirty.size > 0, async () => {
    return confirm({
      title: "Leave without saving?",
      description: `${dirty.size} field${dirty.size === 1 ? "" : "s"} changed since the last save.`,
      consequences: [`Unsaved: ${[...dirty].join(", ")}.`],
      confirmLabel: "Discard changes",
      cancelLabel: "Keep editing",
      destructive: true,
    });
  });

  const archived = typeof loaded.data?.archived_at === "string";

  /**
   * A control reported a value. Whether that is an edit is decided here,
   * by the only test that means anything: does it still equal what the
   * server gave us? The test runs in both directions, so typing a
   * character and deleting it again leaves the field clean rather than
   * permanently dirty.
   */
  const change = (name: string, value: unknown) => {
    setDraft((current) => ({ ...current, [name]: value }));
    // The sentence was about the value that was there; a new value gets a
    // clean slate until the server has read it.
    setErrors((current) => {
      if (!(name in current)) return current;
      const next = { ...current };
      delete next[name];
      return next;
    });
    setDirty((current) => {
      const edited = !sameValue(value, baseline[name]);
      if (edited === current.has(name)) return current;
      const next = new Set(current);
      if (edited) next.add(name);
      else next.delete(name);
      return next;
    });
  };

  const patch = useMemo(() => {
    const result: Rec = {};
    for (const name of dirty) result[name] = draft[name] ?? null;
    return result;
  }, [dirty, draft]);

  const canWrite = (id ? model.can.update : model.can.create) && !archived && !stale;
  const savable = canWrite && !saving && (id === null || dirty.size > 0);

  const save = async (): Promise<boolean> => {
    if (!savable) return false;
    setSaving(true);
    try {
      const record = id
        ? await api.patch<Rec>(`${resource}/${id}`, {
            // Two preconditions. The version: without it the last tab to
            // press Save wins, silently. The schema revision: without it a
            // form drawn from yesterday's fields would write by them.
            body: {
              data: patch,
              ...(baselineVersion === null ? {} : { version: baselineVersion }),
              schemaRevision: model.revision,
            },
          })
        : await api.post<Rec>(resource, {
            body: { data: strip(draft, model), schemaRevision: model.revision },
          });

      toast.success(id ? "Saved." : "Created.");
      setDirty(new Set());
      setErrors({});
      if (id) await loaded.reload();
      // `force`: the draft is in the database now, but `dirty` has not
      // re-rendered yet, so the unsaved-changes guard would ask whether to
      // discard work that was just saved.
      else navigate(`${base}/${String(record.id)}`, { force: true });
      return true;
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === "version_conflict") {
        // Not an error to retry blindly: somebody wrote while this form was
        // open, and the honest options are "look at theirs" or "keep mine".
        // By the code, not the 409: a unique email somebody else already
        // has is a 409 as well, and reloading would not fix that.
        setConflict(true);
      }
      if (cause instanceof ApiError && cause.code === "schema_conflict") {
        // The administrator changed the model while this form was open.
        // The fields on screen are no longer the model's; the only honest
        // move is a reload, and until then the form does not save.
        setStale(true);
      }
      if (cause instanceof ApiError) {
        // The server named the fields: the sentences go under the controls
        // they are about, and the toast carries the summary.
        setErrors(cause.fields);
      }
      // A refused save — a failed validation, a 403, a 409 — is a toast
      // and nothing else; the draft stays exactly as it was.
      toast.error(cause);
      return false;
    } finally {
      setSaving(false);
    }
  };

  /** Takes the server's copy, losing the local draft. The explicit way out. */
  const reloadFromServer = async () => {
    setDirty(new Set());
    setConflict(false);
    await loaded.reload();
    toast.info("Reloaded. Your unsaved changes were discarded.");
  };

  useHotkey("s", () => void save(), { meta: true, enabled: savable });

  const archive = async () => {
    await confirm({
      title: `Archive this ${model.singular.toLowerCase()}?`,
      description:
        "It leaves every list, the pool and event matching. An administrator can restore it, or delete it for good along with its personal data.",
      consequences: [recordTitle(model, draft)],
      confirmLabel: "Archive",
      destructive: true,
      run: async () => {
        await api.post(`${resource}/${id}/archive`);
        toast.success("Archived.");
        setDirty(new Set());
        // Nothing to save it to any more: the guard must not offer to keep
        // editing a record that is in the archive.
        navigate(list, { force: true });
      },
    });
  };

  const restore = async () => {
    try {
      await api.post(`${resource}/${id}/restore`);
      toast.success("Restored.");
      await loaded.reload();
    } catch (cause) {
      toast.error(cause);
    }
  };

  // The trail names the record the way every table and search names it —
  // by its title field, as saved — and only falls back to the id when the
  // record has no title. A CRM card is a person; "rec_0mw93…" is not.
  const saved = id ? recordTitle(model, baseline) : "New";
  const crumbs = [
    { label: model.plural, to: list },
    {
      label: (
        <span className="flex min-w-0 items-center gap-2.5">
          <span className="truncate">{saved}</span>
          {dirty.size > 0 ? (
            <Tooltip content={`Unsaved: ${[...dirty].join(", ")}`}>
              <Badge variant="warning" size="sm" dot>
                unsaved
              </Badge>
            </Tooltip>
          ) : null}
        </span>
      ),
    },
  ];

  if (loaded.loading && id) {
    return (
      <Page>
        <PageBar
          crumbs={[{ label: model.plural, to: list }, { label: "…" }]}
          actions={stepper ? <Steps stepper={stepper} /> : null}
        />
        <PageLoader />
      </Page>
    );
  }

  if (loaded.error) {
    const notFound = loaded.error instanceof ApiError && loaded.error.status === 404;
    return (
      <Page>
        {/* Stepping still works from a record that is gone: the next one
            in the list is what the person was on their way to anyway. */}
        <PageBar crumbs={crumbs} actions={stepper ? <Steps stepper={stepper} /> : null} />
        <PageBody width="column">
          <ErrorNote error={loaded.error} />
          {notFound ? (
            <Text size="xs" tone="subtle">
              A record your account may not see answers the same way as one that never existed —
              that is deliberate.
            </Text>
          ) : null}
          <Button variant="outline" nativeButton={false} render={<Link to={list} />}>
            Back to {model.plural}
          </Button>
        </PageBody>
      </Page>
    );
  }

  const status = (
    <>
      {conflict ? (
        <Tooltip content="Somebody else saved this record while you were editing it.">
          <Badge variant="warning" size="sm" dot>
            conflict
          </Badge>
        </Tooltip>
      ) : null}
      {stale ? (
        <Tooltip content="The model's fields changed while this form was open.">
          <Badge variant="warning" size="sm" dot>
            model changed
          </Badge>
        </Tooltip>
      ) : null}
      {archived ? (
        <Badge variant="neutral" size="sm">
          archived
        </Badge>
      ) : null}
    </>
  );

  const actions = (
    <>
      {stepper ? <Steps stepper={stepper} /> : null}
      {id && model.can.archive ? (
        <Dropdown>
          <Dropdown.Trigger
            render={
              <Button
                size="sm"
                variant="ghost"
                shape="square"
                icon={IconDots}
                aria-label="Record actions"
              />
            }
          />
          <Dropdown.Content align="end" className="w-56">
            <Dropdown.Group>
              <Dropdown.Label>{model.singular}</Dropdown.Label>
              {archived ? (
                <Dropdown.Item icon={IconRotateClockwise} onClick={() => void restore()}>
                  Restore
                </Dropdown.Item>
              ) : (
                <Dropdown.Item destructive icon={IconArchive} onClick={() => void archive()}>
                  Archive…
                </Dropdown.Item>
              )}
            </Dropdown.Group>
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

  const notices = (
    <>
      {conflict ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg bg-heyo-warning-tint p-2.5">
          <Text size="xs" className="flex-1">
            This record changed since you opened it. Saving now would overwrite that change.
          </Text>
          <Button size="xs" variant="outline" onClick={() => void reloadFromServer()}>
            Reload theirs
          </Button>
        </div>
      ) : null}

      {stale ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg bg-heyo-warning-tint p-2.5">
          <Text size="xs" className="flex-1">
            The {model.singular.toLowerCase()} model changed since this form was opened — a field
            was added, removed or retyped. Reload to get the current fields; your unsaved changes
            will be lost.
          </Text>
          <Button size="xs" variant="outline" onClick={() => window.location.reload()}>
            Reload
          </Button>
        </div>
      ) : null}

      {archived ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-heyo-recessed px-3 py-2 ring-1 ring-heyo-line">
          <Text size="xs" tone="subtle">
            Archived {formatDateTime(draft.archived_at as string)}. It is out of every list and the
            pool until it is restored.
          </Text>
          {model.can.archive ? (
            <Button size="xs" variant="outline" onClick={() => void restore()}>
              Restore
            </Button>
          ) : null}
        </div>
      ) : null}
    </>
  );

  // A record that does not exist yet: one column of fields, as before —
  // less an owner this account may not choose, which the engine decides
  // (a salesperson's new record is theirs) and a disabled control would
  // only misstate.
  if (!id) {
    return (
      <Page>
        <PageBar crumbs={crumbs} status={status} actions={actions} />
        <PageBody width="column">
          {notices}
          <RecordForm
            model={model}
            fields={model.fields.filter((field) => !(field.type === "user" && field.readOnly))}
            value={draft}
            onChange={change}
            errors={errors}
            disabled={!canWrite}
            {...(related ? { related } : {})}
          />
        </PageBody>
      </Page>
    );
  }

  // The writing goes to the wide column, as the CMS's rich text does; the
  // rest is the details pane. Read-only fields close the pane.
  const writing = model.fields.filter((field) => field.type === "textarea" && !field.readOnly);
  const details = [
    ...model.fields.filter((field) => !writing.includes(field) && !field.readOnly),
    ...model.fields.filter((field) => field.readOnly),
  ];
  return (
    <Page>
      <PageBar crumbs={crumbs} status={status} actions={actions} />
      <div className="grid min-h-0 flex-1 grid-cols-1 overflow-auto heyo-scrollbar lg:grid-cols-[minmax(0,1fr)_auto] lg:overflow-hidden">
        <main className="min-w-0 lg:min-h-0 lg:overflow-auto heyo-scrollbar lg:border-r lg:border-heyo-hairline">
          <div className="mx-auto w-full max-w-3xl space-y-6 p-4 md:p-6">
            {notices}

            <RecordHeader model={model} record={draft} />

            {writing.length > 0 ? (
              <RecordForm
                model={model}
                fields={writing}
                value={draft}
                onChange={change}
                errors={errors}
                disabled={!canWrite}
                {...(related ? { related } : {})}
              />
            ) : null}

            <section className="space-y-3">
              <Text size="sm" weight="medium" tone="strong" as="h2">
                History
              </Text>
              <History
                entries={history.data?.entries ?? []}
                model={model}
                team={team.data?.users ?? []}
              />
            </section>
          </div>
        </main>

        {/* A section, not an `aside`: the sidebar is the page's one
            complementary landmark, and two would make "the sidebar" ambiguous. */}
        <section
          aria-label="Details"
          className="flex w-full min-w-0 flex-col bg-heyo-base max-lg:border-t max-lg:border-heyo-hairline lg:min-h-0 lg:w-[22rem] xl:w-[26rem]"
        >
          {/* The pane's own strip, the height of the sidebar's search row,
              as in the CMS's fields pane. */}
          <div className="flex h-[3.125rem] w-full shrink-0 items-center border-b border-heyo-hairline px-4">
            <Text size="sm">Details</Text>
          </div>
          <div className="min-h-0 flex-1 space-y-5 px-4 pt-4 pb-6 lg:overflow-auto heyo-scrollbar">
            <RecordForm
              model={model}
              fields={details}
              value={draft}
              onChange={change}
              errors={errors}
              disabled={!canWrite}
              horizontal
              {...(related ? { related } : {})}
            />
            <div className="border-t border-heyo-hairline pt-4">
              <Meta draft={draft} id={id} />
            </div>
          </div>
        </section>
      </div>
    </Page>
  );
}

/**
 * Previous and next in the table this card was opened from, with where
 * the card sits in it. Up and down, because a table's rows are.
 */
function Steps({ stepper }: { stepper: Stepper }) {
  return (
    <div className="flex items-center gap-0.5">
      <Text
        size="xs"
        tone="subtle"
        as="span"
        className="mr-1 hidden whitespace-nowrap tabular-nums sm:inline"
      >
        {stepper.total === null ? stepper.position : `${stepper.position} of ${stepper.total}`}
      </Text>
      <Tooltip
        content={
          <span className="flex items-center gap-1.5">
            Previous <Kbd>K</Kbd>
          </span>
        }
      >
        <Button
          size="sm"
          variant="ghost"
          shape="square"
          icon={IconChevronUp}
          aria-label="Previous record"
          disabled={!stepper.hasPrevious || stepper.busy}
          onClick={stepper.previous}
        />
      </Tooltip>
      <Tooltip
        content={
          <span className="flex items-center gap-1.5">
            Next <Kbd>J</Kbd>
          </span>
        }
      >
        <Button
          size="sm"
          variant="ghost"
          shape="square"
          icon={IconChevronDown}
          aria-label="Next record"
          disabled={!stepper.hasNext || stepper.busy}
          onClick={stepper.next}
        />
      </Tooltip>
    </div>
  );
}

/**
 * The top of the card: who this is, in the words a salesperson uses.
 *
 * The title as saved-or-being-typed, the company and the ways to reach
 * them, then — for a client — the two states as badges, because those are
 * what a glance at a card is for. The owner is not here: it is a field,
 * and it is in the details with the others.
 */
function RecordHeader({ model, record }: { model: PanelModel; record: Rec }) {
  const title = recordTitle(model, record);
  const field = (name: string) => model.fields.find((entry) => entry.name === name);
  // A team member is who works the record, not a way to reach it, and its
  // value is an id: the details name them.
  const reachable = model.system
    ? ["company", "email", "phone"]
    : model.defaultColumns
        .filter((name) => name !== model.titleField && field(name)?.type !== "user")
        .slice(0, 3);
  const subtitle = reachable
    .map((name) => {
      const definition = field(name);
      const value = record[name];
      if (!definition || value === null || value === undefined || value === "") return null;
      return definition.type === "select"
        ? choiceLabel(definition, value)
        : cellText(definition, value);
    })
    .filter((part): part is string => part !== null);
  const states = model.system
    ? (["status", "lifecycle"].map((name) => field(name)).filter(Boolean) as PanelField[])
    : [];

  return (
    <header className="flex min-w-0 items-start gap-4">
      <Avatar name={title} size="lg" className="shrink-0" />
      <div className="min-w-0 flex-1 space-y-2">
        <div className="min-w-0">
          <h1 className="m-0 truncate text-2xl font-normal tracking-tight text-heyo-strong">
            {title}
          </h1>
          {subtitle.length > 0 ? (
            <Text size="sm" tone="subtle" truncate>
              {subtitle.join(" · ")}
            </Text>
          ) : null}
        </div>
        {states.some((definition) => record[definition.name]) ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {states.map((definition) =>
              record[definition.name] ? (
                <Tooltip key={definition.name} content={definition.label}>
                  <Badge size="sm" variant={choiceTone(definition, record[definition.name])} dot>
                    {choiceLabel(definition, record[definition.name])}
                  </Badge>
                </Tooltip>
              ) : null,
            )}
          </div>
        ) : null}
      </div>
    </header>
  );
}

/**
 * The timeline, compact: one line per thing that happened, newest first.
 *
 * The sentences are made here from the structural `data` the engine
 * stores — "status: new → in-contact", "imported", "archived" — so the
 * server never has to phrase anything and the panel never has to parse
 * it. A field is called by its label where the model still has it.
 */
function History({
  entries,
  model,
  team,
}: {
  entries: TimelineEntry[];
  model: PanelModel;
  team: CrmUser[];
}) {
  const { session } = usePanel();
  if (entries.length === 0) {
    return (
      <Text size="sm" tone="subtle">
        Nothing yet.
      </Text>
    );
  }
  const label = (name: string) => model.fields.find((field) => field.name === name)?.label ?? name;
  // A user id as a name: the team when it may be listed, "you" for the
  // caller, and "a colleague" otherwise — never the id itself on screen.
  const person = (userId: unknown): string => {
    if (typeof userId !== "string") return "the pool";
    if (userId === session.user?.id) return "you";
    const user = team.find((entry) => entry.id === userId);
    return user?.name ?? user?.email ?? "a colleague";
  };
  return (
    <Timeline density="compact">
      {entries.map((entry) => {
        const who = entry.actor?.name ?? (entry.actor?.source === "api-key" ? "the SaaS" : null);
        const { title, icon, tone, lines } = describe(entry, label, person);
        return (
          <Timeline.Item
            key={entry.id}
            density="compact"
            title={title}
            icon={icon}
            tone={tone}
            time={
              <Tooltip content={formatDateTime(entry.createdAt)}>
                <span>
                  {who ? `${who} · ` : ""}
                  {formatRelative(entry.createdAt)}
                </span>
              </Tooltip>
            }
          >
            {lines.length > 0 ? (
              <div className="flex flex-wrap gap-x-3 gap-y-1">
                {lines.map((line) => (
                  <Text key={line} size="xs" tone="subtle" as="span">
                    {line}
                  </Text>
                ))}
              </div>
            ) : null}
          </Timeline.Item>
        );
      })}
    </Timeline>
  );
}

function describe(
  entry: TimelineEntry,
  label: (name: string) => string,
  person: (userId: unknown) => string,
): {
  title: string;
  icon: typeof IconPlus;
  tone: "neutral" | "brand" | "info" | "success" | "warning" | "danger";
  lines: string[];
} {
  const data = entry.data;
  switch (entry.type) {
    case "created":
      return { title: "Created", icon: IconPlus, tone: "brand", lines: [] };
    case "imported":
      return { title: "Imported", icon: IconFileImport, tone: "brand", lines: [] };
    case "updated": {
      const changed = Array.isArray(data.changed) ? data.changed.map(String) : [];
      const changes = (
        typeof data.changes === "object" && data.changes !== null ? data.changes : {}
      ) as Record<string, { from?: unknown; to?: unknown }>;
      const lines = changed.map((name) => {
        const change = changes[name];
        if (!change) return label(name);
        return `${label(name)}: ${show(change.from)} → ${show(change.to)}`;
      });
      return {
        title: typeof data.import_id === "string" ? "Updated by an import" : "Updated",
        icon: IconPencil,
        tone: "neutral",
        lines,
      };
    }
    case "archived":
      return { title: "Archived", icon: IconArchive, tone: "warning", lines: [] };
    case "restored":
      return { title: "Restored", icon: IconRotateClockwise, tone: "success", lines: [] };
    case "assigned":
      return {
        title: `Allocated to ${person(data.owner_id)}`,
        icon: IconUserCheck,
        tone: "info",
        lines: [],
      };
    case "reassigned":
      return {
        title: `Reassigned to ${person(data.owner_id)}`,
        icon: IconUserCheck,
        tone: "info",
        lines: [`from ${person(data.previous_owner_id)}`],
      };
    case "unassigned":
      return {
        title: "Released to the pool",
        icon: IconUserMinus,
        tone: "warning",
        lines: [`from ${person(data.previous_owner_id)}`],
      };
    case "event":
      return {
        title: `Event from the SaaS: ${String(data.type ?? "")}`,
        icon: IconBolt,
        tone: "info",
        lines: [],
      };
    default:
      return { title: entry.type, icon: IconArrowRight, tone: "neutral", lines: [] };
  }
}

function show(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "boolean") return value ? "yes" : "no";
  return String(value);
}

/** Identity and timestamps: the facts the form cannot show. */
function Meta({ draft, id }: { draft: Rec; id: string }) {
  return (
    <div className="space-y-1">
      <Row label="Updated" value={formatRelative(draft.updated_at as string)} />
      <Row label="Created" value={formatRelative(draft.created_at as string)} />
      <Row label="ID" value={String(draft.id ?? id)} mono />
    </div>
  );
}

function Row({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <Text size="xs" tone="subtle" as="span">
        {label}
      </Text>
      <Text size="xs" as="span" mono={mono} truncate>
        {value}
      </Text>
    </div>
  );
}

/** A new record starts at the model's defaults, not at empty. */
function defaults(model: PanelModel): Rec {
  const record: Rec = {};
  for (const field of model.fields) {
    if (field.defaultValue !== undefined) {
      record[field.name] = field.defaultValue;
    }
  }
  return record;
}

/**
 * System columns and read-only fields are the engine's; sending them back
 * would be refused. The owner field goes like any other when this account
 * may set it — an administrator creating a client for somebody — and is
 * read-only, and so left out, for everybody else.
 */
function strip(record: Rec, model: PanelModel): Rec {
  const readOnly = new Set(
    model.fields.filter((field) => field.readOnly).map((field) => field.name),
  );
  const system = new Set([
    "id",
    "model",
    "owner",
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
  return Object.fromEntries(
    Object.entries(record).filter(([key]) => !system.has(key) && !readOnly.has(key)),
  );
}
