import { CrmError } from "../../errors";
import type { AllocationInput } from "../../types/allocations";
import type { CrmInstance } from "../../types/instance";
import type { JsonObject } from "../../types/json";
import type { RouteRecord } from "../../types/routes";
import { requireActor, requirePermission, requireSession } from "../guard";
import { integer } from "../params";
import { json, optionalString, optionalStringArray, readJsonObject } from "../respond";
import { jsonBody, okJson, pathParam, queryParam, ref } from "../spec";

/**
 * Allocation: exactly N clients to one salesperson, or none.
 *
 * Four routes. The preview counts and reserves nothing; the run is one
 * `batch()` on the engine's side and answers 201 with the batch, or 200
 * with the batch an earlier call with the same idempotency key made; the
 * history lists batches and opens one with the ids it moved; the sales
 * overview is the table the administrator reads.
 *
 * `requireSession` on the writes: a key never allocates, and the engine
 * says it again for the local API. A salesperson holds none of
 * the `allocations:*` permissions and gets a 403 before a row is read.
 */
export function allocationRoutes(crm: CrmInstance): RouteRecord[] {
  const tags = ["allocations"];
  const body = {
    type: "object",
    required: ["kind"],
    properties: {
      model: { type: "string", description: "A model's slug or id. Defaults to `clients`." },
      kind: { type: "string", enum: ["assign", "reassign", "release"] },
      to: {
        type: "string",
        description: "The recipient's user id. Required for assign and reassign.",
      },
      from: {
        type: "string",
        description: "The current owner's user id. Required for reassign and release.",
      },
      count: {
        type: "integer",
        minimum: 1,
        maximum: 1000,
        description: "How many, from the whole scope in `created_at, id` order.",
      },
      ids: {
        type: "array",
        items: { type: "string" },
        maxItems: 1000,
        description:
          "Or exactly these records. Every one has to be eligible, or nothing is changed.",
      },
      scope: {
        type: "object",
        description:
          "The table's query: `search`, `filter`, `import`, `view`. Never `owner` or `archived` — the kind decides those.",
        properties: {
          search: { type: "string" },
          filter: { type: "array" },
          import: { type: "string" },
          view: { type: "string" },
        },
      },
      idempotencyKey: { type: "string", maxLength: 200 },
    },
  };

  return [
    {
      method: "POST",
      path: "/allocations/preview",
      source: "core",
      handler: async (context) => {
        const actor = requireSession(requirePermission(context.actor, "allocations:create"));
        const input = allocationInput(await readJsonObject(context.request));
        return json(await crm.allocations.preview(actor, input));
      },
      openapi: {
        summary: "Count what an allocation would move",
        description:
          "How many records are eligible in the scope right now — in the pool for `assign`, `from`'s for `reassign` and `release` — with the recipient and the limit. Reserves nothing: the commit checks again, in the statement that changes the rows.",
        tags,
        requestBody: jsonBody(body),
        responses: {
          "200": okJson(ref("AllocationPreview"), "The count."),
          "403": okJson(ref("Error"), "Needs `allocations:create` and a session."),
          "422": okJson(ref("Error"), "The request is not a valid allocation."),
        },
      },
    },
    {
      method: "POST",
      path: "/allocations",
      source: "core",
      handler: async (context) => {
        const actor = requireSession(requirePermission(context.actor, "allocations:create"));
        const raw = await readJsonObject(context.request);
        // The header is the conventional place; the body field is for a
        // client that builds one object. Either, never both.
        const header = context.request.headers.get("idempotency-key");
        if (header !== null && raw.idempotencyKey !== undefined && raw.idempotencyKey !== header) {
          throw CrmError.validation(
            "The Idempotency-Key header and `idempotencyKey` in the body disagree.",
          );
        }
        const input = allocationInput({
          ...raw,
          ...(header === null ? {} : { idempotencyKey: header }),
        });
        const result = await crm.allocations.run(actor, input);
        return json(result, result.replayed ? 200 : 201);
      },
      openapi: {
        summary: "Allocate, reassign or release clients",
        description:
          "Exactly `count` records from the scope (oldest first), or exactly the `ids` named — or nothing. One batch on the database: the owner change, the batch, its items, a timeline line and an outbox event per record (`client.assigned`, `client.reassigned`, `client.unassigned`) and the audit line commit together or not at all. Fewer eligible than asked is a 409 `allocation_short` with `details.available`, and nothing changed. The same `idempotencyKey` (or `Idempotency-Key` header) with the same request answers the first batch with 200 and `replayed: true`; with a different request it is a 409 `idempotency_conflict`.",
        tags,
        requestBody: jsonBody(body),
        responses: {
          "201": okJson(ref("AllocationResult"), "The batch, written."),
          "200": okJson(ref("AllocationResult"), "The batch an earlier call with this key made."),
          "403": okJson(ref("Error"), "Needs `allocations:create` and a session."),
          "409": okJson(
            ref("Error"),
            "`allocation_short`: fewer eligible than asked; `recipient_inactive`; `idempotency_conflict`; `model_archived`.",
          ),
          "422": okJson(ref("Error"), "The request is not a valid allocation."),
        },
      },
    },
    {
      method: "GET",
      path: "/allocations",
      source: "core",
      handler: async (context) => {
        const actor = requirePermission(context.actor, "allocations:read");
        const model = context.query.get("model");
        const user = context.query.get("user");
        const record = context.query.get("record");
        const limit = integer(context.query.get("limit"), "limit", 1, 200);
        const offset = integer(context.query.get("offset"), "offset", 0, 1_000_000);
        const result = await crm.allocations.list(actor, {
          ...(model ? { model } : {}),
          ...(user ? { user } : {}),
          ...(record ? { record } : {}),
          ...(limit === undefined ? {} : { limit }),
          ...(offset === undefined ? {} : { offset }),
        });
        return json(result);
      },
      openapi: {
        summary: "The allocation history",
        description:
          "Batches, newest first: who, when, from what scope, to whom, how many. `user` narrows to batches to or from one person; `record` to the batches that moved one record.",
        tags,
        parameters: [
          queryParam("model", "string", "A model's slug or id."),
          queryParam("user", "string", "A user id."),
          queryParam("record", "string", "A record id."),
          queryParam("limit", "integer", "Page size, 1–200. Defaults to 50."),
          queryParam("offset", "integer", "Rows to skip."),
        ],
        responses: {
          "200": okJson(
            {
              type: "object",
              properties: {
                batches: { type: "array", items: ref("AllocationBatch") },
                total: { type: "integer" },
              },
            },
            "The batches.",
          ),
          "403": okJson(ref("Error"), "Needs `allocations:read`."),
        },
      },
    },
    {
      method: "GET",
      path: "/allocations/:id",
      source: "core",
      handler: async (context) => {
        const actor = requirePermission(context.actor, "allocations:read");
        const batch = await crm.allocations.get(actor, context.params.id ?? "");
        if (!batch) throw CrmError.notFound("No such batch.");
        return json({ batch });
      },
      openapi: {
        summary: "One batch, with the records it moved",
        tags,
        parameters: [pathParam("id", "Batch id.")],
        responses: {
          "200": okJson(
            { type: "object", properties: { batch: ref("AllocationBatch") } },
            "The batch and its items.",
          ),
          "403": okJson(ref("Error"), "Needs `allocations:read`."),
          "404": okJson(ref("Error"), "No such batch."),
        },
      },
    },
    {
      method: "GET",
      path: "/sales",
      source: "core",
      handler: async (context) => {
        const actor = requireActor(context.actor);
        return json(await crm.sales.overview(actor));
      },
      openapi: {
        summary: "The sales overview",
        description:
          "One row per salesperson — allocated, in contact, registered, paying, due for contact, last activity — counted by the database over the active clients. An administrator gets everybody and the pool; a salesperson gets their own row and `pool: null`.",
        tags: ["sales"],
        responses: {
          "200": okJson(ref("SalesOverview"), "The team and the pool."),
          "403": okJson(ref("Error"), "Needs `sales:read`."),
        },
      },
    },
  ];
}

/** The body, as the engine's input. Shapes only; the engine judges the values. */
function allocationInput(body: JsonObject): AllocationInput {
  const input: AllocationInput = { kind: String(body.kind ?? "") as AllocationInput["kind"] };
  const model = optionalString(body, "model");
  if (model !== undefined) input.model = model;
  if (body.to !== undefined && body.to !== null) input.to = String(body.to);
  if (body.from !== undefined && body.from !== null) input.from = String(body.from);
  if (body.count !== undefined && body.count !== null) {
    input.count = typeof body.count === "number" ? body.count : Number.NaN;
  }
  const ids = optionalStringArray(body, "ids");
  if (ids !== undefined) input.ids = ids;
  if (body.scope !== undefined && body.scope !== null) {
    input.scope = body.scope as AllocationInput["scope"];
  }
  const key = optionalString(body, "idempotencyKey");
  if (key !== undefined) input.idempotencyKey = key;
  return input;
}
