import { parseByteSize, parseDuration } from "../../duration";
import { CrmError } from "../../errors";
import type { CrmInstance } from "../../types/instance";
import type { SaasEventInput } from "../../types/integration";
import type { JsonObject } from "../../types/json";
import type { RouteMiddleware, RouteRecord } from "../../types/routes";
import { requireActor, requirePermission } from "../guard";
import { json, readJsonObject } from "../respond";
import { jsonBody, okJson, pathParam, queryParam, ref } from "../spec";

/**
 * `/v1/*`: the API the SaaS is written against.
 *
 * Three resources and nothing the panel has. The SaaS *tells* the CRM
 * what a client did (`POST /v1/events`), *reads* who looks after a client
 * (`GET /v1/clients/…`) and *keeps the contact details current*
 * (`PUT /v1/clients/:external_id`). Everything is addressed by the SaaS's
 * own id or by email, because the SaaS does not know the CRM's ids and
 * should not have to. A session may call these too — the panel's
 * integration test does — and gets exactly what a key with the same
 * permissions would.
 *
 * Two things wrap every route here and nothing else in the engine: a
 * ceiling on the body (`integration.maxBodySize`) read before the body
 * is parsed, and a rate limit per caller (`integration.rateLimit`). The
 * limit is counted in this isolate — a Worker has no shared memory — so it
 * is a ceiling on one isolate's traffic, not a global quota, and the
 * configuration says as much. Every call is logged as one line without
 * the payload: the key's id, the route, the status.
 */
export function saasRoutes(crm: CrmInstance): RouteRecord[] {
  const tags = ["saas"];
  const guard = [bodyLimit(crm), rateLimit(crm), callLog()];

  return [
    {
      method: "POST",
      path: "/v1/events",
      source: "core",
      middleware: guard,
      handler: async (context) => {
        const actor = requirePermission(context.actor, "events:write");
        const body = await readJsonObject(context.request);
        const result = await crm.events.ingest(actor, body as unknown as SaasEventInput);
        // 202 for a new event, 200 for the same id again: the body is the
        // same answer either way, which is what makes a retry safe.
        return json(result, result.replayed ? 200 : 202);
      },
      openapi: {
        summary: "Report what a client did",
        description:
          "`id` is the SaaS's own id for the event and is unique per key: the same id again answers the first result with 200 and `replayed: true`, and writes nothing. `registered`, `activated`, `subscribed` and `churned` move the client's lifecycle to the state of the newest such event *by `occurred_at`*, so delivery out of order never moves it backwards; any other type is a line on the client's timeline. The client is matched by `external_id`, then by email (which pins the external id to it); no match creates a client in the pool when `integration.createClientsFromEvents` allows, otherwise the event waits in Unmatched. An event whose id and email name two different clients, or whose only match is archived, waits in Unmatched too — nothing is merged on its own.",
        tags,
        requestBody: jsonBody({
          type: "object",
          required: ["id", "type", "occurred_at", "client"],
          properties: {
            id: { type: "string", maxLength: 200, description: "Stable: `signup:42`." },
            type: {
              type: "string",
              maxLength: 64,
              description: "`registered`, `activated`, `subscribed`, `churned`, or your own.",
            },
            occurred_at: { type: "string", format: "date-time" },
            client: {
              type: "object",
              properties: {
                external_id: { type: ["string", "null"] },
                email: { type: ["string", "null"], format: "email" },
              },
              description: "At least one of the two.",
            },
            data: {
              type: "object",
              description: "Up to 16 KB; kept with the event, never read by the engine.",
            },
          },
        }),
        responses: {
          "202": okJson(ref("EventIngestResult"), "Accepted and applied, or waiting in Unmatched."),
          "200": okJson(ref("EventIngestResult"), "The same event id again: the earlier answer."),
          "403": okJson(ref("Error"), "Needs `events:write`."),
          "413": okJson(ref("Error"), "The body is larger than `integration.maxBodySize`."),
          "422": okJson(
            ref("Error"),
            "A part of the event is missing or not valid; `details.fields` names it.",
          ),
          "429": okJson(ref("Error"), "Over the rate limit; `Retry-After` says when."),
        },
      },
    },
    {
      method: "GET",
      path: "/v1/clients",
      source: "core",
      middleware: guard,
      handler: async (context) => {
        const actor = requirePermission(context.actor, "clients:read");
        const email = context.query.get("email");
        if (email === null || email.trim().length === 0) {
          throw CrmError.validation('"email" is required: GET /v1/clients?email=…');
        }
        const client = await crm.events.lookup(actor, { email });
        if (!client) throw CrmError.notFound("No active client has this email.");
        return json(client);
      },
      openapi: {
        summary: "A client by email",
        description:
          "The client with this address, after `trim + lowercase`: the allowed fields, `lifecycle`, the salesperson's `status` and `owner` — `null` for a client in the pool. Archived clients are not found. What the SaaS shows as “Your account manager: Anna”.",
        tags,
        parameters: [queryParam("email", "string", "The address to look up.")],
        responses: {
          "200": okJson(ref("SaasClient"), "The client."),
          "403": okJson(ref("Error"), "Needs `clients:read`."),
          "404": okJson(ref("Error"), "No active client has this email."),
        },
      },
    },
    {
      method: "GET",
      path: "/v1/clients/:external_id",
      source: "core",
      middleware: guard,
      handler: async (context) => {
        const actor = requirePermission(context.actor, "clients:read");
        const client = await crm.events.lookup(actor, {
          externalId: context.params.external_id ?? "",
        });
        if (!client) throw CrmError.notFound("No active client has this external id.");
        return json(client);
      },
      openapi: {
        summary: "A client by its id in the SaaS",
        tags,
        parameters: [pathParam("external_id", "The SaaS's id for the client.")],
        responses: {
          "200": okJson(ref("SaasClient"), "The client."),
          "403": okJson(ref("Error"), "Needs `clients:read`."),
          "404": okJson(ref("Error"), "No active client has this external id."),
        },
      },
    },
    {
      method: "PUT",
      path: "/v1/clients/:external_id",
      source: "core",
      middleware: guard,
      handler: async (context) => {
        // The engine checks `clients:create` or `clients:update` as the
        // case turns out; `clients:write` grants both.
        const actor = requireActor(context.actor);
        const body = await readJsonObject(context.request);
        const result = await crm.events.upsert(
          actor,
          context.params.external_id ?? "",
          body as JsonObject,
        );
        return json(result.client, result.created ? 201 : 200);
      },
      openapi: {
        summary: "Create or update a client by its id in the SaaS",
        description:
          "The body holds the fields `integration.apiFields` allows (by default `name`, `email`, `phone`, `company`), flat. A new client lands in the pool with no owner; an existing one keeps its owner, `status` and notes whatever the body says — a key that names them is refused with 422 and `details.fields`, never silently ignored. An archived client answers 409.",
        tags,
        parameters: [pathParam("external_id", "The SaaS's id for the client.")],
        requestBody: jsonBody({
          type: "object",
          description: "The allowed fields by name.",
          properties: {
            name: { type: "string" },
            email: { type: ["string", "null"], format: "email" },
            phone: { type: ["string", "null"] },
            company: { type: ["string", "null"] },
          },
        }),
        responses: {
          "200": okJson(ref("SaasClient"), "The client, updated."),
          "201": okJson(ref("SaasClient"), "The client, created in the pool."),
          "403": okJson(ref("Error"), "Needs `clients:write`."),
          "409": okJson(
            ref("Error"),
            "The client is archived, or the email belongs to another client.",
          ),
          "422": okJson(
            ref("Error"),
            "A field the API may not write, or a value the field refuses.",
          ),
        },
      },
    },
  ];
}

// ---------------------------------------------------------------------------
// The wrappers
// ---------------------------------------------------------------------------

/**
 * The body's ceiling, from `content-length` when the client sent one, and
 * from the bytes themselves when it did not. Read into memory once and
 * handed on as a new request, so the handler reads what was measured.
 */
function bodyLimit(crm: CrmInstance): RouteMiddleware {
  const max = parseByteSize(crm._config.integration.maxBodySize, "integration.maxBodySize");
  const refuse = () =>
    new CrmError(`The request body cannot be larger than ${crm._config.integration.maxBodySize}.`, {
      status: 413,
      code: "body_too_large",
    });
  return async (context, next) => {
    if (["GET", "HEAD", "OPTIONS"].includes(context.request.method)) return next();
    const declared = Number(context.request.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > max) throw refuse();
    const bytes = new Uint8Array(await context.request.arrayBuffer());
    if (bytes.byteLength > max) throw refuse();
    (context as { request: Request }).request = new Request(context.request, {
      body: bytes,
      method: context.request.method,
      headers: context.request.headers,
    });
    return next();
  };
}

/**
 * A fixed window per caller, in this isolate's memory.
 *
 * Deliberately simple: the question it answers is "is one key misbehaving
 * right now", and a Map of counters answers it with no round trip. The
 * window and the ceiling are configuration; the count is per isolate,
 * which the configuration's own comment says. Entries are dropped when
 * their window has passed, so the Map holds at most one entry per key
 * that called inside the last window.
 */
function rateLimit(crm: CrmInstance): RouteMiddleware {
  const { requests, window } = crm._config.integration.rateLimit;
  const windowMs = parseDuration(window, "integration.rateLimit.window");
  const windows = new Map<string, { startedAt: number; count: number }>();
  return async (context, next) => {
    const actor = context.actor;
    if (!actor) return next();
    const now = Date.now();
    let entry = windows.get(actor.id);
    if (!entry || now - entry.startedAt >= windowMs) {
      for (const [key, value] of windows)
        if (now - value.startedAt >= windowMs) windows.delete(key);
      entry = { startedAt: now, count: 0 };
      windows.set(actor.id, entry);
    }
    entry.count += 1;
    if (entry.count > requests) {
      throw CrmError.rateLimited(
        `This key may make ${requests} requests per ${window}.`,
        (entry.startedAt + windowMs - now) / 1000,
      );
    }
    return next();
  };
}

/**
 * One line per call, without the payload: who, what, how it ended. What
 * the Worker's observability collects for "what did the SaaS send at
 * 14:02". Quiet under the test runner, which has its own answer to that.
 */
function callLog(): RouteMiddleware {
  const quiet = typeof process !== "undefined" && process.env.NODE_ENV === "test";
  return async (context, next) => {
    if (quiet) return next();
    const started = Date.now();
    let status = 500;
    try {
      const response = await next();
      status = response.status;
      return response;
    } catch (error) {
      status = error instanceof CrmError ? error.status : 500;
      throw error;
    } finally {
      const path = new URL(context.request.url).pathname;
      console.info(
        `[heyo-crm] api ${context.actor?.source ?? "anonymous"}:${context.actor?.id ?? "-"} ${context.request.method} ${path} ${status} ${Date.now() - started}ms`,
      );
    }
  };
}
