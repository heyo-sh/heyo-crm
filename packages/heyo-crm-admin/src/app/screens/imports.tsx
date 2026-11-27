import type {
  ImportJob,
  ImportPolicy,
  ImportPreview,
  ImportRowResult,
  PanelField,
  PanelModel,
} from "@heyo-sh/heyo-crm/types";
import {
  Badge,
  Button,
  Card,
  Checkbox,
  Empty,
  Field,
  FileUpload,
  Meter,
  Radio,
  RadioGroup,
  Select,
  Stat,
  Table,
  Text,
  Tooltip,
  formatBytes,
} from "@heyo-sh/heyo-ui";
import {
  IconDownload,
  IconFileImport,
  IconPlayerPlay,
  IconRefresh,
  IconTable,
} from "@tabler/icons-react";
import { useEffect, useMemo, useState } from "react";

import { api, ApiError } from "../lib/api";
import { formatDateTime, singular as singularOf } from "../lib/format";
import { useAsync } from "../lib/hooks";
import { importPath, panelPath } from "../lib/models";
import { usePanel } from "../lib/panel";
import { Link, useRouter } from "../lib/router";
import { toast } from "../lib/toast";
import { ErrorNote } from "../components/chrome";
import { Page, PageBar, PageBody, PageLoader, type Crumb } from "../components/page";
import { openable } from "../components/row";
import { NotFound } from "./not-found";

/**
 * A CSV into one model: file → mapping → what to do with what already
 * exists → preview → run → result.
 *
 * Started from the model's own table — **Import** beside **New** — and living
 * under it (`/clients/import`, `/m/<slug>/import/<id>`), so the sidebar keeps
 * the model lit and the trail reads "Clients › Import". There is no index of
 * imports: the records go into the table they belong to, and the table is where
 * they are found. What one import touched is still one click away from its
 * result, as the table filtered by it.
 *
 * One screen per import, drawn from its status. A draft is the wizard: the
 * columns the file has, the field each goes to, what happens to a row that
 * matches a record that exists — left alone, or overwritten, and then
 * whether new rows are created and whether empty cells clear — and the
 * first rows read through that. A running import is a bar that polls; a
 * finished one is four numbers, the rows with their reasons and the
 * report. Nothing here is a copy of the file: the preview is read from
 * storage each time, and the reasons name fields and rules.
 */

const statusTone: Record<
  ImportJob["status"],
  "neutral" | "info" | "success" | "warning" | "danger"
> = {
  draft: "neutral",
  queued: "info",
  processing: "info",
  completed: "success",
  completed_with_errors: "warning",
  failed: "danger",
};

const statusLabel: Record<ImportJob["status"], string> = {
  draft: "draft",
  queued: "queued",
  processing: "processing",
  completed: "completed",
  completed_with_errors: "completed with errors",
  failed: "failed",
};

function StatusBadge({ status }: { status: ImportJob["status"] }) {
  return (
    <Badge
      size="sm"
      variant={statusTone[status]}
      dot={status === "processing" || status === "queued"}
    >
      {statusLabel[status]}
    </Badge>
  );
}

function crumbsFor(model: PanelModel, last: Crumb): Crumb[] {
  return [{ label: model.plural, to: panelPath(model) }, last];
}

// ---------------------------------------------------------------------------
// Upload
// ---------------------------------------------------------------------------

/** Step one: the file. The model is the table the button was on. */
export function ImportNew({ model }: { model: PanelModel }) {
  const { config } = usePanel();
  const { navigate } = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const crumbs = crumbsFor(model, { label: "Import" });
  const limits = config.imports;

  const upload = async (files: File[]) => {
    const file = files[0];
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const form = new FormData();
      form.set("file", file);
      form.set("model", model.slug);
      const { import: job } = await api.post<{ import: ImportJob }>("/imports", { form });
      toast.success(`${job.rowCount} rows found. Map the columns.`);
      navigate(importPath(model, job.id), { force: true, replace: true });
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Page>
      <PageBar crumbs={crumbs} />
      <PageBody width="column">
        {limits.enabled ? (
          <>
            <FileUpload
              accept=".csv,text/csv"
              disabled={busy}
              onFiles={(files) => void upload(files)}
              label={busy ? "Reading the file…" : "Drop a CSV here, or choose one"}
              description={`${model.plural} from a CSV: UTF-8, comma or semicolon separated, with a header row. Up to ${limits.maxFileSize} and ${limits.maxRows.toLocaleString()} rows. Nothing is written until you run it.`}
            />
            <ErrorNote error={error} />
            <Text size="xs" tone="subtle">
              Next you choose which column goes to which field and what happens to rows that match{" "}
              {model.plural.toLowerCase()} you already have: leave them as they are, or overwrite
              them. The file is stored privately and deleted after {limits.retention}; the result
              stays.
              {model.system
                ? " An owner is never set by a column — new clients land in the pool."
                : ""}
            </Text>
          </>
        ) : (
          <div className="rounded-lg bg-heyo-warning-tint p-3">
            <Text size="sm">
              Imports are not configured: this installation has no file store or no queue. Set{" "}
              <code>imports.files</code> and <code>imports.queue</code> in{" "}
              <code>heyo-crm.config.ts</code>.
            </Text>
          </div>
        )}
      </PageBody>
    </Page>
  );
}

// ---------------------------------------------------------------------------
// One import
// ---------------------------------------------------------------------------

export function ImportDetail({ id }: { id: string }) {
  const { config } = usePanel();
  const { path, navigate } = useRouter();
  const loaded = useAsync<{ import: ImportJob }>(
    (signal) => api.get(`/imports/${id}`, { signal }),
    [id],
  );
  const job = loaded.data?.import;
  const running = job?.status === "queued" || job?.status === "processing";
  const model = job ? config.models.find((entry) => entry.slug === job.model) : undefined;
  const canonical = model ? importPath(model, id) : null;

  // Poll while it runs. The screen is not what makes the import happen —
  // closing the tab changes nothing — it only watches.
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => void loaded.reload(), 2000);
    return () => window.clearInterval(timer);
  }, [running, loaded.reload]);

  // The address is always the one under the import's own model, so the
  // sidebar can light it.
  useEffect(() => {
    if (canonical && path !== canonical) navigate(canonical, { replace: true });
  }, [canonical, path, navigate]);

  if (loaded.loading && !loaded.data) {
    return (
      <Page>
        <PageBar crumbs={[{ label: "Import" }, { label: "…" }]} />
        <PageLoader />
      </Page>
    );
  }
  if (loaded.error || !job || !model) {
    return (
      <Page>
        <PageBar crumbs={[{ label: "Import" }]} />
        <PageBody width="column">
          {loaded.error ? <ErrorNote error={loaded.error} /> : <NotFound what={`import "${id}"`} />}
        </PageBody>
      </Page>
    );
  }

  const crumbs = crumbsFor(model, {
    label: job.fileName,
    hint: `Imported into ${model.plural.toLowerCase()}. ${job.rowCount.toLocaleString()} rows · ${formatBytes(job.fileSize)} · uploaded ${formatDateTime(job.createdAt)}.`,
  });

  return (
    <Page>
      <PageBar crumbs={crumbs} status={<StatusBadge status={job.status} />} />
      <PageBody>
        {job.status === "draft" ? (
          <Draft job={job} model={model} onChanged={() => loaded.reload()} />
        ) : (
          <Result job={job} model={model} onChanged={() => loaded.reload()} />
        )}
      </PageBody>
    </Page>
  );
}

// ---------------------------------------------------------------------------
// The wizard: mapping, existing records, preview, run
// ---------------------------------------------------------------------------

function Draft({
  job,
  model,
  onChanged,
}: {
  job: ImportJob;
  model: PanelModel;
  onChanged: () => Promise<void>;
}) {
  const { navigate } = useRouter();
  const [mapping, setMapping] = useState<Record<string, string>>(job.mapping);
  const [policy, setPolicy] = useState<ImportPolicy>(job.policy);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const noun = model.plural.toLowerCase();

  /**
   * The fields a column may go to: the model's writable ones, plus the
   * external id. Never a team member, the owner least of all — imported
   * records go to the pool, and who looks after whom is allocation's.
   */
  const targets = useMemo(() => {
    const fields = model.fields.filter(
      (field) => !field.readOnly && !field.system && field.type !== "user",
    );
    return [
      { value: "", label: "— not imported —" },
      ...fields.map((field) => ({
        value: field.name,
        label: field.required ? `${field.label} *` : field.label,
      })),
      { value: "external_id", label: "External ID (the SaaS's id)" },
    ];
  }, [model]);
  const uniqueFields = model.fields.filter(
    (field) => field.unique && !field.system && Object.values(mapping).includes(field.name),
  );
  const matchable = [
    ...uniqueFields.map((field) => ({ value: field.name, label: field.label })),
    ...(Object.values(mapping).includes("external_id")
      ? [{ value: "external_id", label: "External ID" }]
      : []),
  ];
  const emptyItems = [
    { value: "keep", label: "Keep the current value" },
    { value: "clear", label: "Clear the field" },
  ];

  /** The update policy with one option changed, every option spelt out as the engine stores it. */
  const overwrite = (change: Partial<ImportPolicy> = {}): ImportPolicy => ({
    duplicates: "update",
    matchField: change.matchField ?? policy.matchField ?? matchable[0]?.value ?? "",
    create: change.create ?? policy.create ?? true,
    emptyCells: change.emptyCells ?? policy.emptyCells ?? "keep",
  });

  // The preview follows what is saved, not what is being typed: it is the
  // engine's reading of the mapping, and showing a reading of a mapping
  // that was never sent would be showing something that cannot run.
  const preview = useAsync<ImportPreview>(
    (signal) => api.get(`/imports/${job.id}/preview`, { signal, query: { limit: 10 } }),
    [job.id, job.updatedAt],
  );

  const dirty =
    JSON.stringify(mapping) !== JSON.stringify(job.mapping) ||
    JSON.stringify(policy) !== JSON.stringify(job.policy);

  const save = async (): Promise<boolean> => {
    setSaving(true);
    setError(null);
    try {
      await api.patch(`/imports/${job.id}`, { body: { mapping, policy } });
      await onChanged();
      return true;
    } catch (cause) {
      setError(cause);
      return false;
    } finally {
      setSaving(false);
    }
  };

  const run = async () => {
    setRunning(true);
    setError(null);
    try {
      if (dirty && !(await save())) return;
      await api.post(`/imports/${job.id}/run`);
      toast.success("Import started. You can leave this screen; it runs on its own.");
      await onChanged();
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === "schema_conflict") {
        // The model moved under the mapping: saving again pins the new
        // revision, and the preview re-reads against the new fields.
        setError(new Error(`${cause.message} Press Save to map against the current fields.`));
      } else {
        setError(cause);
      }
    } finally {
      setRunning(false);
    }
  };

  /**
   * A draft nobody runs is a file nobody needs. There is no list of
   * imports to come back to, so leaving the wizard discards it rather
   * than parking it somewhere it would never be found.
   */
  const cancel = async () => {
    setCancelling(true);
    try {
      await api.delete(`/imports/${job.id}`);
      navigate(panelPath(model), { force: true });
    } catch (cause) {
      setError(cause);
      setCancelling(false);
    }
  };

  const columnsMapped = Object.values(mapping).filter(Boolean).length;
  const unmappedRequired = preview.data?.unmappedRequired ?? [];
  const canRun = columnsMapped > 0 && !saving && !running && !cancelling;

  return (
    <div className="space-y-5">
      <Card className="overflow-hidden">
        <div className="flex h-13 items-center gap-2 border-b border-heyo-hairline px-3">
          <Text size="sm" weight="medium" tone="strong">
            1 · Columns to fields
          </Text>
          <Text size="xs" tone="subtle" className="hidden sm:block">
            {job.rowCount.toLocaleString()} rows · {formatBytes(job.fileSize)} · separated by{" "}
            {job.delimiter === "\t" ? "tabs" : `“${job.delimiter}”`}
          </Text>
          <span className="flex-1" />
          <Text size="xs" tone="subtle">
            {columnsMapped} of {job.columns.length} mapped
          </Text>
        </div>
        <Table>
          <Table.Head>
            <Table.Row>
              <Table.Header>COLUMN</Table.Header>
              <Table.Header>FIRST VALUE</Table.Header>
              <Table.Header>FIELD</Table.Header>
            </Table.Row>
          </Table.Head>
          <Table.Body>
            {job.columns.map((column, index) => {
              const sample =
                preview.data?.rows
                  .map((row) => row.cells[index] ?? "")
                  .find((cell) => cell.trim().length > 0) ?? "";
              return (
                <Table.Row key={column}>
                  <Table.Cell primary>{column}</Table.Cell>
                  <Table.Cell>
                    <Text
                      size="sm"
                      tone="subtle"
                      as="span"
                      className="line-clamp-1 max-w-xs break-all"
                    >
                      {sample || "—"}
                    </Text>
                  </Table.Cell>
                  <Table.Cell>
                    <Select
                      value={mapping[column] ?? ""}
                      items={targets}
                      onValueChange={(next) => {
                        const value = String(next ?? "");
                        setMapping((current) => {
                          const updated = { ...current };
                          // A field goes to one column: taking it here
                          // releases it from wherever it was.
                          for (const [other, target] of Object.entries(updated)) {
                            if (other !== column && target === value && value !== "")
                              delete updated[other];
                          }
                          if (value === "") delete updated[column];
                          else updated[column] = value;
                          return updated;
                        });
                      }}
                    >
                      <Select.Trigger
                        size="sm"
                        className="w-56"
                        aria-label={`Field for ${column}`}
                      />
                      <Select.Content items={targets} />
                    </Select>
                  </Table.Cell>
                </Table.Row>
              );
            })}
          </Table.Body>
        </Table>
      </Card>

      <Card className="overflow-hidden">
        <div className="flex h-13 items-center gap-2 border-b border-heyo-hairline px-3">
          <Text size="sm" weight="medium" tone="strong">
            2 · {model.plural} that already exist
          </Text>
          <Text size="xs" tone="subtle" className="hidden sm:block">
            A row matches when its email, external ID or another unique value is already taken.
          </Text>
        </div>
        <div className="space-y-4 p-3">
          <RadioGroup
            value={policy.duplicates}
            onValueChange={(next) =>
              setPolicy(next === "update" ? overwrite() : { duplicates: "skip" })
            }
          >
            <Radio
              value="skip"
              label="Leave them as they are"
              description={`The row is skipped and says which value matched; the existing record is not touched. New ${noun} are created. Earlier rows of the same file count as existing too.`}
            />
            <Radio
              value="update"
              label="Overwrite them with the file"
              description="The matched record gets the file's values in the mapped fields. The owner, the lifecycle and the fields that are not mapped are never changed, and an archived record is skipped rather than restored."
            />
          </RadioGroup>
          {policy.duplicates === "update" ? (
            <div className="space-y-4 border-t border-heyo-hairline pt-4 sm:pl-6">
              <Field label="Match by" description="A unique field that is mapped from a column.">
                <Select
                  value={policy.matchField ?? ""}
                  items={matchable}
                  onValueChange={(next) => setPolicy(overwrite({ matchField: String(next ?? "") }))}
                >
                  <Select.Trigger
                    size="sm"
                    className="w-56"
                    aria-label="Match by"
                    placeholder="Map a unique field first"
                  />
                  <Select.Content items={matchable} />
                </Select>
              </Field>
              <Field
                label="Empty cells"
                description="What a blank cell in a mapped column does to a record that is overwritten. A required field is never cleared: that row is reported as invalid."
              >
                <Select
                  value={policy.emptyCells ?? "keep"}
                  items={emptyItems}
                  onValueChange={(next) =>
                    setPolicy(overwrite({ emptyCells: next === "clear" ? "clear" : "keep" }))
                  }
                >
                  <Select.Trigger size="sm" className="w-56" aria-label="Empty cells" />
                  <Select.Content items={emptyItems} />
                </Select>
              </Field>
              <Checkbox
                checked={policy.create !== false}
                onCheckedChange={(next) => setPolicy(overwrite({ create: next === true }))}
                label={`Create new ${noun} from rows that match nothing`}
                description={`Untick to only correct the ${noun} you already have: a row that matches nothing is skipped and says so.`}
              />
            </div>
          ) : null}
        </div>
      </Card>

      <Card className="overflow-hidden">
        <div className="flex h-13 items-center gap-2 border-b border-heyo-hairline px-3">
          <Text size="sm" weight="medium" tone="strong">
            3 · Preview
          </Text>
          <Text size="xs" tone="subtle" className="hidden sm:block">
            The first rows, read through the saved mapping. Nothing is written.
          </Text>
          <span className="flex-1" />
          {dirty ? (
            <Badge size="sm" variant="warning" dot>
              unsaved mapping
            </Badge>
          ) : null}
        </div>
        {preview.error ? (
          <div className="p-3">
            <ErrorNote error={preview.error} />
          </div>
        ) : preview.loading && !preview.data ? (
          <PageLoader className="min-h-32" />
        ) : (
          <Preview preview={preview.data as ImportPreview} model={model} mapping={job.mapping} />
        )}
      </Card>

      {/* Only while it would stop the run: an import that overwrites what
          exists and creates nothing never needs a required field. */}
      {unmappedRequired.length > 0 &&
      !dirty &&
      !(job.policy.duplicates === "update" && job.policy.create === false) ? (
        <div className="rounded-lg bg-heyo-warning-tint p-3">
          <Text size="sm">
            Every new {singularOf(model)} would be invalid: the required field
            {unmappedRequired.length === 1 ? "" : "s"}{" "}
            <strong>{unmappedRequired.join(", ")}</strong>{" "}
            {unmappedRequired.length === 1 ? "is" : "are"} not mapped.
            {policy.duplicates === "update"
              ? ` Map ${unmappedRequired.length === 1 ? "it" : "them"}, or untick "Create new ${noun}" to only overwrite what exists.`
              : ""}
          </Text>
        </div>
      ) : null}

      <ErrorNote error={error} />

      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          loading={saving}
          disabled={!dirty || running || cancelling}
          onClick={() => void save()}
        >
          Save mapping
        </Button>
        <Button
          variant="primary"
          icon={IconPlayerPlay}
          loading={running}
          disabled={!canRun}
          onClick={() => void run()}
        >
          Run import
        </Button>
        <span className="flex-1" />
        <Button
          variant="ghost"
          loading={cancelling}
          disabled={running}
          onClick={() => void cancel()}
        >
          Cancel import
        </Button>
      </div>
    </div>
  );
}

function Preview({
  preview,
  model,
  mapping,
}: {
  preview: ImportPreview;
  model: PanelModel;
  mapping: Record<string, string>;
}) {
  const shown = useMemo(() => {
    const names = [...new Set(Object.values(mapping))];
    return names.map((name) =>
      name === "external_id"
        ? { name, label: "External ID" }
        : {
            name,
            label: model.fields.find((field: PanelField) => field.name === name)?.label ?? name,
          },
    );
  }, [mapping, model]);

  if (shown.length === 0) {
    return (
      <div className="p-6">
        <Empty
          icon={IconFileImport}
          title="Nothing mapped yet"
          description="Choose a field for at least one column and save the mapping."
        />
      </div>
    );
  }

  return (
    <>
      <Table>
        <Table.Head>
          <Table.Row>
            <Table.Header>ROW</Table.Header>
            {shown.map((column) => (
              <Table.Header key={column.name}>{column.label.toUpperCase()}</Table.Header>
            ))}
          </Table.Row>
        </Table.Head>
        <Table.Body>
          {preview.rows.map((row) => (
            <Table.Row key={row.row}>
              <Table.Cell>
                <Text size="xs" tone="subtle" mono>
                  {row.row}
                </Text>
              </Table.Cell>
              {shown.map((column) => {
                const value =
                  column.name === "external_id" ? row.externalId : row.data[column.name];
                const problem = row.errors[column.name];
                return (
                  <Table.Cell key={column.name}>
                    {problem ? (
                      <Tooltip content={problem}>
                        <Badge size="sm" variant="danger">
                          {problem}
                        </Badge>
                      </Tooltip>
                    ) : (
                      <Text size="sm" tone="subtle" as="span" className="line-clamp-1 max-w-xs">
                        {value === null || value === undefined || value === ""
                          ? "—"
                          : typeof value === "object"
                            ? JSON.stringify(value)
                            : String(value)}
                      </Text>
                    )}
                  </Table.Cell>
                );
              })}
            </Table.Row>
          ))}
        </Table.Body>
      </Table>
      <div className="flex items-center justify-between border-t border-heyo-hairline px-3 py-2">
        <Text size="xs" tone="subtle">
          {preview.rows.length} of {preview.total.toLocaleString()} rows shown
          {preview.invalid > 0 ? ` · ${preview.invalid} with errors in this preview` : ""}
        </Text>
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// Running and finished
// ---------------------------------------------------------------------------

function Result({
  job,
  model,
  onChanged,
}: {
  job: ImportJob;
  model: PanelModel;
  onChanged: () => Promise<void>;
}) {
  const running = job.status === "queued" || job.status === "processing";
  type RowFilter = "invalid" | "skipped" | "created" | "updated";
  const [chosen, setFilter] = useState<RowFilter | null>(null);
  // Until one is chosen, the rows worth reading first — what went wrong,
  // then what was left out, then what changed — as the counts are when
  // the job finishes, not when the screen first saw it queued.
  const filter: RowFilter =
    chosen ??
    (job.invalid > 0
      ? "invalid"
      : job.skipped > 0
        ? "skipped"
        : job.updated > 0
          ? "updated"
          : "created");
  const [resuming, setResuming] = useState(false);
  const rows = useAsync<{ rows: ImportRowResult[]; total: number }>(
    (signal) =>
      running
        ? Promise.resolve({ rows: [], total: 0 })
        : api.get(`/imports/${job.id}/rows`, { signal, query: { status: filter, limit: 200 } }),
    [job.id, job.status, filter],
  );

  const resume = async () => {
    setResuming(true);
    try {
      await api.post(`/imports/${job.id}/resume`);
      toast.success("Resumed from the checkpoint.");
      await onChanged();
    } catch (cause) {
      toast.error(cause);
    } finally {
      setResuming(false);
    }
  };

  const done = job.checkpoint;
  const percent = job.rowCount === 0 ? 0 : Math.round((done / job.rowCount) * 100);
  const touched = job.created + job.updated;
  const statusItems = [
    { value: "invalid", label: `Invalid (${job.invalid})` },
    { value: "skipped", label: `Skipped (${job.skipped})` },
    { value: "updated", label: `Updated (${job.updated})` },
    { value: "created", label: `Created (${job.created})` },
  ];
  const policy =
    job.policy.duplicates === "update"
      ? `Existing ${model.plural.toLowerCase()} overwritten, matched by ${job.policy.matchField === "external_id" ? "external ID" : (model.fields.find((field) => field.name === job.policy.matchField)?.label ?? job.policy.matchField)}; empty cells ${job.policy.emptyCells === "clear" ? "cleared" : "kept"}; ${job.policy.create === false ? "no new records" : "new records created"}.`
      : `Existing ${model.plural.toLowerCase()} left as they were.`;

  return (
    <div className="space-y-5">
      {running ? (
        <Card className="space-y-3 p-4">
          <Meter
            label={
              job.status === "queued"
                ? "Waiting for the queue…"
                : `Processing: ${done.toLocaleString()} of ${job.rowCount.toLocaleString()} rows`
            }
            value={percent}
            showValue
            tone="brand"
          />
          <Text size="xs" tone="subtle">
            The import runs in batches on the server. You can close this screen; the{" "}
            {model.plural.toLowerCase()} appear in their table as each batch commits.
          </Text>
        </Card>
      ) : null}

      {job.status === "failed" ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg bg-heyo-danger-tint p-3 ring-1 ring-heyo-danger/25">
          <Text size="sm" className="min-w-0 flex-1">
            <strong>The job failed</strong> after {job.checkpoint.toLocaleString()} of{" "}
            {job.rowCount.toLocaleString()} rows
            {job.error ? `: ${job.error}` : "."} Rows that were committed stay committed; resuming
            continues from the checkpoint and never makes a record twice.
          </Text>
          <Button
            size="sm"
            variant="outline"
            icon={IconRefresh}
            loading={resuming}
            disabled={!job.hasFile}
            onClick={() => void resume()}
          >
            Resume
          </Button>
        </div>
      ) : null}

      <Stat.Group>
        <Stat label="Created" value={job.created} bordered />
        <Stat label="Updated" value={job.updated} bordered />
        <Stat label="Skipped" value={job.skipped} bordered />
        <Stat label="Invalid" value={job.invalid} bordered />
      </Stat.Group>

      <div className="flex flex-wrap items-center gap-2">
        {!running && touched > 0 ? (
          <Button
            size="sm"
            variant="outline"
            icon={IconTable}
            nativeButton={false}
            render={<Link to={`${panelPath(model)}?import=${job.id}`} />}
          >
            Show the {touched.toLocaleString()} imported
          </Button>
        ) : null}
        {job.hasReport ? (
          <Button
            size="sm"
            variant="outline"
            icon={IconDownload}
            nativeButton={false}
            render={<a href={api.url(`/imports/${job.id}/report`)} download />}
          >
            Download the report
          </Button>
        ) : null}
        <span className="flex-1" />
        <Text size="xs" tone="subtle">
          {policy}{" "}
          {job.finishedAt
            ? `Finished ${formatDateTime(job.finishedAt)}.`
            : job.startedAt
              ? `Started ${formatDateTime(job.startedAt)}.`
              : ""}
          {!job.hasFile ? " The file was deleted after retention." : ""}
        </Text>
      </div>

      {running ? null : (
        <Card className="overflow-hidden">
          <div className="flex h-13 items-center gap-2 border-b border-heyo-hairline px-3">
            <Text size="sm" weight="medium" tone="strong">
              Rows
            </Text>
            <span className="flex-1" />
            <Select
              value={filter}
              items={statusItems}
              onValueChange={(next) => setFilter(next as RowFilter)}
            >
              <Select.Trigger size="sm" className="w-36" aria-label="Row status" />
              <Select.Content items={statusItems} />
            </Select>
          </div>
          <Table interactive>
            <Table.Head>
              <Table.Row>
                <Table.Header>ROW</Table.Header>
                <Table.Header>STATUS</Table.Header>
                <Table.Header>REASON</Table.Header>
                <Table.Header align="end">RECORD</Table.Header>
              </Table.Row>
            </Table.Head>
            <Table.Body>
              {(rows.data?.rows ?? []).length === 0 ? (
                <Table.Row placeholder>
                  <Table.Cell colSpan={4} className="h-auto p-6">
                    <Empty
                      icon={IconFileImport}
                      title={`No ${filter} rows`}
                      description="Every row of the file has a result; choose another status above."
                    />
                  </Table.Cell>
                </Table.Row>
              ) : (
                (rows.data?.rows ?? []).map((row) => (
                  <ResultRow key={row.row} row={row} model={model} />
                ))
              )}
            </Table.Body>
          </Table>
          {rows.data && rows.data.total > rows.data.rows.length ? (
            <div className="border-t border-heyo-hairline px-3 py-2">
              <Text size="xs" tone="subtle">
                {rows.data.rows.length} of {rows.data.total} shown. The report has every row.
              </Text>
            </div>
          ) : null}
        </Card>
      )}
    </div>
  );
}

function ResultRow({ row, model }: { row: ImportRowResult; model: PanelModel }) {
  const { navigate } = useRouter();
  const open = row.recordId ? openable(() => navigate(`${panelPath(model)}/${row.recordId}`)) : {};
  return (
    <Table.Row {...open}>
      <Table.Cell>
        <Text size="xs" tone="subtle" mono>
          {row.row}
        </Text>
      </Table.Cell>
      <Table.Cell>
        <Badge
          size="sm"
          variant={
            row.status === "invalid" ? "danger" : row.status === "skipped" ? "warning" : "success"
          }
        >
          {row.status}
        </Badge>
      </Table.Cell>
      <Table.Cell>
        <Text size="sm" tone="subtle" as="span">
          {row.reason ?? "—"}
        </Text>
      </Table.Cell>
      <Table.Cell align="end">
        <Text size="xs" tone="subtle" mono>
          {row.recordId ?? "—"}
        </Text>
      </Table.Cell>
    </Table.Row>
  );
}
