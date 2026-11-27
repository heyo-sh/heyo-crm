import type { Actor } from "./actor";
import type { JsonObject } from "./json";

/**
 * A CSV import: model → file → mapping → preview → policy → run.
 *
 * `draft` until it is run. `queued` once the first batch message is on the
 * queue, `processing` while the consumer works through the file in
 * batches, then `completed` (every row created, updated or skipped),
 * `completed_with_errors` (some rows invalid) or `failed` (the job itself
 * broke — the file vanished, the model changed under it, five batches in a
 * row threw). Rows the file got wrong are a result; a job that could not
 * finish is a failure.
 */
export type ImportStatus =
  "draft" | "queued" | "processing" | "completed" | "completed_with_errors" | "failed";

/** CSV column header → field name, or `external_id`. Unmapped columns are ignored. */
export type ImportMapping = Record<string, string>;

export interface ImportPolicy {
  /**
   * What happens to a row that matches a record which already exists.
   *
   * `skip`: the record is left as it is and the row is skipped — matched
   * by any unique value (the email, the external id, any unique field).
   * `update`: the row overwrites the mapped fields of the record found by
   * `matchField`. Never the owner, the lifecycle or an unmapped field, and
   * never an archived record.
   */
  duplicates: "skip" | "update";
  /** A unique field's name, or `external_id`. Required for `update`. */
  matchField?: string;
  /**
   * `update` only: whether a row that matches nothing becomes a new record
   * (`true`, the default) or is skipped with a reason — an import that
   * only corrects what is already there.
   */
  create?: boolean;
  /**
   * `update` only: what an empty cell in a mapped column does. `keep` (the
   * default) leaves the record's value alone; `clear` empties the field,
   * and a required field refuses that and makes the row invalid.
   */
  emptyCells?: "keep" | "clear";
}

export interface ImportJob {
  id: string;
  /** The model's slug. */
  model: string;
  modelId: string;
  fileName: string;
  fileSize: number;
  /** Whether the file is still in storage; the retention sweep removes it. */
  hasFile: boolean;
  hasReport: boolean;
  delimiter: string;
  columns: string[];
  rowCount: number;
  mapping: ImportMapping;
  policy: ImportPolicy;
  /** The model revision the mapping was made against. */
  schemaRevision: number;
  status: ImportStatus;
  /** Rows with a result so far. */
  checkpoint: number;
  created: number;
  updated: number;
  skipped: number;
  invalid: number;
  attempts: number;
  error: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export type ImportRowStatus = "created" | "updated" | "skipped" | "invalid";

export interface ImportRowResult {
  /** 1-based, counting data rows; the header is not a row. */
  row: number;
  status: ImportRowStatus;
  /** The record made, changed or matched; `null` once it is deleted for good. */
  recordId: string | null;
  /** A field and a rule. Never a value from the file. */
  reason: string | null;
}

export interface ImportPreviewRow {
  row: number;
  /** The cells as read, in column order. */
  cells: string[];
  /** What the mapping makes of them, parsed by the fields' types. */
  data: JsonObject;
  externalId: string | null;
  errors: Record<string, string>;
}

export interface ImportPreview {
  columns: string[];
  rows: ImportPreviewRow[];
  /** Data rows in the file. */
  total: number;
  /** Rows in this preview with at least one error. */
  invalid: number;
  /** Required fields the mapping does not cover; a run is refused until it does. */
  unmappedRequired: string[];
}

export interface ImportUpload {
  /** The model's slug or id. */
  model: string;
  fileName: string;
  /** The file's text. Already read: the limit was checked on the size. */
  content: string;
  size: number;
}

export interface ImportPatch {
  mapping?: ImportMapping;
  policy?: ImportPolicy;
}

export interface CrmImports {
  /** Whether a file store and a queue are configured. */
  readonly enabled: boolean;
  /**
   * One import, by id. There is deliberately no index: an import is
   * started from its model's table and its result is read where it was
   * started (or from the activity line that names it), not browsed.
   */
  get(actor: Actor, id: string): Promise<ImportJob | null>;
  /** Parses, counts and stores the file. Refuses it over the limits before storing. */
  upload(actor: Actor, input: ImportUpload): Promise<ImportJob>;
  update(actor: Actor, id: string, patch: ImportPatch): Promise<ImportJob>;
  /** Reads the file through the mapping. Writes nothing. */
  preview(actor: Actor, id: string, options?: { limit?: number }): Promise<ImportPreview>;
  /** Checks the mapping against the model and queues the first batch. */
  run(actor: Actor, id: string): Promise<ImportJob>;
  /** Queues the next batch of a failed or stalled import from its checkpoint. */
  resume(actor: Actor, id: string): Promise<ImportJob>;
  remove(actor: Actor, id: string): Promise<void>;
  rows(
    actor: Actor,
    id: string,
    options?: { status?: ImportRowStatus; limit?: number; offset?: number },
  ): Promise<{ rows: ImportRowResult[]; total: number }>;
  /** The report CSV, or `null` when there is none (not finished, or past retention). */
  report(actor: Actor, id: string): Promise<string | null>;
}
