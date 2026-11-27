import { parseByteSize } from "../../duration";
import { CrmError } from "../../errors";
import type { ImportRowStatus } from "../../types/imports";
import type { CrmInstance } from "../../types/instance";
import type { RouteRecord } from "../../types/routes";
import { requireActor } from "../guard";
import { integer } from "../params";
import { json, noContent, readJsonObject } from "../respond";
import { jsonBody, okJson, pathParam, queryParam, ref, writeResponses } from "../spec";

/**
 * CSV imports: the wizard's endpoints and the result.
 *
 * `POST /imports` is the one multipart route in the product; everything
 * after it is JSON. The raw file is never served back — the file and the
 * report are private, and the report is the only download.
 * Reading what the file contains is `GET /imports/:id/preview`, which
 * answers the first rows through the mapping and writes nothing.
 *
 * There is no `GET /imports`. An import is something you do to a model —
 * the panel starts one from the model's table — and its result is read by
 * id, where it was started or from the activity line that names it.
 */
export function importRoutes(crm: CrmInstance): RouteRecord[] {
  const tags = ["imports"];
  const limits = crm._config.imports;
  const maxBytes = parseByteSize(limits.maxFileSize);

  return [
    {
      method: "POST",
      path: "/imports",
      source: "core",
      handler: async (context) => {
        const actor = requireActor(context.actor);
        const request = context.request;
        const type = request.headers.get("content-type") ?? "";
        if (!type.toLowerCase().startsWith("multipart/form-data")) {
          throw new CrmError(
            "Send the file as multipart/form-data with a `file` part and a `model` part.",
            { status: 400, code: "invalid_body" },
          );
        }
        // The size header first: a body over the limit should be refused
        // before it is read, not after.
        const declared = Number(request.headers.get("content-length") ?? "0");
        if (Number.isFinite(declared) && declared > maxBytes + 4_096) {
          throw new CrmError(`The upload is over the limit of ${limits.maxFileSize}.`, {
            status: 413,
            code: "file_too_large",
          });
        }
        const form = await request.formData();
        const file = form.get("file");
        if (!(file instanceof File)) throw CrmError.validation('The "file" part is missing.');
        if (file.size > maxBytes) {
          throw new CrmError(`The file is over the limit of ${limits.maxFileSize}.`, {
            status: 413,
            code: "file_too_large",
          });
        }
        const model = String(form.get("model") ?? "clients");
        const job = await crm.imports.upload(actor, {
          model,
          fileName: file.name,
          content: await file.text(),
          size: file.size,
        });
        return json({ import: job }, 201);
      },
      openapi: {
        summary: "Upload a CSV",
        description: `Multipart: \`file\` (the CSV, UTF-8, comma or semicolon, up to ${limits.maxFileSize} and ${limits.maxRows} rows) and \`model\` (a slug, default \`clients\`). The file is parsed and counted, refused over the limits, and stored privately. The answer is a draft with the columns found and a first mapping guessed from the headers; nothing is imported until \`run\`.`,
        tags,
        requestBody: {
          required: true,
          content: {
            "multipart/form-data": {
              schema: {
                type: "object",
                required: ["file"],
                properties: {
                  file: { type: "string", format: "binary" },
                  model: { type: "string" },
                },
              },
            },
          },
        },
        responses: {
          "201": okJson({ type: "object", properties: { import: ref("Import") } }, "The draft."),
          "403": okJson(ref("Error"), "Needs `imports:create`."),
          "413": okJson(ref("Error"), "Over the size limit."),
          "422": okJson(ref("Error"), "Not a CSV, no data rows, or over the row limit."),
          "503": okJson(
            ref("Error"),
            "`imports_unavailable`: no file store or queue is configured.",
          ),
        },
      },
    },
    {
      method: "GET",
      path: "/imports/:id",
      source: "core",
      handler: async (context) => {
        const actor = requireActor(context.actor);
        const job = await crm.imports.get(actor, context.params.id ?? "");
        if (!job) throw CrmError.notFound("No such import.");
        return json({ import: job });
      },
      openapi: {
        summary: "One import",
        description: "Status, checkpoint and counts. Poll it while the import runs.",
        tags,
        parameters: [pathParam("id", "Import id.")],
        responses: {
          "200": okJson({ type: "object", properties: { import: ref("Import") } }, "The import."),
          "404": okJson(ref("Error"), "No such import."),
        },
      },
    },
    {
      method: "PATCH",
      path: "/imports/:id",
      source: "core",
      handler: async (context) => {
        const actor = requireActor(context.actor);
        const body = await readJsonObject(context.request);
        const job = await crm.imports.update(actor, context.params.id ?? "", {
          ...(body.mapping === undefined ? {} : { mapping: body.mapping as never }),
          ...(body.policy === undefined ? {} : { policy: body.policy as never }),
        });
        return json({ import: job });
      },
      openapi: {
        summary: "Set the mapping and the policy",
        description:
          'Drafts only. `mapping` is column header → field name or `external_id`; an unmapped column is ignored, and no field is created from a header. `policy` is `{ duplicates: "skip" }` — existing records are left alone — or `{ duplicates: "update", matchField, create?, emptyCells? }`: the record found by a unique field or `external_id` is overwritten in the mapped fields, `create: false` skips rows that match nothing instead of creating them, and `emptyCells: "clear"` empties a field whose cell is empty instead of keeping its value. Saving the mapping pins the model\'s current revision.',
        tags,
        parameters: [pathParam("id", "Import id.")],
        requestBody: jsonBody({
          type: "object",
          properties: {
            mapping: { type: "object", additionalProperties: { type: "string" } },
            policy: ref("ImportPolicy"),
          },
        }),
        responses: {
          ...writeResponses(
            { type: "object", properties: { import: ref("Import") } },
            "The draft.",
          ),
          "404": okJson(ref("Error"), "No such import."),
        },
      },
    },
    {
      method: "GET",
      path: "/imports/:id/preview",
      source: "core",
      handler: async (context) => {
        const actor = requireActor(context.actor);
        const limit = integer(context.query.get("limit"), "limit", 1, 500);
        const preview = await crm.imports.preview(
          actor,
          context.params.id ?? "",
          limit === undefined ? {} : { limit },
        );
        return json(preview);
      },
      openapi: {
        summary: "Preview the mapping",
        description:
          "The first rows read through the mapping and the fields' types, with the errors each would get. Writes nothing. Duplicates are found by the run, not here.",
        tags,
        parameters: [
          pathParam("id", "Import id."),
          queryParam("limit", "integer", "Rows, 1–500. Defaults to 25."),
        ],
        responses: {
          "200": okJson(ref("ImportPreview"), "The preview."),
          "404": okJson(ref("Error"), "No such import."),
          "410": okJson(ref("Error"), "`file_gone`: the file passed its retention."),
        },
      },
    },
    {
      method: "POST",
      path: "/imports/:id/run",
      source: "core",
      handler: async (context) => {
        const actor = requireActor(context.actor);
        return json({ import: await crm.imports.run(actor, context.params.id ?? "") });
      },
      openapi: {
        summary: "Run the import",
        description:
          "Queues the first batch. Refused with `schema_conflict` when the model changed since the mapping was saved, and with a validation error when a required field is not mapped. New records go to the pool without an owner.",
        tags,
        parameters: [pathParam("id", "Import id.")],
        responses: {
          "200": okJson({ type: "object", properties: { import: ref("Import") } }, "Queued."),
          "403": okJson(ref("Error"), "Needs `imports:update`."),
          "404": okJson(ref("Error"), "No such import."),
          "409": okJson(ref("Error"), "Already run, or `schema_conflict`."),
          "422": okJson(ref("Error"), "Nothing mapped, or a required field unmapped."),
        },
      },
    },
    {
      method: "POST",
      path: "/imports/:id/resume",
      source: "core",
      handler: async (context) => {
        const actor = requireActor(context.actor);
        return json({ import: await crm.imports.resume(actor, context.params.id ?? "") });
      },
      openapi: {
        summary: "Resume a failed or stalled import",
        description:
          "Queues the next batch from the checkpoint. Rows that already have a result are not processed again.",
        tags,
        parameters: [pathParam("id", "Import id.")],
        responses: {
          "200": okJson({ type: "object", properties: { import: ref("Import") } }, "Queued again."),
          "409": okJson(ref("Error"), "Not failed, and not stalled."),
          "410": okJson(ref("Error"), "`file_gone`."),
        },
      },
    },
    {
      method: "DELETE",
      path: "/imports/:id",
      source: "core",
      handler: async (context) => {
        const actor = requireActor(context.actor);
        await crm.imports.remove(actor, context.params.id ?? "");
        return noContent();
      },
      openapi: {
        summary: "Delete an import",
        description: "The file, the report and the row results go. The records it made stay.",
        tags,
        parameters: [pathParam("id", "Import id.")],
        responses: {
          "204": { description: "Gone." },
          "409": okJson(ref("Error"), "Still running."),
        },
      },
    },
    {
      method: "GET",
      path: "/imports/:id/rows",
      source: "core",
      handler: async (context) => {
        const actor = requireActor(context.actor);
        const status = context.query.get("status");
        if (status !== null && !["created", "updated", "skipped", "invalid"].includes(status)) {
          throw CrmError.validation('"status" has to be created, updated, skipped or invalid.');
        }
        const limit = integer(context.query.get("limit"), "limit", 1, 500);
        const offset = integer(context.query.get("offset"), "offset", 0, 1_000_000);
        const result = await crm.imports.rows(actor, context.params.id ?? "", {
          ...(status === null ? {} : { status: status as ImportRowStatus }),
          ...(limit === undefined ? {} : { limit }),
          ...(offset === undefined ? {} : { offset }),
        });
        return json(result);
      },
      openapi: {
        summary: "The row results",
        description:
          "One per CSV row processed so far, in file order, with the record each made or matched and the reason it was skipped or invalid.",
        tags,
        parameters: [
          pathParam("id", "Import id."),
          queryParam("status", "string", "One status.", {
            enum: ["created", "updated", "skipped", "invalid"],
          }),
          queryParam("limit", "integer", "Page size, 1–500. Defaults to 50."),
          queryParam("offset", "integer", "Rows to skip."),
        ],
        responses: {
          "200": okJson(
            {
              type: "object",
              properties: {
                rows: { type: "array", items: ref("ImportRow") },
                total: { type: "integer" },
              },
            },
            "The rows.",
          ),
          "404": okJson(ref("Error"), "No such import."),
        },
      },
    },
    {
      method: "GET",
      path: "/imports/:id/report",
      source: "core",
      handler: async (context) => {
        const actor = requireActor(context.actor);
        const id = context.params.id ?? "";
        const report = await crm.imports.report(actor, id);
        if (report === null)
          throw CrmError.notFound(
            "No report: the import has not finished, or the report passed its retention.",
          );
        return new Response(report, {
          status: 200,
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": `attachment; filename="import-${id}-report.csv"`,
            "cache-control": "no-store",
          },
        });
      },
      openapi: {
        summary: "Download the report",
        description:
          "CSV: row, status, record id, reason. Cells that a spreadsheet would run as a formula are neutralised. Administrators only; the raw file is never served.",
        tags,
        parameters: [pathParam("id", "Import id.")],
        responses: {
          "200": {
            description: "The report.",
            content: { "text/csv": { schema: { type: "string" } } },
          },
          "403": okJson(ref("Error"), "Needs `imports:read`."),
          "404": okJson(ref("Error"), "No such import, or no report yet."),
        },
      },
    },
  ];
}
