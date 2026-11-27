import type {
  AllocationBatch,
  CrmUser,
  ImportJob,
  PanelField,
  PanelModel,
  RelatedRecord,
} from "@heyo-sh/heyo-crm/types";
import {
  Avatar,
  Badge,
  Button,
  Card,
  Checkbox,
  Dropdown,
  Empty,
  Input,
  Select,
  Table,
  Text,
  Tooltip,
  useSelection,
} from "@heyo-sh/heyo-ui";
import {
  IconArchive,
  IconColumns3,
  IconFileImport,
  IconFilterOff,
  IconListCheck,
  IconPlus,
  IconRotateClockwise,
  IconSearch,
  IconPencil,
  IconUserPlus,
  IconX,
} from "@tabler/icons-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { api, ApiError } from "../lib/api";
import { rememberBrowse } from "../lib/browse";
import { cellText, formatRelative, recordTitle, singular } from "../lib/format";
import { useAsync, useDebounced } from "../lib/hooks";
import { iconFor } from "../lib/icons";
import { apiPath, clientViews, importPath, panelPath } from "../lib/models";
import { choiceLabel, choiceTone } from "../lib/states";
import { usePanel } from "../lib/panel";
import { useRouter } from "../lib/router";
import { toast } from "../lib/toast";
import { AllocateDialog, describeBatch } from "../components/allocate";
import { BulkEditDialog, bulkFields } from "../components/bulk-edit";
import { ErrorNote } from "../components/chrome";
import { useConfirm } from "../components/confirm";
import { FilterButton, fromQuery, toQuery, type Condition } from "../components/filters";
import { EditableCell } from "../components/inline-edit";
import { Page, PageBar, PageBody, PageLoader, type Crumb } from "../components/page";
import { openable, stopRowClick } from "../components/row";

/** What `GET /clients` and `GET /records/:slug` answer: one page. */
interface RecordPage {
  records: Record<string, unknown>[];
  /** Titles of the page's relation targets, by id, as far as this account may read them. */
  related: Record<string, RelatedRecord>;
  limit: number;
  /** Only when `count=true` was asked for, which this screen always does. */
  total: number | null;
  hasNextPage: boolean;
}

type Rec = Record<string, unknown>;

const pageSize = 25;

const archiveItems = [
  { value: "exclude", label: "Active" },
  { value: "only", label: "Archived" },
];

/**
 * One model, as a table.
 *
 * heyo-ui ships both halves of this: `DataTable`, which filters and sorts
 * an array the browser already has, and `Table`, which is the composable
 * one. This screen is the second case and says so — the rows arrive a page
 * at a time from the engine, so the search box, the sort and the paging are
 * all controlled here and every one of them becomes a query parameter.
 * Sorting a page of twenty-five rows in the browser would reorder the
 * wrong set, and for a salesperson it would reorder a set the engine has
 * already narrowed to their own book.
 *
 * The columns come from `defaultColumns` plus "updated", which is the column
 * everybody actually sorts by. The ones named in `editableColumns` are
 * changed in the row itself (`components/inline-edit.tsx`) — a status
 * picked, a note written — for whoever may change that field of that
 * record, without opening it. The save is the record's own `PATCH` of one
 * field, and the row is replaced by what it answers rather than the page
 * refetched: sorted by "updated", a refetch would move the row just
 * changed to the top, out from under the next click.
 *
 * The filters are built from the model's fields (`components/filters.tsx`)
 * and sent as `filter` JSON; the owner and the archive switch are the
 * administrator's, because a salesperson's page is already their own,
 * unarchived book and nothing else.
 *
 * Allocation starts here, for the built-in model and an administrator:
 * **Allocate** in the bar takes a number from everything the table matches.
 * The dialog does the rest; what this screen owns is the scope — the exact
 * search, filters, import and view the rows came from — so "100 from this
 * result" means the result on screen.
 *
 * The ticked rows are **changed**, not allocated: the selection bar's
 * Change opens one dialog (`components/bulk-edit.tsx`) for any field — the
 * status, the next contact, the owner, which moves them as allocations —
 * set to one value on every ticked record, or on everything matching.
 *
 * **Import** in the bar is how records arrive in bulk: a CSV into this
 * model, with the choice of leaving or overwriting what already exists.
 * An import's result opens this table as `?import=<id>`, narrowed to the
 * records it created or updated, under a trail that names the file.
 *
 * Paged with `offset` rather than a keyset cursor on purpose: a table with
 * page numbers needs a total, the engine will only count when asked, and
 * `count=true` plus `offset` is what that combination looks like. Ported
 * from the Heyo CMS panel.
 *
 * **The table's state is its address.** The search (`q`), the filters,
 * the owner, the archive switch, the sort and the page live in the query
 * string, replaced as they change. So the trail on a record, the browser's
 * Back and a pasted link all come back to the same rows — and a row that
 * is opened leaves the list behind for the card (`lib/browse.ts`), whose
 * Previous and Next walk these rows under these filters.
 */
export function RecordsList({
  model,
  view,
  batch,
  crumbs: givenCrumbs,
  actions: extraActions,
}: {
  model: PanelModel;
  /** A saved view under `/clients/`: `to-contact`, `registered`. */
  view?: string;
  /** The allocation batch this table is the records of. */
  batch?: AllocationBatch;
  /** The trail, when the screen is not the model's own. */
  crumbs?: Crumb[];
  /** Bar actions beside the table's own. */
  actions?: ReactNode;
}) {
  const { navigate, query, path } = useRouter();
  const { session, can, config, reloadConfig } = usePanel();
  const confirm = useConfirm();
  const isAdmin = session.actor?.role === "admin";

  // What the address says. Every control below writes it back with
  // `setParams`, and the rows are fetched from it — never from a copy.
  const searchParam = query.get("q") ?? "";
  const sort = query.get("sort") ?? "-updated_at";
  const pageNumber = Math.max(1, Math.floor(Number(query.get("page") ?? "1")) || 1);
  const offset = (pageNumber - 1) * pageSize;
  const filterParam = query.get("filter");
  const conditions = useMemo<Condition[]>(() => fromQuery(filterParam), [filterParam]);
  // `/clients?owner=usr_…` is how the sales team screen opens one
  // person's book; owner, archive and import are the administrator's.
  const owner = isAdmin ? (query.get("owner") ?? "") : "";
  const archived: "exclude" | "only" =
    isAdmin && query.get("archived") === "only" ? "only" : "exclude";
  // `?import=imp_…` from an import's result: the records it created or
  // updated.
  const fromImport = isAdmin && !view && !batch ? (query.get("import") ?? "") : "";

  /**
   * The next address: these parameters changed, the rest kept. Anything
   * that changes which rows match starts again at the first page.
   */
  const setParams = (changes: Record<string, string | null>) => {
    const next = new URLSearchParams(query);
    for (const [name, value] of Object.entries(changes)) {
      if (value === null || value === "") next.delete(name);
      else next.set(name, value);
    }
    if (!("page" in changes)) next.delete("page");
    const search = next.toString();
    navigate(`${path}${search ? `?${search}` : ""}`, { replace: true });
  };

  // The search box answers every keystroke; the address, and so the
  // request, follows a quarter of a second later. A change of the address
  // from outside — the sidebar's plain `/clients` — empties the box.
  const [search, setSearch] = useState(searchParam);
  const debounced = useDebounced(search);
  const written = useRef(searchParam);
  useEffect(() => {
    if (searchParam === written.current) return;
    written.current = searchParam;
    setSearch(searchParam);
  }, [searchParam]);
  useEffect(() => {
    if (debounced === written.current) return;
    written.current = debounced;
    setParams({ q: debounced });
    // `setParams` reads the address it is called with; depending on its
    // identity would write on every render.
  }, [debounced]);

  /**
   * The page is selected, and so is everything the query matches beyond it. The
   * checkboxes hold a page, and "all matching" is a second, explicit step that
   * the engine runs server-side against the whole result — never the browser
   * against what it has.
   */
  const [allMatching, setAllMatching] = useState(false);
  /** The allocation dialog: a number from the whole result. */
  const [allocating, setAllocating] = useState(false);
  /** The bulk change dialog: on the ticked rows, or on everything matching. */
  const [changing, setChanging] = useState(false);
  const filter = toQuery(conditions);

  const base = panelPath(model);
  const titleField = model.titleField;
  const preset = view ? clientViews[view] : undefined;

  /** What selects the rows: the same for the page and for "all matching". */
  const scope = {
    ...(searchParam ? { search: searchParam } : {}),
    ...(view ? { view } : {}),
    ...(filter ? { filter } : {}),
    ...(owner ? { owner } : {}),
    ...(archived === "only" ? { archived } : {}),
    ...(fromImport ? { import: fromImport } : {}),
    ...(batch ? { batch: batch.id } : {}),
  };
  const scopeKey = JSON.stringify(scope);

  const page = useAsync<RecordPage>(
    (signal) =>
      api.get<RecordPage>(apiPath(model), {
        signal,
        query: { limit: pageSize, offset, sort, count: true, ...scope },
      }),
    [model.slug, offset, sort, scopeKey],
  );

  // The import the table is narrowed to, for the trail to name the file.
  const source = useAsync<{ import: ImportJob } | null>(
    async (signal) => (fromImport ? api.get(`/imports/${fromImport}`, { signal }) : null),
    [fromImport],
  );

  // The team, for the owner filter: administrators only, and once.
  const team = useAsync<{ users: CrmUser[] }>(
    async (signal) =>
      isAdmin ? api.get("/users", { signal, query: { limit: 200 } }) : { users: [] },
    [isAdmin],
  );

  const rows = page.data?.records ?? [];
  const total = page.data?.total ?? null;
  const selection = useSelection(rows.map((row) => String(row.id)));

  // Another result is another table: what was ticked in the last one —
  // and "all matching" above all — does not carry over to rows it never
  // described.
  const shown = useRef(scopeKey);
  useEffect(() => {
    if (shown.current === scopeKey) return;
    shown.current = scopeKey;
    selection.clear();
    setAllMatching(false);
    // `selection` is a new object every render; the key is the event.
  }, [scopeKey]);

  const columns = useMemo<PanelField[]>(() => {
    const names =
      model.defaultColumns.length > 0
        ? model.defaultColumns
        : model.fields.slice(0, 4).map((field) => field.name);
    return names
      .map((name) => model.fields.find((field) => field.name === name))
      .filter((field): field is PanelField => field !== undefined);
  }, [model]);

  /**
   * The columns this caller may change in the row: the model's editable
   * columns, less a field that is read-only to them — the owner, for a
   * salesperson — and all of them when they may not update at all.
   */
  const editable = useMemo(() => {
    if (!model.can.update) return new Set<string>();
    return new Set(
      model.editableColumns.filter((name) => {
        const field = model.fields.find((entry) => entry.name === name);
        return field !== undefined && !field.readOnly && !field.system;
      }),
    );
  }, [model]);

  /**
   * One field of one row, saved from the table.
   *
   * The version the row was loaded at travels with it, so a row that went
   * stale under somebody else's save is refused, not written over; the page
   * is then fetched again to show theirs. What the `PATCH` answers replaces
   * the row — and a team member or a relation, which the row names from the
   * page's lookup table, asks the record for its own.
   */
  const saveCell = async (row: Rec, field: PanelField, value: unknown): Promise<void> => {
    const resource = `${apiPath(model)}/${String(row.id)}`;
    try {
      const updated = await api.patch<Rec>(resource, {
        body: {
          data: { [field.name]: value },
          ...(typeof row.version === "number" ? { version: row.version } : {}),
          schemaRevision: model.revision,
        },
      });
      const named =
        field.type === "user" || field.type === "relation"
          ? ((await api.get<{ related?: Record<string, RelatedRecord> }>(resource)).related ?? {})
          : {};
      page.set((current) =>
        current
          ? {
              ...current,
              records: current.records.map((entry) => (entry.id === updated.id ? updated : entry)),
              related: { ...current.related, ...named },
            }
          : current,
      );
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === "version_conflict") void page.reload();
      if (cause instanceof ApiError && cause.code === "schema_conflict") void reloadConfig();
      throw cause;
    }
  };

  /** `-updated_at` is descending; the header wants `"asc" | "desc" | false`. */
  const sortOf = (id: string): "asc" | "desc" | false =>
    sort === id ? "asc" : sort === `-${id}` ? "desc" : false;

  const toggleSort = (id: string) => {
    const next = sort === id ? `-${id}` : id;
    setParams({ sort: next === "-updated_at" ? null : next });
  };

  /**
   * Opens a row, leaving this list behind for the card's Previous and
   * Next: the query that made the rows, the rows, and where they start.
   */
  const open = (id: string) => {
    const search = query.toString();
    rememberBrowse({
      model: model.slug,
      list: `${path}${search ? `?${search}` : ""}`,
      query: { sort, ...scope },
      ids: rows.map((row) => String(row.id)),
      offset,
      total,
    });
    navigate(`${base}/${id}`);
  };

  /** How many the bulk action is about: the page's ticks, or the whole result. */
  const selectedCount = allMatching && total !== null ? total : selection.count;

  /**
   * One bulk call, or a loop of them.
   *
   * By ids the engine refuses the whole call if any id is not ours. It
   * changes a batch per call — a thousand archived, a hundred changed —
   * and says how many are left, so this loops until none are. A refusal
   * anywhere stops the loop with what was done still done: the table is
   * fetched again to show it, and a toast says how many went through.
   */
  const runBulk = async (
    action: "archive" | "restore" | "update",
    data?: Record<string, unknown>,
  ): Promise<number> => {
    const target = allMatching
      ? {
          all: {
            ...scope,
            ...(scope.filter ? { filter: JSON.parse(scope.filter) as unknown } : {}),
          },
        }
      : { ids: selection.selected };
    let affected = 0;
    try {
      for (;;) {
        const result = await api.post<{ affected: number; remaining: number }>(
          `${apiPath(model)}/bulk`,
          { body: { action, ...target, ...(data ? { data } : {}) } },
        );
        affected += result.affected;
        if (result.remaining === 0 || result.affected === 0) break;
      }
    } catch (cause) {
      if (affected > 0) {
        await page.reload();
        toast.info(`${affected} went through before the refusal.`);
      }
      throw cause;
    }
    selection.clear();
    setAllMatching(false);
    await page.reload();
    return affected;
  };

  /** The bulk change dialog's submit: the fields, on the ticks or the whole result. */
  const changeSelected = async (data: Record<string, unknown>) => {
    const affected = await runBulk("update", data);
    const labels = Object.keys(data)
      .map((name) => model.fields.find((field) => field.name === name)?.label ?? name)
      .join(", ");
    const noun = affected === 1 ? singular(model) : model.plural.toLowerCase();
    toast.success(
      affected === 0
        ? "Nothing to change: they already had these values."
        : `Changed ${labels} on ${affected} ${noun}.`,
    );
  };

  const titlesOfSelection = () =>
    allMatching
      ? [
          `Everything the current search and filters match: ${total ?? "?"} ${model.plural.toLowerCase()}.`,
        ]
      : rows
          .filter((row) => selection.isSelected(String(row.id)))
          .slice(0, 5)
          .map((row) => recordTitle(model, row));

  const archiveSelected = async () => {
    const count = selectedCount;
    const titles = titlesOfSelection();
    await confirm({
      title: `Archive ${count} ${count === 1 ? singular(model) : model.plural.toLowerCase()}?`,
      description:
        "Archived records leave the table, the pool and event matching. An administrator can restore them, or delete them for good.",
      consequences: [
        ...titles,
        ...(!allMatching && count > titles.length ? [`…and ${count - titles.length} more`] : []),
      ],
      confirmLabel: `Archive ${count}`,
      destructive: true,
      run: async () => {
        const affected = await runBulk("archive");
        toast.success(`Archived ${affected}.`);
      },
    });
  };

  const restoreSelected = async () => {
    const count = selectedCount;
    await confirm({
      title: `Restore ${count} ${count === 1 ? singular(model) : model.plural.toLowerCase()}?`,
      description: "They return to the table and, without an owner, to the pool.",
      consequences: titlesOfSelection(),
      confirmLabel: `Restore ${count}`,
      run: async () => {
        const affected = await runBulk("restore");
        toast.success(`Restored ${affected}.`);
      },
    });
  };

  /** The same compact action in the bar and the table's empty state. */
  const create = () =>
    model.can.create && !view ? (
      <Button size="sm" variant="primary" icon={IconPlus} onClick={() => navigate(`${base}/new`)}>
        New {singular(model)}
      </Button>
    ) : null;

  // Allocation is the built-in model's and the administrator's. On a
  // batch's own screen it is not offered: that table is history.
  const canAllocate = model.system && can("allocations:create") && archived !== "only" && !batch;
  // The ticked rows are changed — any field this person may change on one
  // record, the owner too for an administrator — or archived. A
  // salesperson ticks their own book; the engine holds them to it.
  const canChange = model.can.update && archived !== "only" && bulkFields(model).length > 0;
  const selecting = model.can.archive || canChange;
  const columnCount = columns.length + 1 + (selecting ? 1 : 0);
  const bulk = selecting && selection.count > 0;
  const filtering =
    Boolean(searchParam) ||
    conditions.length > 0 ||
    owner !== "" ||
    archived === "only" ||
    fromImport !== "";

  const clearFilters = () => {
    setSearch("");
    written.current = "";
    // The import is a filter like the others: clearing it is the table.
    setParams({ q: null, filter: null, owner: null, archived: null, import: null });
  };

  const clearSelection = () => {
    selection.clear();
    setAllMatching(false);
  };

  const ownerItems = [
    { value: "", label: "Any owner" },
    { value: "none", label: "In the pool" },
    ...(team.data?.users ?? [])
      .filter((user) => user.status !== "invited")
      .map((user) => ({ value: user.id, label: user.name ?? user.email })),
  ];

  const crumbs: Crumb[] = givenCrumbs
    ? givenCrumbs
    : preset
      ? [
          { label: model.plural, to: base },
          { label: preset.label, hint: preset.description },
        ]
      : fromImport
        ? [
            { label: model.plural, to: base },
            { label: source.data?.import.fileName ?? "Import", to: importPath(model, fromImport) },
            {
              label: "Imported",
              hint: `The ${model.plural.toLowerCase()} this import created or updated, whoever owns them now. Clear the filters for the whole table.`,
            },
          ]
        : [{ label: model.plural }];

  // A CSV into this model, from the table it fills. Not on a view, an
  // import's records or a batch — those are slices of the table.
  const canImport =
    can("imports:create") && config.imports.enabled && !view && !fromImport && !batch;

  const barActions = (
    <>
      {canImport ? (
        <Button
          size="sm"
          variant="outline"
          icon={IconFileImport}
          onClick={() => navigate(importPath(model))}
        >
          Import
        </Button>
      ) : null}
      {canAllocate ? (
        <Button size="sm" variant="outline" icon={IconUserPlus} onClick={() => setAllocating(true)}>
          Allocate
        </Button>
      ) : null}
      {create()}
      {extraActions}
    </>
  );

  /** The scope in words for the allocation dialog's first line. */
  const scopeWords = [
    fromImport ? `the records of ${source.data?.import.fileName ?? "one import"}` : null,
    preset ? `the ${preset.label.toLowerCase()} view` : null,
    searchParam ? `search "${searchParam}"` : null,
    conditions.length > 0
      ? `${conditions.length} filter${conditions.length === 1 ? "" : "s"}`
      : null,
  ].filter((part): part is string => part !== null);

  // One spinner for the screen, not one per thing being waited on: until
  // the first page lands there is no table to put a row inside, and a
  // toolbar over an empty card is chrome around nothing.
  if (page.loading && !page.data) {
    return (
      <Page>
        <PageBar crumbs={crumbs} actions={barActions} />
        <PageLoader />
      </Page>
    );
  }

  return (
    <Page>
      <PageBar crumbs={crumbs} actions={barActions} />

      <PageBody>
        <ErrorNote error={page.error} />

        {/* One card: the toolbar, the rows and the footer are one control. */}
        <Card className="overflow-hidden">
          <div
            className={
              bulk
                ? "flex h-13 shrink-0 items-center gap-2 border-b border-heyo-hairline bg-heyo-brand-tint px-3"
                : "flex h-13 shrink-0 items-center gap-2 border-b border-heyo-hairline px-3"
            }
          >
            {bulk ? (
              <>
                <Badge variant="contrast">{selectedCount}</Badge>
                <Text size="sm" weight="medium" tone="strong" as="span">
                  {allMatching ? "matching selected" : "selected"}
                </Text>
                <Button
                  size="sm"
                  variant="ghost"
                  shape="square"
                  icon={IconX}
                  aria-label="Clear selection"
                  onClick={clearSelection}
                />
                {/*
                 * The second step. Only offered once the whole page is
                 * ticked and there is more beyond it; it names the number,
                 * so "all" is never a surprise.
                 */}
                {!allMatching && selection.allSelected && total !== null && total > rows.length ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={IconListCheck}
                    className="hidden sm:inline-flex"
                    onClick={() => setAllMatching(true)}
                  >
                    Select all {total} matching
                  </Button>
                ) : null}
                <span className="ml-auto flex items-center gap-1.5">
                  {canChange ? (
                    <Button
                      size="sm"
                      variant="outline"
                      icon={IconPencil}
                      onClick={() => setChanging(true)}
                    >
                      Change {selectedCount}
                    </Button>
                  ) : null}
                  {model.can.archive ? (
                    archived === "only" ? (
                      <Button
                        size="sm"
                        variant="outline"
                        icon={IconRotateClockwise}
                        onClick={() => void restoreSelected()}
                      >
                        Restore {selectedCount}
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant="destructive-secondary"
                        icon={IconArchive}
                        onClick={() => void archiveSelected()}
                      >
                        Archive {selectedCount}
                      </Button>
                    )
                  ) : null}
                </span>
              </>
            ) : (
              <>
                <Input
                  size="sm"
                  type="search"
                  icon={IconSearch}
                  aria-label={`Search ${model.plural.toLowerCase()}`}
                  placeholder={`Search ${model.plural.toLowerCase()}…`}
                  className="w-full max-w-xs"
                  value={search}
                  disabled={titleField === null}
                  onChange={(event) => setSearch(event.target.value)}
                />
                {isAdmin ? (
                  <>
                    <Select
                      value={owner}
                      // On the root too, so a filter set from the query
                      // string reads as the person's name, not their id.
                      items={ownerItems}
                      onValueChange={(next) => setParams({ owner: String(next ?? "") })}
                    >
                      <Select.Trigger
                        size="sm"
                        className="hidden w-40 sm:flex"
                        aria-label="Owner"
                      />
                      <Select.Content items={ownerItems} />
                    </Select>
                    <Select
                      value={archived}
                      items={archiveItems}
                      onValueChange={(next) =>
                        setParams({ archived: next === "only" ? "only" : null })
                      }
                    >
                      <Select.Trigger
                        size="sm"
                        className="hidden w-32 md:flex"
                        aria-label="Archive"
                      />
                      <Select.Content items={archiveItems} />
                    </Select>
                  </>
                ) : null}
                <FilterButton
                  model={model}
                  conditions={conditions}
                  onChange={(next) => setParams({ filter: toQuery(next) ?? null })}
                />
                <span className="flex-1" />
                {can("models:manage") && !batch ? <ColumnsMenu model={model} /> : null}
                {filtering ? (
                  <Tooltip content="Clear the search">
                    <Button
                      size="sm"
                      variant="ghost"
                      shape="square"
                      icon={IconFilterOff}
                      aria-label="Clear filters"
                      onClick={clearFilters}
                    />
                  </Tooltip>
                ) : null}
              </>
            )}
          </div>

          <Table interactive>
            <Table.Head>
              <Table.Row>
                {selecting ? (
                  <Table.SelectHeader>
                    <Checkbox
                      aria-label="Select every row on this page"
                      checked={selection.allSelected}
                      indeterminate={selection.someSelected}
                      onCheckedChange={(next) => {
                        selection.toggleAll(next);
                        if (!next) setAllMatching(false);
                      }}
                    />
                  </Table.SelectHeader>
                ) : null}

                {columns.map((field) => (
                  <Table.Header
                    key={field.name}
                    // Column names are uppercase everywhere in the panel, so
                    // a label that arrives from the model is uppercased
                    // here rather than trusted to be written that way.
                    sort={sortOf(field.name)}
                    onSort={() => toggleSort(field.name)}
                  >
                    {field.label.toUpperCase()}
                  </Table.Header>
                ))}

                <Table.Header
                  align="end"
                  sort={sortOf("updated_at")}
                  onSort={() => toggleSort("updated_at")}
                >
                  UPDATED
                </Table.Header>
              </Table.Row>
            </Table.Head>

            <Table.Body>
              {rows.length === 0 ? (
                <Table.Row placeholder>
                  <Table.Cell colSpan={columnCount} className="h-auto p-6">
                    <Empty
                      icon={filtering ? IconSearch : iconFor(model.icon)}
                      title={
                        filtering
                          ? "Nothing matches"
                          : preset
                            ? `Nothing ${preset.label.toLowerCase()} right now`
                            : `No ${model.plural.toLowerCase()} yet`
                      }
                      description={
                        filtering
                          ? "Try a shorter search term, or clear the search."
                          : preset
                            ? preset.description
                            : model.can.create
                              ? `Create the first ${singular(model)} and it appears here.`
                              : "Nothing here that your account may read."
                      }
                      action={
                        filtering ? (
                          <Button
                            size="sm"
                            variant="outline"
                            icon={IconFilterOff}
                            onClick={clearFilters}
                          >
                            Clear search
                          </Button>
                        ) : (
                          (create() ?? undefined)
                        )
                      }
                    />
                  </Table.Cell>
                </Table.Row>
              ) : (
                rows.map((row) => {
                  const id = String(row.id);
                  const archived = typeof row.archived_at === "string";
                  return (
                    <Table.Row
                      key={id}
                      selected={selection.isSelected(id)}
                      aria-label={`Open ${recordTitle(model, row)}`}
                      {...openable(() => open(id))}
                    >
                      {selecting ? (
                        <Table.SelectCell {...stopRowClick}>
                          <Checkbox
                            aria-label={`Select ${recordTitle(model, row)}`}
                            checked={selection.isSelected(id)}
                            onCheckedChange={(next) => {
                              selection.toggle(id, next);
                              // Unticking one row is no longer "all".
                              if (!next) setAllMatching(false);
                            }}
                          />
                        </Table.SelectCell>
                      ) : null}

                      {columns.map((field) => {
                        const related = page.data?.related ?? {};
                        const shown = cell(model, field, row, titleField, archived, related);
                        return (
                          <Table.Cell key={field.name} primary={field.name === titleField}>
                            {editable.has(field.name) && !archived ? (
                              // The cell's padding still opens the row; the
                              // control, and its portalled menu, do not.
                              <span className="inline-flex max-w-full" {...stopRowClick}>
                                <EditableCell
                                  field={field}
                                  value={row[field.name]}
                                  display={shown}
                                  recordName={recordTitle(model, row)}
                                  related={related}
                                  onSave={(value) => saveCell(row, field, value)}
                                />
                              </span>
                            ) : (
                              shown
                            )}
                          </Table.Cell>
                        );
                      })}

                      <Table.Cell align="end">
                        <Text size="sm" tone="subtle" as="span" className="whitespace-nowrap">
                          {formatRelative(row.updated_at as string | null)}
                        </Text>
                      </Table.Cell>
                    </Table.Row>
                  );
                })
              )}
            </Table.Body>
          </Table>

          <div className="flex items-center justify-between gap-3 border-t border-heyo-hairline px-3 py-2">
            <Text size="xs" tone="subtle">
              {total === null
                ? `${rows.length} shown`
                : total === 0
                  ? "Nothing to show"
                  : `${Math.min(offset + 1, total)}–${Math.min(offset + pageSize, total)} of ${total}`}
            </Text>
            <div className="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={offset === 0}
                onClick={() =>
                  setParams({
                    page: pageNumber > 2 ? String(pageNumber - 1) : null,
                  })
                }
              >
                Previous
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={page.data?.hasNextPage !== true}
                onClick={() => setParams({ page: String(pageNumber + 1) })}
              >
                Next
              </Button>
            </div>
          </div>
        </Card>
      </PageBody>

      {canAllocate ? (
        <AllocateDialog
          open={allocating}
          onOpenChange={setAllocating}
          model={model}
          // The owner filter says which book the table is showing, so the
          // dialog opens on "reassign from that person" rather than on
          // "allocate from the pool" over rows that are not in it.
          {...(owner && owner !== "none" ? { initialFrom: owner } : {})}
          scope={{
            ...(searchParam ? { search: searchParam } : {}),
            ...(filter ? { filter } : {}),
            ...(fromImport ? { import: fromImport } : {}),
            ...(view ? { view } : {}),
          }}
          describeScope={scopeWords.length > 0 ? scopeWords.join(", ") : "the whole table"}
          onDone={async (result) => {
            toast.success(describeBatch(result.batch));
            selection.clear();
            setAllMatching(false);
            await page.reload();
          }}
        />
      ) : null}

      {canChange ? (
        <BulkEditDialog
          open={changing}
          onOpenChange={setChanging}
          model={model}
          count={selectedCount}
          allMatching={allMatching}
          onSubmit={changeSelected}
        />
      ) : null}
    </Page>
  );
}

function cell(
  model: PanelModel,
  field: PanelField,
  row: Rec,
  titleField: string | null,
  archived: boolean,
  related: Record<string, RelatedRecord>,
) {
  const value = row[field.name];

  // Plain text, not a link: the row is what opens the record, so a link
  // here would be a second, much smaller target for the same thing.
  if (field.name === titleField) {
    return (
      <span className="flex items-center gap-1.5">
        {recordTitle(model, row)}
        {archived ? (
          <Badge variant="neutral" size="sm">
            archived
          </Badge>
        ) : null}
      </span>
    );
  }

  if (field.type === "select") {
    return value ? (
      <Badge variant={choiceTone(field, value)} size="sm">
        {choiceLabel(field, value)}
      </Badge>
    ) : (
      <Text size="sm" tone="inactive" as="span">
        —
      </Text>
    );
  }

  if (field.type === "user") {
    // A colleague by name, from the page's own lookup table: the server
    // named everybody the page holds, so no team list is fetched for it.
    const name = typeof value === "string" ? (related[value]?.title ?? value) : null;
    if (!name) {
      return (
        <Text size="sm" tone="inactive" as="span">
          {model.system && field.options.owner === true ? "In the pool" : "—"}
        </Text>
      );
    }
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        <Avatar name={name} size="xs" className="shrink-0" />
        <Text size="sm" tone="subtle" as="span" className="truncate">
          {name}
        </Text>
      </span>
    );
  }

  if (field.type === "relation") {
    // The server resolved what this account may read; an id it did not
    // resolve is shown as the id, never fetched by the browser on its own.
    const ids = Array.isArray(value)
      ? (value as string[])
      : typeof value === "string" && value
        ? [value]
        : [];
    if (ids.length === 0) {
      return (
        <Text size="sm" tone="inactive" as="span">
          —
        </Text>
      );
    }
    const names = ids.slice(0, 3).map((id) => related[id]?.title ?? id);
    return (
      <Text size="sm" tone="subtle" as="span" className="truncate">
        {names.join(", ")}
        {ids.length > 3 ? ` +${ids.length - 3}` : ""}
      </Text>
    );
  }

  if (field.type === "textarea" && typeof value === "string" && value) {
    // A note is read on the card. The table shows that there is one and
    // how it starts — its first line, cut short — so one long note does
    // not make a column of its own as wide as the page.
    const text = value.trim();
    const line = text.split("\n")[0] ?? "";
    const shown =
      line.length > noteLength
        ? `${line.slice(0, noteLength).trimEnd()}…`
        : line === text
          ? line
          : `${line}…`;
    return (
      <Text size="sm" tone="subtle" as="span" className="whitespace-nowrap">
        {shown}
      </Text>
    );
  }

  return (
    <Text size="sm" tone="subtle" as="span">
      {cellText(field, value)}
    </Text>
  );
}

/** How much of a note's first line a table cell shows. */
const noteLength = 48;

/**
 * Which fields the table shows, chosen on the table.
 *
 * The columns are the model's (`defaultColumns`), the same for everybody,
 * so this is an administrator's control — the one who may change the
 * model. They are chosen here because this is where they are seen, and a
 * field ticked here appears at once, after the ones already shown.
 *
 * So are the columns changed in place: under the shown ones, which of them
 * a person may change from the row — the status, say — without opening the
 * record. Only fields: Clients' lifecycle and external id are the SaaS's.
 * A column hidden keeps the choice, and has it again when it is shown.
 */
function ColumnsMenu({ model }: { model: PanelModel }) {
  const { reloadConfig } = usePanel();
  const shown =
    model.defaultColumns.length > 0
      ? model.defaultColumns
      : model.fields.slice(0, 4).map((field) => field.name);
  const [saving, setSaving] = useState(false);
  const editable = model.editableColumns;
  const editableCandidates = shown
    .map((name) => model.fields.find((field) => field.name === name))
    .filter((field): field is PanelField => field !== undefined && !field.system);

  const toggle = (name: string, on: boolean) =>
    write({
      defaultColumns: on
        ? [...shown.filter((entry) => entry !== name), name]
        : shown.filter((entry) => entry !== name),
    });

  const toggleEditable = (name: string, on: boolean) =>
    write({
      editableColumns: on
        ? [...editable.filter((entry) => entry !== name), name]
        : editable.filter((entry) => entry !== name),
    });

  const write = async (body: { defaultColumns?: string[]; editableColumns?: string[] }) => {
    setSaving(true);
    try {
      await api.patch(`/models/${model.id}`, { body });
      await reloadConfig();
    } catch (error) {
      toast.error(error);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dropdown>
      <Dropdown.Trigger
        render={
          <Button
            size="sm"
            variant="ghost"
            shape="square"
            icon={IconColumns3}
            aria-label="Columns"
            title="Columns"
            loading={saving}
          />
        }
      />
      <Dropdown.Content align="end" className="w-60">
        <Dropdown.Group>
          <Dropdown.Label>Columns, for everybody</Dropdown.Label>
          {model.fields.map((field) => (
            <Dropdown.CheckboxItem
              key={field.name}
              checked={shown.includes(field.name)}
              // The title field names every row: once shown, it stays.
              disabled={saving || (field.name === model.titleField && shown.includes(field.name))}
              closeOnClick={false}
              onCheckedChange={(on) => void toggle(field.name, on)}
            >
              {field.label}
            </Dropdown.CheckboxItem>
          ))}
        </Dropdown.Group>
        {editableCandidates.length > 0 ? (
          <>
            <Dropdown.Separator />
            <Dropdown.Group>
              <Dropdown.Label>Changed in the table</Dropdown.Label>
              {editableCandidates.map((field) => (
                <Dropdown.CheckboxItem
                  key={field.name}
                  checked={editable.includes(field.name)}
                  disabled={saving}
                  closeOnClick={false}
                  onCheckedChange={(on) => void toggleEditable(field.name, on)}
                >
                  {field.label}
                </Dropdown.CheckboxItem>
              ))}
            </Dropdown.Group>
          </>
        ) : null}
      </Dropdown.Content>
    </Dropdown>
  );
}
