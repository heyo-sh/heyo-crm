import { CrmError } from "../../errors";
import { clientsSlug } from "../../models/clients";
import type { CrmInstance } from "../../types/instance";
import type { JsonObject, JsonValue } from "../../types/json";
import type { ModelDefinition } from "../../types/models";
import type { BulkInput, RecordFilter, RecordListOptions, RecordSource } from "../../types/records";
import type { RouteContext, RouteRecord } from "../../types/routes";
import { requireActor, requestSource } from "../guard";
import { boolean, integer } from "../params";
import { json, noContent, optionalStringArray, readJsonObject, requireData } from "../respond";
import {
  jsonBody,
  okJson,
  pathParam,
  queryParam,
  readResponses,
  ref,
  writeResponses,
} from "../spec";

/**
 * Records, twice: `/clients/…` for the built-in model and
 * `/records/:slug/…` for every model the administrator defines.
 *
 * Both are the same seven handlers over the same engine; the built-in
 * model has a word of its own because the API for the SaaS speaks about
 * clients and nothing else, and because `clients:*` permissions are
 * the ones an API key's scopes name. A user model named "users" or
 * "webhooks" lives under `/records/users` and can never shadow a route the
 * engine answers itself — the namespace is the collision check the CMS
 * does at start-up for its code-defined collections.
 *
 * Who may do what is not decided here. The engine applies the permission
 * and the row-level rule, so a salesperson asking for a colleague's record
 * by id gets the same 404 a made-up id gets.
 */
export function recordRoutes(crm: CrmInstance): RouteRecord[] {
  return [
    ...mount(crm, "/clients", "clients", () => crm.models.get(clientsSlug)),
    ...mount(crm, "/records/:slug", "records", (context) =>
      crm.models.get(context.params.slug ?? ""),
    ),
  ];
}

type Resolve = (context: RouteContext) => Promise<ModelDefinition | null>;

function mount(crm: CrmInstance, base: string, tag: string, resolve: Resolve): RouteRecord[] {
  const tags = [tag];
  const named = base === "/clients";
  const params = named ? [] : [pathParam("slug", "The model's slug.")];

  const model = async (context: RouteContext): Promise<ModelDefinition> => {
    requireActor(context.actor);
    const found = await resolve(context);
    // An archived model is still readable — its records are not gone —
    // and its writes are refused by the engine with a sentence.
    if (!found) throw CrmError.notFound("No such model.");
    return found;
  };

  const writeOptions = (context: RouteContext) => ({ source: sourceOf(context) });

  return [
    {
      method: "GET",
      path: base,
      source: "core",
      handler: async (context) => {
        const actor = requireActor(context.actor);
        const definition = await model(context);
        const page = await crm.records.list(actor, definition, listOptions(context));
        return json(page);
      },
      openapi: {
        summary: named ? "The clients" : "The records of a model",
        description:
          "One page, filtered and sorted by the engine, never by the browser. A salesperson's page is their own records only, and so is the count. `filter` is a JSON array of `{ field, op, value }` with op one of eq, ne, gt, gte, lt, lte, in, nin, like, contains, exists; values are read by the field's type.",
        tags,
        parameters: [
          ...params,
          queryParam("search", "string", "Matches text fields and the external id."),
          queryParam(
            "filter",
            "string",
            'JSON: `[{ "field": "status", "op": "eq", "value": "new" }]`.',
          ),
          queryParam("owner", "string", "`me`, `none`, or a user id."),
          queryParam(
            "archived",
            "string",
            "`exclude` (default), `only` or `all`. Administrators only.",
            { enum: ["exclude", "only", "all"] },
          ),
          ...(named
            ? [
                queryParam(
                  "view",
                  "string",
                  "A saved view: `to-contact` (next contact today or overdue) or `registered` (lifecycle moved in the last 7 days).",
                  { enum: ["to-contact", "registered"] },
                ),
              ]
            : []),
          queryParam(
            "import",
            "string",
            "The records one CSV import created or updated, by its id. Administrators only.",
          ),
          queryParam(
            "batch",
            "string",
            "The records an allocation batch moved, by its id. Administrators only.",
          ),
          queryParam("ids", "string", "JSON array or comma-separated ids; at most 200."),
          queryParam(
            "sort",
            "string",
            "A field name or system column; `-` for descending. Defaults to `-updated_at`.",
          ),
          queryParam("limit", "integer", "Page size, 1–200. Defaults to 25."),
          queryParam("offset", "integer", "Rows to skip."),
          queryParam("count", "boolean", "Also return the total."),
        ],
        responses: {
          "200": okJson(ref("RecordPage"), "The page."),
          "403": okJson(ref("Error"), "The caller may not read this model."),
          "404": okJson(ref("Error"), "No such model."),
          "422": okJson(ref("Error"), "A filter or sort names a field the model does not have."),
        },
      },
    },
    {
      method: "POST",
      path: base,
      source: "core",
      handler: async (context) => {
        const actor = requireActor(context.actor);
        const definition = await model(context);
        const body = await readJsonObject(context.request);
        const record = await crm.records.create(
          actor,
          definition,
          {
            data: requireData(body),
            ...(body.owner_id === undefined
              ? {}
              : { ownerId: nullableString(body.owner_id, "owner_id") }),
            ...(body.external_id === undefined
              ? {}
              : { externalId: nullableString(body.external_id, "external_id") }),
            ...(body.schemaRevision === undefined
              ? {}
              : { schemaRevision: Number(body.schemaRevision) }),
          },
          writeOptions(context),
        );
        return json(record, 201);
      },
      openapi: {
        summary: named ? "Create a client" : "Create a record",
        description:
          "`data` holds the model's fields. A salesperson's record is theirs whatever `owner_id` says — a different value is refused. An administrator may name an active user as owner (`owner_id`, beside `data` or in it, by id or email) — which allocates the new record, with its batch, history line and `client.assigned` webhook; otherwise the record is in the pool. `external_id` is the SaaS's and is set by an API key, not from a session. `schemaRevision` is refused when the model changed since the form was loaded.",
        tags,
        parameters: params,
        requestBody: jsonBody(recordBody(true)),
        responses: {
          ...writeResponses(ref("Record"), "The record.", 201),
          "404": okJson(ref("Error"), "No such model."),
        },
      },
    },
    {
      method: "POST",
      path: `${base}/bulk`,
      source: "core",
      handler: async (context) => {
        const actor = requireActor(context.actor);
        const definition = await model(context);
        const body = await readJsonObject(context.request);
        const input: BulkInput = { action: String(body.action ?? "") as BulkInput["action"] };
        const ids = optionalStringArray(body, "ids");
        if (ids !== undefined) input.ids = ids;
        if (body.all !== undefined) {
          if (typeof body.all !== "object" || body.all === null || Array.isArray(body.all)) {
            throw CrmError.validation('"all" has to be an object of list query parameters.');
          }
          input.all = allOptions(body.all as JsonObject, named);
        }
        if (body.data !== undefined) {
          if (input.action !== "update")
            throw CrmError.validation('"data" belongs to the update action only.');
          input.data = requireData(body);
        }
        return json(await crm.records.bulk(actor, definition, input, writeOptions(context)));
      },
      openapi: {
        summary: named
          ? "Archive, restore or change many clients at once"
          : "Archive, restore or change many records at once",
        description:
          "`action` is archive, restore or update. `update` sets the fields in `data` on every record in the scope, read as a record's own `PATCH` reads them: a record that already has every value is skipped, a unique field cannot be given one value on many records, and the model's owner field moves the records as allocations — one batch per previous owner, an administrator's session only. At most 100 records change per update call. The scope is `ids` — every one has to be a record the caller may see, or nothing is written — or `all`, the same parameters a list takes (`search`, `filter`, `owner`, `archived`, `view`, `import`, `batch`), run against the whole result rather than a page. At most 1000 records change per call; `remaining` says how many more the same call would reach. One batch: the rows, a timeline line and an event per record, and the audit line, or none of it.",
        tags,
        parameters: params,
        requestBody: jsonBody({
          type: "object",
          required: ["action"],
          properties: {
            action: { type: "string", enum: ["archive", "restore", "update"] },
            data: {
              type: "object",
              additionalProperties: true,
              description: "`update` only: field name → the value every record is set to.",
            },
            ids: { type: "array", items: { type: "string" }, maxItems: 1000 },
            all: {
              type: "object",
              properties: {
                search: { type: "string" },
                filter: { type: "array" },
                owner: { type: "string" },
                archived: { type: "string" },
                view: { type: "string" },
                import: { type: "string" },
                batch: { type: "string" },
              },
            },
          },
        }),
        responses: {
          "200": okJson(ref("BulkResult"), "How many changed and how many are left."),
          "403": okJson(ref("Error"), "The caller may not do this to these records."),
          "404": okJson(
            ref("Error"),
            "An id that does not exist or is not the caller's. Nothing was changed.",
          ),
          "409": okJson(
            ref("Error"),
            "A record in the scope changed, or changed owner, while the change ran. Nothing was changed.",
          ),
          "422": okJson(ref("Error"), "No scope, too many ids, or a value the model refuses."),
        },
      },
    },
    {
      method: "GET",
      path: `${base}/:id`,
      source: "core",
      handler: async (context) => {
        const actor = requireActor(context.actor);
        const definition = await model(context);
        const found = await crm.records.get(actor, definition, context.params.id ?? "");
        if (!found) throw CrmError.notFound("No such record.");
        return json({ ...found.record, related: found.related as unknown as JsonValue });
      },
      openapi: {
        summary: named ? "One client" : "One record",
        description:
          'A record the caller may not see answers exactly like one that does not exist. `related` resolves the titles of relation targets the caller may read, and the names of the team members the record\'s team member fields hold (`model: "users"`).',
        tags,
        parameters: [...params, pathParam("id", "Record id.")],
        responses: readResponses(ref("Record"), "The record."),
      },
    },
    {
      method: "GET",
      path: `${base}/:id/timeline`,
      source: "core",
      handler: async (context) => {
        const actor = requireActor(context.actor);
        const definition = await model(context);
        const limit = integer(context.query.get("limit"), "limit", 1, 500);
        const entries = await crm.records.timeline(
          actor,
          definition,
          context.params.id ?? "",
          limit === undefined ? {} : { limit },
        );
        if (entries === null) throw CrmError.notFound("No such record.");
        return json({ entries });
      },
      openapi: {
        summary: named ? "A client's timeline" : "A record's timeline",
        description:
          "What happened to the record, newest first: created, imported, fields changed (with before and after for choices, dates, numbers and switches), archived, restored, allocated, and the events the SaaS sent. Under the same rule as the record: not yours is a 404.",
        tags,
        parameters: [
          ...params,
          pathParam("id", "Record id."),
          queryParam("limit", "integer", "Entries, 1–500. Defaults to 100."),
        ],
        responses: {
          "200": okJson(
            {
              type: "object",
              properties: { entries: { type: "array", items: ref("TimelineEntry") } },
            },
            "The entries.",
          ),
          "404": okJson(ref("Error"), "No such record, or none the caller may see."),
        },
      },
    },
    {
      method: "PATCH",
      path: `${base}/:id`,
      source: "core",
      handler: async (context) => {
        const actor = requireActor(context.actor);
        const definition = await model(context);
        const body = await readJsonObject(context.request);
        // Named, not ignored: a body that carries the lifecycle was written
        // by somebody who expected it to do something, and a 200 that
        // quietly dropped it would teach them it did. The lifecycle moves
        // by events, and says so. The owner is the model's owner field: in
        // `data` like any other, or beside it as `owner_id`, which is the
        // same thing said the way a create says it.
        if ("lifecycle" in body)
          throw CrmError.validation(
            '"lifecycle" is moved by events from the SaaS, never by hand.',
            { fields: { lifecycle: "is moved by events only" } },
          );
        const data = body.data === undefined ? {} : requireData(body);
        if ("owner_id" in body) {
          if ("owner_id" in data && data.owner_id !== body.owner_id)
            throw CrmError.validation('"owner_id" is given twice, with two different values.', {
              fields: { owner_id: "is given twice" },
            });
          data.owner_id = nullableString(body.owner_id, "owner_id");
        }
        const record = await crm.records.update(
          actor,
          definition,
          context.params.id ?? "",
          {
            data,
            ...(body.external_id === undefined
              ? {}
              : { externalId: nullableString(body.external_id, "external_id") }),
            ...(body.version === undefined ? {} : { version: Number(body.version) }),
            ...(body.schemaRevision === undefined
              ? {}
              : { schemaRevision: Number(body.schemaRevision) }),
          },
          writeOptions(context),
        );
        return json(record);
      },
      openapi: {
        summary: named ? "Change a client" : "Change a record",
        description:
          "Only the fields in `data` change. `version` is the one the record was loaded with; a save over a newer version is refused with `version_conflict`, and the whole write — values, relations, event — is one batch, so nothing is half-applied. The owner is the model's owner field (`owner_id`, in `data` or beside it): an administrator's session may change it, and the change is an allocation of this one record — a batch in the history, a timeline line and a `client.assigned`, `.reassigned` or `.unassigned` webhook — committed with the rest of the save. Anybody else is refused with 403.",
        tags,
        parameters: [...params, pathParam("id", "Record id.")],
        requestBody: jsonBody(recordBody(false)),
        responses: {
          ...writeResponses(ref("Record"), "The record, as it is now."),
          "404": okJson(ref("Error"), "No such record, or none the caller may see."),
        },
      },
    },
    {
      method: "DELETE",
      path: `${base}/:id`,
      source: "core",
      handler: async (context) => {
        const actor = requireActor(context.actor);
        const definition = await model(context);
        await crm.records.remove(actor, definition, context.params.id ?? "", writeOptions(context));
        return noContent();
      },
      openapi: {
        summary: named
          ? "Delete an archived client for good"
          : "Delete an archived record for good",
        description:
          "Removes the record with its personal data, its typed values and its links. Archived records only; a record other records still link to is refused until those links go.",
        tags,
        parameters: [...params, pathParam("id", "Record id.")],
        responses: {
          "204": { description: "Gone." },
          "403": okJson(ref("Error"), "Needs the delete permission."),
          "404": okJson(ref("Error"), "No such record."),
          "409": okJson(ref("Error"), "Not archived, or still a relation target."),
        },
      },
    },
    {
      method: "POST",
      path: `${base}/:id/archive`,
      source: "core",
      handler: async (context) => {
        const actor = requireActor(context.actor);
        const definition = await model(context);
        return json(
          await crm.records.archive(
            actor,
            definition,
            context.params.id ?? "",
            writeOptions(context),
          ),
        );
      },
      openapi: {
        summary: named ? "Archive a client" : "Archive a record",
        description:
          "Out of every table, the pool and event matching until restored. Administrative.",
        tags,
        parameters: [...params, pathParam("id", "Record id.")],
        responses: {
          "200": okJson(ref("Record"), "The record, archived."),
          "403": okJson(ref("Error"), "Needs the archive permission."),
          "404": okJson(ref("Error"), "No such record."),
        },
      },
    },
    {
      method: "POST",
      path: `${base}/:id/restore`,
      source: "core",
      handler: async (context) => {
        const actor = requireActor(context.actor);
        const definition = await model(context);
        return json(
          await crm.records.restore(
            actor,
            definition,
            context.params.id ?? "",
            writeOptions(context),
          ),
        );
      },
      openapi: {
        summary: named ? "Restore an archived client" : "Restore an archived record",
        tags,
        parameters: [...params, pathParam("id", "Record id.")],
        responses: {
          "200": okJson(ref("Record"), "The record, back."),
          "403": okJson(ref("Error"), "Needs the archive permission."),
          "404": okJson(ref("Error"), "No such record."),
        },
      },
    },
  ];
}

// ---------------------------------------------------------------------------
// Query string
// ---------------------------------------------------------------------------

function listOptions(context: RouteContext): RecordListOptions {
  const query = context.query;
  const options: RecordListOptions = scopeOptions((name) => query.get(name));

  const ids = query.get("ids");
  if (ids !== null && ids.trim().length > 0) options.ids = parseIds(ids);

  const sort = query.get("sort");
  if (sort !== null && sort.trim().length > 0) options.sort = sort;

  const limit = integer(query.get("limit"), "limit", 1, 200);
  if (limit !== undefined) options.limit = limit;
  const offset = integer(query.get("offset"), "offset", 0, 1_000_000);
  if (offset !== undefined) options.offset = offset;
  const count = boolean(query.get("count"), "count");
  if (count !== undefined) options.count = count;

  return options;
}

/**
 * The parameters that select rows — shared by the list (from the query
 * string) and the bulk call (from `all` in its body), so "everything that
 * matches" means exactly what the table showed.
 */
function scopeOptions(read: (name: string) => string | null): RecordListOptions {
  const options: RecordListOptions = {};

  const search = read("search");
  if (search !== null && search.trim().length > 0) options.search = search;

  const filter = read("filter");
  if (filter !== null && filter.trim().length > 0) options.filter = parseFilter(filter);

  const owner = read("owner");
  if (owner !== null && owner.trim().length > 0) options.owner = owner.trim();

  const archived = read("archived");
  if (archived !== null) {
    if (!["exclude", "only", "all"].includes(archived)) {
      throw CrmError.validation('"archived" has to be exclude, only or all.');
    }
    options.archived = archived as RecordListOptions["archived"];
  }

  const view = read("view");
  if (view !== null) {
    if (view !== "to-contact" && view !== "registered") {
      throw CrmError.validation('"view" has to be to-contact or registered.');
    }
    options.view = view;
  }

  const source = read("import");
  if (source !== null && source.trim().length > 0) options.import = source.trim();

  const batch = read("batch");
  if (batch !== null && batch.trim().length > 0) options.batch = batch.trim();

  return options;
}

/** `all` in a bulk body: the same parameters, as JSON values. */
function allOptions(body: JsonObject, named: boolean): BulkInput["all"] {
  const read = (name: string): string | null => {
    const value = body[name];
    if (value === undefined || value === null) return null;
    if (name === "filter") return typeof value === "string" ? value : JSON.stringify(value);
    return String(value);
  };
  const options = scopeOptions(read);
  if (options.view !== undefined && !named)
    throw CrmError.validation('"view" applies to clients only.');
  return options;
}

function parseFilter(raw: string | unknown[]): RecordFilter[] {
  let parsed: unknown;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw CrmError.validation('"filter" has to be a JSON array of { field, op, value }.');
    }
  } else {
    parsed = raw;
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  if (list.length > 20) throw CrmError.validation('"filter" cannot carry more than 20 conditions.');
  return list.map((entry) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw CrmError.validation('"filter" entries have to be objects.');
    }
    const condition = entry as JsonObject;
    if (typeof condition.field !== "string" || typeof condition.op !== "string") {
      throw CrmError.validation('"filter" entries need a "field" and an "op".');
    }
    return {
      field: condition.field,
      op: condition.op as RecordFilter["op"],
      value: condition.value as JsonValue,
    };
  });
}

function parseIds(raw: string): string[] {
  const trimmed = raw.trim();
  let list: unknown;
  if (trimmed.startsWith("[")) {
    try {
      list = JSON.parse(trimmed);
    } catch {
      throw CrmError.validation('"ids" has to be a JSON array or a comma-separated list.');
    }
  } else {
    list = trimmed
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean);
  }
  if (!Array.isArray(list) || !list.every((id) => typeof id === "string")) {
    throw CrmError.validation('"ids" has to be a list of record ids.');
  }
  if (list.length > 200) throw CrmError.validation('"ids" cannot list more than 200 ids.');
  return list as string[];
}

function nullableString(value: unknown, key: string): string | null {
  if (value === null) return null;
  if (typeof value !== "string") throw CrmError.validation(`"${key}" has to be a string or null.`);
  return value;
}

/** Where the record came from, for the row and the event. */
function sourceOf(context: RouteContext): RecordSource {
  if (context.actor?.source === "api-key") return "api";
  return requestSource(context.request) === "admin" ? "panel" : "api";
}

function recordBody(create: boolean): JsonObject {
  return {
    type: "object",
    required: create ? ["data"] : [],
    properties: {
      data: { type: "object", description: "The model's fields by name." },
      owner_id: {
        type: ["string", "null"],
        description:
          "The owner field, by user id or email. Administrators only; `null` is the pool.",
      },
      external_id: { type: ["string", "null"], description: "API keys only." },
      ...(create
        ? {}
        : { version: { type: "integer", description: "The version the record was loaded with." } }),
      schemaRevision: {
        type: "integer",
        description: "The model revision the form was built from.",
      },
    },
  };
}
