import { permits } from "../access/permissions";
import { hashToken } from "../auth/crypto";
import { parseByteSize, parseDuration } from "../duration";
import { CrmError } from "../errors";
import { fieldType } from "../fields";
import { createId } from "../ids";
import { parseCsv, writeCsv } from "../imports/csv";
import { slugify } from "../models/names";
import { activeFields, loadModel, requireModel } from "../models/store";
import { and, eq, inList, lt, ne, notInList, or, orderBy } from "../query";
import type { Actor } from "../types/actor";
import type { FilesBinding, QueueBinding, ResolvedCrmConfig } from "../types/config";
import type { DatabaseAdapter, SqlStatement } from "../types/database";
import type { JsonObject, JsonValue } from "../types/json";
import type {
  CrmImports,
  ImportJob,
  ImportMapping,
  ImportPatch,
  ImportPolicy,
  ImportPreview,
  ImportPreviewRow,
  ImportRowResult,
  ImportRowStatus,
  ImportStatus,
  ImportUpload,
} from "../types/imports";
import type { FieldDefinition, ModelDefinition } from "../types/models";
import type { Row, Tx } from "../types/query";
import { auditRow, auditTable } from "./audit";
import type { JobDefinition } from "./jobs";
import { asObject, toIso } from "./rows";
import { parseData, type Records } from "./records";
import {
  eventPrefix,
  eventStatement,
  importRowsTable,
  insertRecordStatements,
  isUniqueViolation,
  recordValuesTable,
  recordsTable,
  updateRecordStatements,
} from "./statements";
import { timelineStatement, updatePayload } from "./timeline";

const importsTable = "imports";
const importKeysTable = "import_keys";

/** The queue message type the consumer registers for. */
export const importBatchMessage = "import.batch";
/** Rows per queue message. A message is one unit of retry. */
export const importBatchSize = 100;
/** Consecutive failed batches before the job is `failed`. Matches the queue's `max_retries`. */
const importMaxAttempts = 5;
/** A `queued` or `processing` import nobody has touched for this long may be resumed. */
const staleAfterMs = 10 * 60_000;

export interface ImportsDependencies {
  database(): Promise<DatabaseAdapter>;
  records: Records;
  config: ResolvedCrmConfig["imports"];
  now?: () => Date;
}

/**
 * CSV imports: the wizard's engine and the queue's consumer.
 *
 * No counterpart in Heyo CMS; the CMS's `import` is a CLI that restores
 * an export. This one is: model → file → mapping → a preview
 * that writes nothing → a duplicate policy → a run in batches with
 * checkpoints → a result that tells created from updated from skipped from
 * invalid, and a report.
 *
 * Three decisions carry the whole thing.
 *
 * **One row, one batch.** Each CSV row becomes a `batch()` holding the
 * record, its typed values and relations, the timeline line, the outbox event, the row's result and the job's
 * counters. The result row's primary key is `(import_id, row_number)`:
 * a row that has one is never processed again, so a redelivered queue
 * message, a retried batch or a resumed job resumes from exactly where
 * the last commit left it and never makes a second record.
 *
 * **Duplicates are found by the index that enforces them.** A row's
 * unique values — the email, the external id, any unique field — are
 * looked up in `record_values` and `records`, the same places the unique
 * indexes live, so what the import calls a duplicate is exactly what a
 * create would have refused. Earlier rows of the same file are found
 * through `import_keys`, hashed, so the reason can say "row 17" rather
 * than "a record that exists".
 *
 * **The file is the only copy.** Reasons name a field and a rule, never
 * a cell; the report is rows, statuses and reasons; the keys table holds
 * hashes. When the retention sweep deletes the file, nothing about the
 * import still carries what was in it.
 */
export class ImportService implements CrmImports {
  private readonly now: () => Date;
  private readonly maxBytes: number;

  constructor(private readonly dependencies: ImportsDependencies) {
    this.now = dependencies.now ?? (() => new Date());
    this.maxBytes = parseByteSize(dependencies.config.maxFileSize);
  }

  get enabled(): boolean {
    return this.dependencies.config.enabled;
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  async get(actor: Actor, id: string): Promise<ImportJob | null> {
    this.require(actor, "read");
    const adapter = await this.dependencies.database();
    return adapter.transaction(async (tx) => {
      const row = await this.row(adapter, tx, id);
      if (!row) return null;
      return (await this.describe(adapter, tx, [row]))[0] ?? null;
    });
  }

  async rows(
    actor: Actor,
    id: string,
    options: { status?: ImportRowStatus; limit?: number; offset?: number } = {},
  ): Promise<{ rows: ImportRowResult[]; total: number }> {
    this.require(actor, "read");
    const adapter = await this.dependencies.database();
    return adapter.transaction(async (tx) => {
      const row = await this.row(adapter, tx, id);
      if (!row) throw CrmError.notFound("No such import.");
      const where = options.status
        ? and(eq("import_id", id), eq("status", options.status))
        : eq("import_id", id);
      const [rows, [count]] = await Promise.all([
        adapter.query(tx, {
          table: importRowsTable,
          where,
          orderBy: [orderBy("row_number", "asc")],
          limit: Math.min(options.limit ?? 50, 500),
          offset: options.offset ?? 0,
        }),
        adapter.query(tx, { table: importRowsTable, where, count: true }),
      ]);
      return { rows: rows.map(toRowResult), total: Number(count?.count ?? 0) };
    });
  }

  async report(actor: Actor, id: string): Promise<string | null> {
    this.require(actor, "read");
    const adapter = await this.dependencies.database();
    const row = await adapter.transaction((tx) => this.row(adapter, tx, id));
    if (!row) throw CrmError.notFound("No such import.");
    if (typeof row.report_key !== "string") return null;
    const { files } = await this.storage();
    const object = await files.get(row.report_key);
    return object ? object.text() : null;
  }

  // -------------------------------------------------------------------------
  // The wizard
  // -------------------------------------------------------------------------

  async upload(actor: Actor, input: ImportUpload): Promise<ImportJob> {
    this.require(actor, "create");
    const { files } = await this.storage();
    const adapter = await this.dependencies.database();
    const model = await adapter.transaction((tx) =>
      requireModel(adapter, tx, String(input.model ?? "")),
    );
    if (model.archivedAt !== null) {
      throw CrmError.conflict(
        `${model.plural} is archived; restore the model before importing into it.`,
      );
    }
    if (input.size > this.maxBytes) {
      throw new CrmError(
        `The file is ${formatBytes(input.size)}; the limit is ${this.dependencies.config.maxFileSize}. Split it and import the parts.`,
        {
          status: 413,
          code: "file_too_large",
          details: { size: input.size, maxFileSize: this.dependencies.config.maxFileSize },
        },
      );
    }
    const fileName =
      String(input.fileName ?? "")
        .trim()
        .slice(0, 200) || "import.csv";
    const parsed = parseCsv(input.content, { maxRows: this.dependencies.config.maxRows });

    const now = this.now();
    const id = createId("imp");
    const key = `imports/${id}/source.csv`;
    // The file first: a row that pointed at a file that was never written
    // would be a draft that cannot run.
    await files.put(key, input.content);
    await adapter.batch([
      adapter.compile({
        kind: "insert",
        table: importsTable,
        returning: false,
        values: {
          id,
          model_id: model.id,
          file_name: fileName,
          file_size: input.size,
          file_key: key,
          report_key: null,
          delimiter: parsed.delimiter,
          columns: parsed.columns,
          row_count: parsed.rows.length,
          mapping: suggestMapping(parsed.columns, model),
          policy: { duplicates: "skip" },
          schema_revision: model.revision,
          status: "draft",
          checkpoint: 0,
          created: 0,
          updated: 0,
          skipped: 0,
          invalid: 0,
          attempts: 0,
          error: null,
          created_by: actor.source === "session" ? actor.id : null,
          created_at: now,
          updated_at: now,
          started_at: null,
          finished_at: null,
        },
      }),
      this.audit(
        adapter,
        actor,
        "import.uploaded",
        id,
        { model: model.slug, rows: parsed.rows.length, size: input.size },
        now,
      ),
    ]);
    return this.reload(adapter, id);
  }

  async update(actor: Actor, id: string, patch: ImportPatch): Promise<ImportJob> {
    this.require(actor, "update");
    const adapter = await this.dependencies.database();
    const { row, model } = await this.rowAndModel(adapter, id);
    if (row.status !== "draft") {
      throw CrmError.conflict("The mapping is fixed once the import has been run.");
    }
    const columns = columnsOf(row);
    const set: Row = {};
    const mapping =
      patch.mapping === undefined ? mappingOf(row) : validateMapping(patch.mapping, columns, model);
    if (patch.mapping !== undefined) {
      set.mapping = mapping;
      // The mapping was made against the model as it is now: a run is
      // refused when the model has moved since.
      set.schema_revision = model.revision;
    }
    if (patch.policy !== undefined) {
      set.policy = { ...validatePolicy(patch.policy, mapping, model) };
    }
    if (Object.keys(set).length === 0) return this.reload(adapter, id);
    const now = this.now();
    await adapter.batch([
      adapter.compile({
        kind: "update",
        table: importsTable,
        where: eq("id", id),
        set: { ...set, updated_at: now },
        returning: false,
      }),
    ]);
    return this.reload(adapter, id);
  }

  async preview(
    actor: Actor,
    id: string,
    options: { limit?: number } = {},
  ): Promise<ImportPreview> {
    this.require(actor, "read");
    const adapter = await this.dependencies.database();
    const { row, model } = await this.rowAndModel(adapter, id);
    const parsed = await this.file(row);
    const limit = Math.min(Math.max(options.limit ?? 25, 1), 500);
    const mapping = mappingOf(row);
    const context = await this.context(adapter, model, row, null);
    const rows: ImportPreviewRow[] = [];
    let invalid = 0;
    for (const [index, cells] of parsed.rows.slice(0, limit).entries()) {
      const read = await this.read(context, cells);
      const errors = { ...read.errors, ...read.full.errors };
      if (Object.keys(errors).length > 0) invalid += 1;
      rows.push({
        row: index + 1,
        cells,
        data: read.full.data,
        externalId: read.externalId,
        errors,
      });
    }
    return {
      columns: parsed.columns,
      rows,
      total: parsed.rows.length,
      invalid,
      unmappedRequired: unmappedRequired(mapping, model),
    };
  }

  async run(actor: Actor, id: string): Promise<ImportJob> {
    this.require(actor, "update");
    const { queue } = await this.storage();
    const adapter = await this.dependencies.database();
    const { row, model } = await this.rowAndModel(adapter, id);
    if (row.status !== "draft") {
      throw CrmError.conflict("This import has already been run.");
    }
    if (typeof row.file_key !== "string") throw fileGone();
    if (model.revision !== Number(row.schema_revision)) {
      throw new CrmError(
        `The ${model.singular.toLowerCase()} model changed since the mapping was made (revision ${Number(row.schema_revision)} → ${model.revision}). Check the mapping and save it again.`,
        { status: 409, code: "schema_conflict", details: { revision: model.revision } },
      );
    }
    const mapping = mappingOf(row);
    if (Object.keys(mapping).length === 0) {
      throw CrmError.validation("Map at least one column to a field before running the import.");
    }
    const policy = validatePolicy(policyOf(row), mapping, model);
    // A required field matters for the rows that become records. An
    // import that only overwrites what exists never makes one, so a file
    // of emails and companies may correct the companies on its own.
    const updateOnly = policy.duplicates === "update" && policy.create === false;
    const missing = updateOnly ? [] : unmappedRequired(mapping, model);
    if (missing.length > 0) {
      throw CrmError.validation(
        `Every new row would be invalid: the required field${missing.length === 1 ? "" : "s"} ${missing.map((name) => `"${name}"`).join(", ")} ${missing.length === 1 ? "is" : "are"} not mapped.${policy.duplicates === "update" ? " Map it, or only overwrite existing records and create none." : ""}`,
        { fields: Object.fromEntries(missing.map((name) => [name, "is required and not mapped"])) },
      );
    }

    const now = this.now();
    await adapter.batch([
      adapter.compile({
        kind: "update",
        table: importsTable,
        where: eq("id", id),
        set: { status: "queued", attempts: 0, error: null, updated_at: now },
        returning: false,
      }),
      this.audit(
        adapter,
        actor,
        "import.started",
        id,
        { model: model.slug, rows: Number(row.row_count) },
        now,
      ),
    ]);
    await queue.send({ type: importBatchMessage, importId: id, offset: 0 });
    return this.reload(adapter, id);
  }

  async resume(actor: Actor, id: string): Promise<ImportJob> {
    this.require(actor, "update");
    const { files, queue } = await this.storage();
    const adapter = await this.dependencies.database();
    const { row, model } = await this.rowAndModel(adapter, id);
    const status = String(row.status) as ImportStatus;
    const touched = row.updated_at instanceof Date ? row.updated_at.getTime() : 0;
    const stale = this.now().getTime() - touched > staleAfterMs;
    if (status !== "failed" && !((status === "queued" || status === "processing") && stale)) {
      throw CrmError.conflict(
        status === "queued" || status === "processing"
          ? "The import is still running; wait for it to stall before resuming."
          : "Only a failed or stalled import can be resumed.",
      );
    }
    if (typeof row.file_key !== "string") throw fileGone();
    // The row says there is a file; the store has the last word, so a
    // resume never queues a batch that fails on its first read.
    if ((await files.get(row.file_key)) === null) throw fileGone();
    const now = this.now();
    await adapter.batch([
      adapter.compile({
        kind: "update",
        table: importsTable,
        where: eq("id", id),
        set: { status: "queued", attempts: 0, error: null, finished_at: null, updated_at: now },
        returning: false,
      }),
      this.audit(
        adapter,
        actor,
        "import.resumed",
        id,
        { model: model.slug, checkpoint: Number(row.checkpoint) },
        now,
      ),
    ]);
    await queue.send({ type: importBatchMessage, importId: id, offset: Number(row.checkpoint) });
    return this.reload(adapter, id);
  }

  async remove(actor: Actor, id: string): Promise<void> {
    this.require(actor, "delete");
    const adapter = await this.dependencies.database();
    const row = await adapter.transaction((tx) => this.row(adapter, tx, id));
    if (!row) throw CrmError.notFound("No such import.");
    if (row.status === "queued" || row.status === "processing") {
      throw CrmError.conflict(
        "The import is running; it can be removed once it has finished or failed.",
      );
    }
    const keys = [row.file_key, row.report_key].filter(
      (key): key is string => typeof key === "string",
    );
    if (keys.length > 0) {
      const { files } = await this.storage();
      await files.delete(keys);
    }
    const now = this.now();
    // The records stay: they are the model's now, and an import is not
    // the way to take them back.
    await adapter.batch([
      adapter.compile({ kind: "delete", table: importKeysTable, where: eq("import_id", id) }),
      adapter.compile({ kind: "delete", table: importRowsTable, where: eq("import_id", id) }),
      adapter.compile({ kind: "delete", table: importsTable, where: eq("id", id) }),
      this.audit(adapter, actor, "import.deleted", id, { status: String(row.status) }, now),
    ]);
  }

  // -------------------------------------------------------------------------
  // The consumer
  // -------------------------------------------------------------------------

  /**
   * One queue message: up to `importBatchSize` rows from `offset`, then
   * either the next message or the finish.
   *
   * Everything here is safe to run twice. A message for an offset the
   * checkpoint has passed starts at the checkpoint; a row with a result
   * is skipped; the finish only happens once the last row has one. A
   * thrown error is counted on the job and rethrown so the queue retries
   * — and after `importMaxAttempts` of those the job is `failed`, so it
   * cannot sit in `processing` after its message has reached the dead
   * letter queue.
   */
  async processBatch(importId: string, offset: number): Promise<void> {
    const adapter = await this.dependencies.database();
    const row = await adapter.transaction((tx) => this.row(adapter, tx, importId));
    if (!row) return;
    if (row.status !== "queued" && row.status !== "processing") return;

    const now = this.now();
    if (row.status === "queued") {
      await adapter.batch([
        adapter.compile({
          kind: "update",
          table: importsTable,
          where: eq("id", importId),
          set: { status: "processing", started_at: row.started_at ?? now, updated_at: now },
          returning: false,
        }),
      ]);
    }

    const model = await adapter.transaction((tx) => loadModel(adapter, tx, String(row.model_id)));
    if (!model || model.archivedAt !== null) {
      await this.fail(
        adapter,
        importId,
        model?.slug ?? null,
        "The model no longer exists or is archived.",
      );
      return;
    }
    if (model.revision !== Number(row.schema_revision)) {
      await this.fail(
        adapter,
        importId,
        model.slug,
        `The ${model.singular.toLowerCase()} model changed after the import was started; map the file again.`,
      );
      return;
    }
    let parsed: { rows: string[][] };
    try {
      parsed = await this.file(row);
    } catch (error) {
      await this.fail(
        adapter,
        importId,
        model.slug,
        error instanceof Error ? error.message : String(error),
      );
      return;
    }

    const actor = creatorOf(row);
    const context = await this.context(adapter, model, row, actor);
    const start = Math.max(Math.max(0, Math.trunc(offset)), Number(row.checkpoint ?? 0));
    const end = Math.min(parsed.rows.length, start + importBatchSize);
    try {
      for (let index = start; index < end; index += 1) {
        await this.processRow(context, index + 1, parsed.rows[index] as string[]);
      }
    } catch (error) {
      const attempts = Number(row.attempts ?? 0) + 1;
      const message = error instanceof Error ? error.message : String(error);
      const failed = attempts >= importMaxAttempts;
      await adapter.batch([
        adapter.compile({
          kind: "update",
          table: importsTable,
          where: eq("id", importId),
          set: {
            attempts,
            error: message,
            ...(failed ? { status: "failed", finished_at: this.now() } : {}),
            updated_at: this.now(),
          },
          returning: false,
        }),
        ...(failed
          ? [
              this.audit(
                adapter,
                actor,
                "import.failed",
                importId,
                { model: model.slug, attempts },
                this.now(),
              ),
            ]
          : []),
      ]);
      throw error;
    }

    if (end >= parsed.rows.length) {
      await this.finish(context);
      return;
    }
    if (Number(row.attempts ?? 0) > 0) {
      await adapter.batch([
        adapter.compile({
          kind: "update",
          table: importsTable,
          where: eq("id", importId),
          set: { attempts: 0, error: null, updated_at: this.now() },
          returning: false,
        }),
      ]);
    }
    const { queue } = await this.storage();
    await queue.send({ type: importBatchMessage, importId, offset: end });
  }

  /** The retention sweep: files and reports past their time, the counts kept. */
  retentionJob(): JobDefinition {
    const retention = parseDuration(this.dependencies.config.retention);
    return {
      name: "file-retention",
      failureType: "file-retention",
      due: async (host, now, limit) => {
        const adapter = await host.database();
        const cutoff = new Date(now.getTime() - retention);
        return adapter.transaction((tx) =>
          adapter.query(tx, {
            table: importsTable,
            select: ["id", "file_key", "report_key"],
            where: and(
              or(ne("file_key", null), ne("report_key", null)),
              notInList("status", ["queued", "processing"]),
              or(
                and(ne("finished_at", null), lt("finished_at", cutoff)),
                and(eq("finished_at", null), lt("created_at", cutoff)),
              ),
            ),
            orderBy: [orderBy("created_at", "asc"), orderBy("id", "asc")],
            limit,
          }),
        );
      },
      run: async (host, row, now) => {
        const adapter = await host.database();
        const keys = [row.file_key, row.report_key].filter(
          (key): key is string => typeof key === "string",
        );
        const { files } = await this.storage();
        if (keys.length > 0) await files.delete(keys);
        await adapter.batch([
          adapter.compile({
            kind: "update",
            table: importsTable,
            where: eq("id", String(row.id)),
            set: { file_key: null, report_key: null, updated_at: now },
            returning: false,
          }),
        ]);
      },
      failurePayload: (row) => ({ import_id: String(row.id) }),
    };
  }

  // -------------------------------------------------------------------------
  // Rows
  // -------------------------------------------------------------------------

  /** What a batch needs about its import, read once per message. */
  private async context(
    adapter: DatabaseAdapter,
    model: ModelDefinition,
    row: Row,
    actor: Actor | null,
  ): Promise<RowContext> {
    const mapping = mappingOf(row);
    const columns = columnsOf(row);
    const fields = activeFields(model);
    const targets = new Map<string, ModelDefinition | null>();
    for (const field of fields) {
      if (field.type !== "relation" || !Object.values(mapping).includes(field.name)) continue;
      const target = await adapter.transaction((tx) =>
        loadModel(adapter, tx, String(field.options.target)),
      );
      targets.set(field.name, target && target.archivedAt === null ? target : null);
    }
    return {
      adapter,
      model,
      fields,
      importId: String(row.id),
      mapping,
      columns,
      policy: policyOf(row),
      actor,
      targets,
    };
  }

  /**
   * One CSV row through the mapping and the field types.
   *
   * Two readings of the same cells: `full` is what a create needs (every
   * field, defaults applied, required enforced) and `partial` is what an
   * update needs (the mapped cells and nothing else — the non-empty ones,
   * so an empty cell leaves the record's value alone, unless the policy
   * says empty cells clear). Relations are resolved
   * first, by id or by a unique value of the target, and an ambiguous
   * one is an error on the row rather than a guess.
   */
  private async read(context: RowContext, cells: string[]): Promise<ReadRow> {
    const raw: JsonObject = {};
    const errors: Record<string, string> = {};
    let externalId: string | null = null;
    for (const [column, target] of Object.entries(context.mapping)) {
      const index = context.columns.indexOf(column);
      const cell = (index === -1 ? "" : (cells[index] ?? "")).trim();
      if (target === "external_id") {
        if (cell.length > 200) errors.external_id = "cannot be longer than 200 characters";
        else externalId = cell.length === 0 ? null : cell;
        continue;
      }
      raw[target] = cell;
    }
    for (const field of context.fields) {
      if (
        field.type !== "relation" ||
        typeof raw[field.name] !== "string" ||
        raw[field.name] === ""
      )
        continue;
      const resolved = await this.resolveRelation(context, field, raw[field.name] as string);
      if ("error" in resolved) {
        errors[field.name] = resolved.error;
        delete raw[field.name];
      } else {
        raw[field.name] =
          field.options.multiple === true ? resolved.ids : (resolved.ids[0] as string);
      }
    }
    // An empty cell leaves the record's value alone, unless the policy
    // says the file is the truth: then it clears the field (and a required
    // field refuses to be cleared, as it would in the form).
    const given: JsonObject = {};
    for (const [name, value] of Object.entries(raw)) {
      if (context.policy.emptyCells === "clear" || (value !== "" && value !== null))
        given[name] = value as JsonValue;
    }
    return {
      externalId,
      errors,
      full: parseData(context.model, raw, { partial: false }),
      partial: parseData(context.model, given, { partial: true }),
    };
  }

  /**
   * A relation cell: record ids, or values a unique field of the target
   * identifies. `;` separates several. Exactly one record per value, or
   * the row says why not.
   */
  private async resolveRelation(
    context: RowContext,
    field: FieldDefinition,
    cell: string,
  ): Promise<{ ids: string[] } | { error: string }> {
    const target = context.targets.get(field.name);
    if (!target) return { error: "points to a model that no longer exists" };
    const tokens = (field.options.multiple === true ? cell.split(";") : [cell])
      .map((token) => token.trim())
      .filter(Boolean);
    const ids: string[] = [];
    const adapter = context.adapter;
    for (const token of tokens) {
      const found = await adapter.transaction(async (tx): Promise<string[]> => {
        if (token.startsWith("rec_")) {
          const [row] = await adapter.query(tx, {
            table: recordsTable,
            select: ["id"],
            where: and(eq("id", token), eq("model_id", target.id), eq("archived_at", null)),
            limit: 1,
          });
          return row ? [String(row.id)] : [];
        }
        const matches = new Set<string>();
        for (const unique of activeFields(target).filter((candidate) => candidate.unique)) {
          let key: string;
          try {
            key = String(fieldType(unique.type).parse(token, unique.options));
          } catch {
            continue;
          }
          const rows = await adapter.query(tx, {
            table: recordValuesTable,
            select: ["record_id"],
            where: and(eq("field_id", unique.id), eq("unique_key", key)),
          });
          for (const row of rows) matches.add(String(row.record_id));
        }
        if (matches.size === 0) return [];
        const live = await adapter.query(tx, {
          table: recordsTable,
          select: ["id"],
          where: and(inList("id", [...matches]), eq("archived_at", null)),
        });
        return live.map((row) => String(row.id));
      });
      if (found.length === 0)
        return {
          error: `names a ${target.singular.toLowerCase()} that does not exist or is archived`,
        };
      if (found.length > 1)
        return { error: `matches more than one ${target.singular.toLowerCase()}; use the id` };
      if (!ids.includes(found[0] as string)) ids.push(found[0] as string);
    }
    if (ids.length === 0) return { error: "has to name a record" };
    return { ids };
  }

  /**
   * One row, decided and committed.
   *
   * Skip when it already has a result. Read it. Find what it matches —
   * earlier rows of this file, then records, by every unique value it
   * carries. Apply the policy. Write one batch. The order of the checks
   * is the order of the reasons a person would want: "row 12 again" beats
   * "already a client" beats "the email is not an address".
   */
  private async processRow(context: RowContext, rowNumber: number, cells: string[]): Promise<void> {
    const { adapter } = context;
    const done = await adapter.transaction((tx) =>
      adapter.query(tx, {
        table: importRowsTable,
        select: ["row_number"],
        where: and(eq("import_id", context.importId), eq("row_number", rowNumber)),
        limit: 1,
      }),
    );
    if (done.length > 0) return;

    const now = this.now();
    const read = await this.read(context, cells);
    const outcome = await this.decide(context, read);
    const statements: SqlStatement[] = [
      ...outcome.statements,
      ...outcome.keys.map((key) =>
        adapter.compile({
          kind: "insert",
          table: importKeysTable,
          returning: false,
          values: { import_id: context.importId, key, row_number: rowNumber },
        }),
      ),
      adapter.compile({
        kind: "insert",
        table: importRowsTable,
        returning: false,
        values: {
          import_id: context.importId,
          row_number: rowNumber,
          status: outcome.status,
          record_id: outcome.recordId,
          reason: outcome.reason,
          created_at: now,
        },
      }),
      this.counters(context.importId, rowNumber, outcome.status, now),
    ];
    try {
      await adapter.batch(statements);
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      // The index refused what the pre-check did not see — a record made
      // between the check and the commit. The row is invalid, not the job.
      await adapter.batch([
        adapter.compile({
          kind: "insert",
          table: importRowsTable,
          returning: false,
          values: {
            import_id: context.importId,
            row_number: rowNumber,
            status: "invalid",
            record_id: null,
            reason: "a unique value was taken by another record while the import ran",
            created_at: now,
          },
        }),
        this.counters(context.importId, rowNumber, "invalid", now),
      ]);
    }
  }

  private async decide(context: RowContext, read: ReadRow): Promise<Outcome> {
    const { adapter, model, policy } = context;
    const now = this.now();
    const none = (
      status: ImportRowStatus,
      reason: string,
      recordId: string | null = null,
    ): Outcome => ({ status, recordId, reason, statements: [], keys: [] });

    // The unique values this row carries, as the index would see them.
    const keys: MatchKey[] = [];
    if (read.externalId !== null)
      keys.push({ via: "external_id", field: null, value: read.externalId });
    for (const field of context.fields) {
      if (!field.unique) continue;
      const value = read.partial.data[field.name];
      if (value === null || value === undefined) continue;
      keys.push({ via: field.name, field, value: String(value) });
    }
    const hashes = await Promise.all(keys.map((key) => hashToken(`${key.via}:${key.value}`)));

    // Earlier rows of this file first.
    if (hashes.length > 0) {
      const earlier = await adapter.transaction((tx) =>
        adapter.query(tx, {
          table: importKeysTable,
          select: ["key", "row_number"],
          where: and(eq("import_id", context.importId), inList("key", hashes)),
          orderBy: [orderBy("row_number", "asc")],
          limit: 1,
        }),
      );
      const first = earlier[0];
      if (first) {
        const via = keys[hashes.indexOf(String(first.key))]?.via ?? "a unique value";
        return none("skipped", `${via}: duplicate of row ${Number(first.row_number)} in this file`);
      }
    }

    // Then the records.
    const matched = await this.matches(adapter, model, keys);

    if (policy.duplicates === "skip") {
      if (matched.size > 0) {
        const [id, hit] = [...matched.entries()][0] as [string, Match];
        const archived = hit.row.archived_at !== null && hit.row.archived_at !== undefined;
        return none(
          "skipped",
          archived
            ? `${hit.via.join(", ")}: matches an archived ${model.singular.toLowerCase()}`
            : `${hit.via.join(", ")}: already exists`,
          id,
        );
      }
      return this.createOutcome(context, read, hashes, now);
    }

    // Update: the match field decides the target; every other unique
    // value has to agree with it.
    const matchField = policy.matchField ?? "";
    const targets = [...matched.entries()].filter(([, hit]) => hit.via.includes(matchField));
    if (targets.length > 1) {
      return none(
        "invalid",
        `${matchField}: matches more than one ${model.singular.toLowerCase()}`,
      );
    }
    const target = targets[0];
    if (!target) {
      if (matched.size > 0) {
        const [id, hit] = [...matched.entries()][0] as [string, Match];
        return none(
          "skipped",
          `${hit.via.join(", ")}: already used by another ${model.singular.toLowerCase()}; no match on ${matchField}`,
          id,
        );
      }
      // An update-only import: what matches nothing is left out, and the
      // row says so rather than vanishing from the counts.
      if (policy.create === false)
        return none(
          "skipped",
          `${matchField}: no ${model.singular.toLowerCase()} matches; new records are not created by this import`,
        );
      return this.createOutcome(context, read, hashes, now);
    }
    const [id, hit] = target;
    const others = [...matched.entries()].filter(([otherId]) => otherId !== id);
    if (others.length > 0) {
      const [, other] = others[0] as [string, Match];
      return none(
        "invalid",
        `${other.via.join(", ")}: belongs to another ${model.singular.toLowerCase()}`,
        id,
      );
    }
    if (hit.row.archived_at !== null && hit.row.archived_at !== undefined) {
      return none(
        "skipped",
        `${matchField}: matches an archived ${model.singular.toLowerCase()}; restore it first`,
        id,
      );
    }
    const errors = { ...read.errors, ...read.partial.errors };
    if (Object.keys(errors).length > 0) return none("invalid", describeErrors(errors), id);

    const before = asObject(hit.row.data);
    const patch: JsonObject = {};
    for (const [name, value] of Object.entries(read.partial.data)) {
      if (JSON.stringify(before[name] ?? null) !== JSON.stringify(value)) patch[name] = value;
    }
    const current = typeof hit.row.external_id === "string" ? hit.row.external_id : null;
    let externalId: string | undefined;
    if (read.externalId !== null && read.externalId !== current) {
      if (current !== null)
        return none(
          "invalid",
          `external_id: the matched ${model.singular.toLowerCase()} already has a different external id`,
          id,
        );
      externalId = read.externalId;
    }
    const changed = [...Object.keys(patch), ...(externalId === undefined ? [] : ["external_id"])];
    const statements: SqlStatement[] = [];
    if (changed.length > 0) {
      statements.push(
        ...updateRecordStatements(adapter, model, {
          id,
          version: Number(hit.row.version ?? 1),
          before,
          patch,
          ...(externalId === undefined ? {} : { externalId }),
          now,
        }),
        timelineStatement(
          adapter,
          id,
          "updated",
          {
            ...updatePayload(context.fields, before, { ...before, ...patch }, changed),
            import_id: context.importId,
          },
          context.actor,
          now,
        ),
        eventStatement(
          adapter,
          context.actor,
          model,
          `${eventPrefix(model)}.updated`,
          { id, model: model.slug, changed, import_id: context.importId },
          id,
          now,
        ),
      );
    }
    return { status: "updated", recordId: id, reason: null, statements, keys: hashes };
  }

  private createOutcome(context: RowContext, read: ReadRow, hashes: string[], now: Date): Outcome {
    const { adapter, model } = context;
    const errors = { ...read.errors, ...read.full.errors };
    if (Object.keys(errors).length > 0) {
      return {
        status: "invalid",
        recordId: null,
        reason: describeErrors(errors),
        statements: [],
        keys: [],
      };
    }
    const id = createId("rec");
    const statements: SqlStatement[] = [
      // Into the pool: an owner is never set by a column.
      ...insertRecordStatements(adapter, model, {
        id,
        data: read.full.data,
        ownerId: null,
        externalId: read.externalId,
        source: "import",
        now,
      }),
      timelineStatement(
        adapter,
        id,
        "imported",
        { import_id: context.importId },
        context.actor,
        now,
      ),
      eventStatement(
        adapter,
        context.actor,
        model,
        `${eventPrefix(model)}.created`,
        { id, model: model.slug, owner_id: null, import_id: context.importId },
        id,
        now,
      ),
    ];
    return { status: "created", recordId: id, reason: null, statements, keys: hashes };
  }

  /** The records this row's unique values already belong to, by id, with which values. */
  private async matches(
    adapter: DatabaseAdapter,
    model: ModelDefinition,
    keys: MatchKey[],
  ): Promise<Map<string, Match>> {
    const matched = new Map<string, Match>();
    if (keys.length === 0) return matched;
    await adapter.transaction(async (tx) => {
      const hits = new Map<string, string[]>();
      for (const key of keys) {
        if (key.field === null) {
          const [row] = await adapter.query(tx, {
            table: recordsTable,
            select: ["id"],
            where: and(eq("model_id", model.id), eq("external_id", key.value)),
            limit: 1,
          });
          if (row) hits.set(String(row.id), [...(hits.get(String(row.id)) ?? []), key.via]);
          continue;
        }
        const rows = await adapter.query(tx, {
          table: recordValuesTable,
          select: ["record_id"],
          where: and(eq("field_id", key.field.id), eq("unique_key", key.value)),
        });
        for (const row of rows)
          hits.set(String(row.record_id), [...(hits.get(String(row.record_id)) ?? []), key.via]);
      }
      if (hits.size === 0) return;
      const records = await adapter.query(tx, {
        table: recordsTable,
        where: inList("id", [...hits.keys()]),
      });
      for (const row of records) {
        matched.set(String(row.id), { row, via: hits.get(String(row.id)) ?? [] });
      }
    });
    return matched;
  }

  private counters(
    importId: string,
    rowNumber: number,
    status: ImportRowStatus,
    now: Date,
  ): SqlStatement {
    return {
      sql: `UPDATE "imports" SET "checkpoint" = ?, "created" = "created" + ?, "updated" = "updated" + ?, "skipped" = "skipped" + ?, "invalid" = "invalid" + ?, "updated_at" = ? WHERE "id" = ?`,
      values: [
        rowNumber,
        status === "created" ? 1 : 0,
        status === "updated" ? 1 : 0,
        status === "skipped" ? 1 : 0,
        status === "invalid" ? 1 : 0,
        now.getTime(),
        importId,
      ],
    };
  }

  /** The report, the final status and the keys gone, once every row has a result. */
  private async finish(context: RowContext): Promise<void> {
    const { adapter, importId } = context;
    const { files } = await this.storage();
    const rows = await adapter.transaction((tx) =>
      adapter.query(tx, {
        table: importRowsTable,
        where: eq("import_id", importId),
        orderBy: [orderBy("row_number", "asc")],
        limit: 100_000,
      }),
    );
    const report = writeCsv([
      ["row", "status", "record_id", "reason"],
      ...rows.map((row) => [
        Number(row.row_number),
        String(row.status),
        typeof row.record_id === "string" ? row.record_id : "",
        typeof row.reason === "string" ? row.reason : "",
      ]),
    ]);
    const key = `imports/${importId}/report.csv`;
    await files.put(key, report);
    const invalid = rows.filter((row) => row.status === "invalid").length;
    const counts = {
      created: rows.filter((row) => row.status === "created").length,
      updated: rows.filter((row) => row.status === "updated").length,
      skipped: rows.filter((row) => row.status === "skipped").length,
      invalid,
    };
    const now = this.now();
    await adapter.batch([
      adapter.compile({
        kind: "update",
        table: importsTable,
        where: eq("id", importId),
        set: {
          status: invalid > 0 ? "completed_with_errors" : "completed",
          report_key: key,
          finished_at: now,
          attempts: 0,
          error: null,
          updated_at: now,
        },
        returning: false,
      }),
      adapter.compile({ kind: "delete", table: importKeysTable, where: eq("import_id", importId) }),
      this.audit(
        adapter,
        context.actor,
        "import.finished",
        importId,
        { model: context.model.slug, ...counts },
        now,
      ),
    ]);
  }

  private async fail(
    adapter: DatabaseAdapter,
    importId: string,
    model: string | null,
    message: string,
  ): Promise<void> {
    const now = this.now();
    await adapter.batch([
      adapter.compile({
        kind: "update",
        table: importsTable,
        where: eq("id", importId),
        set: { status: "failed", error: message, finished_at: now, updated_at: now },
        returning: false,
      }),
      this.audit(
        adapter,
        null,
        "import.failed",
        importId,
        { ...(model === null ? {} : { model }), reason: message },
        now,
      ),
    ]);
  }

  // -------------------------------------------------------------------------
  // Plumbing
  // -------------------------------------------------------------------------

  /** The bindings, or the 503 that says which half of the configuration is missing. */
  private async storage(): Promise<{
    files: FilesBinding;
    queue: QueueBinding;
  }> {
    const config = this.dependencies.config;
    if (!config.enabled) {
      throw new CrmError(
        "Imports are not configured: set imports.files (an R2 bucket) and imports.queue (a queue) in heyo-crm.config.ts.",
        { status: 503, code: "imports_unavailable" },
      );
    }
    const files = typeof config.files === "function" ? await config.files() : config.files;
    const queue = typeof config.queue === "function" ? await config.queue() : config.queue;
    if (!files || !queue) {
      throw new CrmError(
        "Imports are not available: the file store or the queue binding did not resolve. Check wrangler.json.",
        { status: 503, code: "imports_unavailable" },
      );
    }
    return { files, queue };
  }

  private async file(row: Row): Promise<ReturnType<typeof parseCsv>> {
    if (typeof row.file_key !== "string") throw fileGone();
    const { files } = await this.storage();
    const object = await files.get(row.file_key);
    if (!object) throw fileGone();
    return parseCsv(await object.text(), { delimiter: String(row.delimiter) });
  }

  private require(actor: Actor, action: "read" | "create" | "update" | "delete"): void {
    if (!permits(actor, `imports:${action}`)) {
      throw CrmError.forbidden(`This action needs "imports:${action}".`);
    }
  }

  private async row(adapter: DatabaseAdapter, tx: Tx, id: string): Promise<Row | null> {
    const [row] = await adapter.query(tx, { table: importsTable, where: eq("id", id), limit: 1 });
    return row ?? null;
  }

  private async rowAndModel(
    adapter: DatabaseAdapter,
    id: string,
  ): Promise<{ row: Row; model: ModelDefinition }> {
    return adapter.transaction(async (tx) => {
      const row = await this.row(adapter, tx, id);
      if (!row) throw CrmError.notFound("No such import.");
      const model = await requireModel(adapter, tx, String(row.model_id));
      return { row, model };
    });
  }

  private reload(adapter: DatabaseAdapter, id: string): Promise<ImportJob> {
    return adapter.transaction(async (tx) => {
      const row = await this.row(adapter, tx, id);
      if (!row) throw new Error("The import was written but cannot be read back.");
      return (await this.describe(adapter, tx, [row]))[0] as ImportJob;
    });
  }

  private async describe(adapter: DatabaseAdapter, tx: Tx, rows: Row[]): Promise<ImportJob[]> {
    if (rows.length === 0) return [];
    const modelIds = [...new Set(rows.map((row) => String(row.model_id)))];
    const models = await adapter.query(tx, {
      table: "models",
      select: ["id", "slug"],
      where: inList("id", modelIds),
    });
    const slugs = new Map(models.map((row) => [String(row.id), String(row.slug)]));
    return rows.map((row) => ({
      id: String(row.id),
      model: slugs.get(String(row.model_id)) ?? String(row.model_id),
      modelId: String(row.model_id),
      fileName: String(row.file_name),
      fileSize: Number(row.file_size ?? 0),
      hasFile: typeof row.file_key === "string",
      hasReport: typeof row.report_key === "string",
      delimiter: String(row.delimiter),
      columns: columnsOf(row),
      rowCount: Number(row.row_count ?? 0),
      mapping: mappingOf(row),
      policy: policyOf(row),
      schemaRevision: Number(row.schema_revision ?? 1),
      status: String(row.status) as ImportStatus,
      checkpoint: Number(row.checkpoint ?? 0),
      created: Number(row.created ?? 0),
      updated: Number(row.updated ?? 0),
      skipped: Number(row.skipped ?? 0),
      invalid: Number(row.invalid ?? 0),
      attempts: Number(row.attempts ?? 0),
      error: typeof row.error === "string" ? row.error : null,
      createdBy: typeof row.created_by === "string" ? row.created_by : null,
      createdAt: toIso(row.created_at) ?? new Date(0).toISOString(),
      updatedAt: toIso(row.updated_at) ?? new Date(0).toISOString(),
      startedAt: toIso(row.started_at),
      finishedAt: toIso(row.finished_at),
    }));
  }

  private audit(
    adapter: DatabaseAdapter,
    actor: Actor | null,
    action: string,
    subjectId: string,
    details: JsonObject,
    now: Date,
  ): SqlStatement {
    return adapter.compile({
      kind: "insert",
      table: auditTable,
      returning: false,
      values: auditRow({ action, actor, subjectType: "import", subjectId, details }, now),
    });
  }
}

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

interface RowContext {
  adapter: DatabaseAdapter;
  model: ModelDefinition;
  fields: FieldDefinition[];
  importId: string;
  mapping: ImportMapping;
  columns: string[];
  policy: ImportPolicy;
  actor: Actor | null;
  /** Relation field name → its target model, resolved once per batch. */
  targets: Map<string, ModelDefinition | null>;
}

interface ReadRow {
  externalId: string | null;
  /** Errors found before the types ran: relations, the external id. */
  errors: Record<string, string>;
  full: { data: JsonObject; errors: Record<string, string> };
  partial: { data: JsonObject; errors: Record<string, string> };
}

interface MatchKey {
  /** What the reason calls it: `email`, `external_id`. */
  via: string;
  /** `null` for the external id, which is a column rather than a field. */
  field: FieldDefinition | null;
  value: string;
}

interface Match {
  row: Row;
  via: string[];
}

interface Outcome {
  status: ImportRowStatus;
  recordId: string | null;
  reason: string | null;
  statements: SqlStatement[];
  /** The hashed keys to claim for later rows of the file. */
  keys: string[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * A first mapping, from the headers.
 *
 * A column named like a field — by name or by label, case and accents
 * aside — is mapped to it; `external_id`, `external id` and `id` go to
 * the external id. Nothing else is guessed: a column that matches nothing
 * stays unmapped and the administrator decides, and a field is never
 * added because a header said so.
 */
export function suggestMapping(columns: string[], model: ModelDefinition): ImportMapping {
  // Team members are never a column (below), so they are never suggested.
  const fields = activeFields(model).filter((field) => field.type !== "user");
  // "E-mail", "e_mail", "Email" and "email" are one header: letters and
  // digits only, accents folded, case ignored.
  const key = (value: string) => slugify(value, "_").replaceAll("_", "");
  const byKey = new Map<string, string>();
  for (const field of fields) {
    byKey.set(key(field.name), field.name);
    byKey.set(key(field.label), field.name);
  }
  byKey.set("externalid", "external_id");
  byKey.set("id", "external_id");
  const mapping: ImportMapping = {};
  const taken = new Set<string>();
  for (const column of columns) {
    const target = byKey.get(key(column));
    if (target === undefined || taken.has(target)) continue;
    mapping[column] = target;
    taken.add(target);
  }
  return mapping;
}

function validateMapping(raw: unknown, columns: string[], model: ModelDefinition): ImportMapping {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw CrmError.validation('"mapping" has to be an object of column → field.');
  }
  // A team member — the owner above all — is never set by a column: new
  // clients go to the pool, and who looks after whom is allocation's
  // decision, not a spreadsheet's.
  const people = new Set(
    activeFields(model)
      .filter((field) => field.type === "user")
      .map((field) => field.name),
  );
  const fields = new Set(
    activeFields(model)
      .map((field) => field.name)
      .filter((name) => !people.has(name)),
  );
  const mapping: ImportMapping = {};
  const taken = new Map<string, string>();
  for (const [column, target] of Object.entries(raw as Record<string, unknown>)) {
    if (target === null || target === undefined || target === "") continue;
    if (!columns.includes(column)) {
      throw CrmError.validation(`"mapping": the file has no column "${column}".`);
    }
    if (target === "owner_id")
      throw CrmError.validation(
        '"mapping": the owner is never set by a column; allocate clients in the panel.',
      );
    if (typeof target === "string" && people.has(target))
      throw CrmError.validation(
        `"mapping": "${target}" is a team member; it is set in the panel, never by a column.`,
      );
    if (typeof target !== "string" || (target !== "external_id" && !fields.has(target))) {
      throw CrmError.validation(
        `"mapping": "${String(target)}" is not a field of ${model.plural}.`,
      );
    }
    const earlier = taken.get(target);
    if (earlier !== undefined) {
      throw CrmError.validation(
        `"mapping": "${target}" is mapped from both "${earlier}" and "${column}".`,
      );
    }
    taken.set(target, column);
    mapping[column] = target;
  }
  return mapping;
}

function validatePolicy(
  raw: unknown,
  mapping: ImportMapping,
  model: ModelDefinition,
): ImportPolicy {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw CrmError.validation('"policy" has to be an object.');
  }
  const policy = raw as Record<string, unknown>;
  if (policy.duplicates !== "skip" && policy.duplicates !== "update") {
    throw CrmError.validation('"policy.duplicates" has to be skip or update.');
  }
  if (policy.create !== undefined && typeof policy.create !== "boolean") {
    throw CrmError.validation('"policy.create" has to be true or false.');
  }
  if (
    policy.emptyCells !== undefined &&
    policy.emptyCells !== "keep" &&
    policy.emptyCells !== "clear"
  ) {
    throw CrmError.validation('"policy.emptyCells" has to be keep or clear.');
  }
  if (policy.duplicates === "skip") {
    // Skipping what exists and not creating what does not would be an
    // import that does nothing; the two options are the update's.
    if (policy.create === false)
      throw CrmError.validation(
        '"policy.create" can only be false when duplicates are updated: an import that skips existing records and creates none would write nothing.',
      );
    if (policy.emptyCells === "clear")
      throw CrmError.validation(
        '"policy.emptyCells" applies when duplicates are updated; skipping leaves existing records untouched.',
      );
    return { duplicates: "skip" };
  }
  const matchField = policy.matchField;
  if (typeof matchField !== "string" || matchField.length === 0) {
    throw CrmError.validation('"policy.matchField" names the unique field an update matches by.');
  }
  if (matchField !== "external_id") {
    const field = activeFields(model).find((candidate) => candidate.name === matchField);
    if (!field || !field.unique) {
      throw CrmError.validation(
        `"policy.matchField": "${matchField}" is not a unique field of ${model.plural}.`,
      );
    }
  }
  if (!Object.values(mapping).includes(matchField)) {
    throw CrmError.validation(
      `"policy.matchField": "${matchField}" is not mapped from any column.`,
    );
  }
  return updatePolicy(matchField, policy.create, policy.emptyCells);
}

/** One shape for an update policy, every option spelt out, so two equal policies are equal JSON. */
function updatePolicy(matchField: string, create: unknown, emptyCells: unknown): ImportPolicy {
  return {
    duplicates: "update",
    matchField,
    create: create !== false,
    emptyCells: emptyCells === "clear" ? "clear" : "keep",
  };
}

function unmappedRequired(mapping: ImportMapping, model: ModelDefinition): string[] {
  const mapped = new Set(Object.values(mapping));
  return activeFields(model)
    .filter(
      (field) => field.required && field.defaultValue === undefined && !mapped.has(field.name),
    )
    .map((field) => field.name);
}

function describeErrors(errors: Record<string, string>): string {
  return Object.entries(errors)
    .map(([name, message]) => `${name}: ${message}`)
    .join("; ");
}

function columnsOf(row: Row): string[] {
  return Array.isArray(row.columns) ? row.columns.map(String) : [];
}

function mappingOf(row: Row): ImportMapping {
  const raw = asObject(row.mapping);
  const mapping: ImportMapping = {};
  for (const [column, target] of Object.entries(raw)) {
    if (typeof target === "string" && target.length > 0) mapping[column] = target;
  }
  return mapping;
}

function policyOf(row: Row): ImportPolicy {
  const raw = asObject(row.policy);
  if (raw.duplicates === "update" && typeof raw.matchField === "string") {
    return updatePolicy(raw.matchField, raw.create, raw.emptyCells);
  }
  return { duplicates: "skip" };
}

/** The administrator who uploaded it, as the actor the rows are attributed to. */
function creatorOf(row: Row): Actor | null {
  if (typeof row.created_by !== "string") return null;
  return { id: row.created_by, source: "session", role: "admin", permissions: [] };
}

function toRowResult(row: Row): ImportRowResult {
  return {
    row: Number(row.row_number),
    status: String(row.status) as ImportRowStatus,
    recordId: typeof row.record_id === "string" ? row.record_id : null,
    reason: typeof row.reason === "string" ? row.reason : null,
  };
}

function fileGone(): CrmError {
  return new CrmError(
    "The import file is no longer in storage; files are kept for the retention window and then deleted.",
    { status: 410, code: "file_gone" },
  );
}

function formatBytes(bytes: number): string {
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
  if (bytes >= 1_024) return `${Math.round(bytes / 1_024)} KB`;
  return `${bytes} B`;
}
