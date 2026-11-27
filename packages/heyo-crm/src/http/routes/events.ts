import { CrmError } from "../../errors";
import type { CrmInstance } from "../../types/instance";
import type { EventStatus } from "../../types/integration";
import type { RouteRecord } from "../../types/routes";
import { requirePermission, requireSession } from "../guard";
import { integer } from "../params";
import { json, readJsonObject, requireString } from "../respond";
import { jsonBody, okJson, pathParam, queryParam, ref } from "../spec";

/**
 * Unmatched events: the administrator's three verbs.
 *
 * An event the SaaS sent about a client the CRM could not match — or
 * matched ambiguously — waits here. Nothing is merged on its own: the
 * administrator attaches it to a client, creates the client from it, or
 * dismisses it. Attaching processes the event exactly as a matched one
 * would have been, through the same statements.
 *
 * Administrative and session-only: a salesperson has no view of the
 * SaaS's unmatched traffic, and a key that could attach an event to a
 * client could move any client's lifecycle by naming it.
 */
export function eventRoutes(crm: CrmInstance): RouteRecord[] {
  const tags = ["events"];

  return [
    {
      method: "GET",
      path: "/events",
      source: "core",
      handler: async (context) => {
        const actor = requirePermission(context.actor, "events:manage");
        const limit = integer(context.query.get("limit"), "limit", 1, 200);
        const offset = integer(context.query.get("offset"), "offset", 0, 1_000_000);
        const status = context.query.get("status") ?? undefined;
        return json(
          await crm.events.list(actor, {
            ...(limit === undefined ? {} : { limit }),
            ...(offset === undefined ? {} : { offset }),
            ...(status ? { status: status as EventStatus } : {}),
          }),
        );
      },
      openapi: {
        summary: "Every event the SaaS sent",
        description:
          "The integration log, newest first: processed, waiting for a decision (`unmatched`) or dismissed. `status` narrows it to one of the three.",
        tags,
        parameters: [
          queryParam("status", "string", "`processed`, `unmatched` or `dismissed`."),
          queryParam("limit", "integer", "Page size, 1–200. Defaults to 50."),
          queryParam("offset", "integer", "Rows to skip."),
        ],
        responses: {
          "200": okJson(
            {
              type: "object",
              properties: {
                events: { type: "array", items: ref("StoredEvent") },
                total: { type: "integer" },
              },
            },
            "The events.",
          ),
          "403": okJson(ref("Error"), "Needs `events:manage`."),
          "422": okJson(ref("Error"), "An unknown status."),
        },
      },
    },
    {
      method: "GET",
      path: "/events/unmatched",
      source: "core",
      handler: async (context) => {
        const actor = requirePermission(context.actor, "events:manage");
        const limit = integer(context.query.get("limit"), "limit", 1, 200);
        const offset = integer(context.query.get("offset"), "offset", 0, 1_000_000);
        return json(
          await crm.events.unmatched(actor, {
            ...(limit === undefined ? {} : { limit }),
            ...(offset === undefined ? {} : { offset }),
          }),
        );
      },
      openapi: {
        summary: "The events waiting for a decision",
        description:
          "Newest first, with why each one waits: `no_match` (nothing matched and the configuration does not create clients from events), `conflict` (the external id and the email name two clients, or the email belongs to a client known under another id), `archived` (the only match is archived).",
        tags,
        parameters: [
          queryParam("limit", "integer", "Page size, 1–200. Defaults to 50."),
          queryParam("offset", "integer", "Rows to skip."),
        ],
        responses: {
          "200": okJson(
            {
              type: "object",
              properties: {
                events: { type: "array", items: ref("StoredEvent") },
                total: { type: "integer" },
              },
            },
            "The events.",
          ),
          "403": okJson(ref("Error"), "Needs `events:manage`."),
        },
      },
    },
    {
      method: "GET",
      path: "/events/:id",
      source: "core",
      handler: async (context) => {
        const actor = requirePermission(context.actor, "events:manage");
        const event = await crm.events.get(actor, context.params.id ?? "");
        if (!event) throw CrmError.notFound("No such event.");
        return json(event);
      },
      openapi: {
        summary: "One event",
        tags,
        parameters: [pathParam("id", "The event's id in the CRM.")],
        responses: {
          "200": okJson(ref("StoredEvent"), "The event."),
          "404": okJson(ref("Error"), "No such event."),
        },
      },
    },
    {
      method: "POST",
      path: "/events/:id/attach",
      source: "core",
      handler: async (context) => {
        const actor = requireSession(requirePermission(context.actor, "events:manage"));
        const body = await readJsonObject(context.request);
        return json(
          await crm.events.attach(actor, context.params.id ?? "", requireString(body, "clientId")),
        );
      },
      openapi: {
        summary: "Attach an unmatched event to a client",
        description:
          "Applies the event to the client named as if it had matched: the lifecycle moves (by `occurred_at`), the external id is pinned to the client when it has none, the timeline gets its line. A client that already carries a different external id is refused.",
        tags,
        parameters: [pathParam("id", "The event.")],
        requestBody: jsonBody({
          type: "object",
          required: ["clientId"],
          properties: { clientId: { type: "string" } },
        }),
        responses: {
          "200": okJson(ref("EventIngestResult"), "The event, processed, and the client."),
          "403": okJson(ref("Error"), "Needs `events:manage` and a session."),
          "404": okJson(ref("Error"), "No such event or client."),
          "409": okJson(
            ref("Error"),
            "Already handled, the client is archived, or its external id differs.",
          ),
        },
      },
    },
    {
      method: "POST",
      path: "/events/:id/create-client",
      source: "core",
      handler: async (context) => {
        const actor = requireSession(requirePermission(context.actor, "events:manage"));
        return json(await crm.events.createClient(actor, context.params.id ?? ""), 201);
      },
      openapi: {
        summary: "Create a client from an unmatched event",
        description:
          "A client in the pool with the event's email and external id, at the lifecycle the event names, and the event applied to it. Refused when a client with that email or id exists by now — attach instead.",
        tags,
        parameters: [pathParam("id", "The event.")],
        responses: {
          "201": okJson(ref("EventIngestResult"), "The event, processed, and the new client."),
          "403": okJson(ref("Error"), "Needs `events:manage` and a session."),
          "404": okJson(ref("Error"), "No such event."),
          "409": okJson(ref("Error"), "Already handled, or such a client exists now."),
        },
      },
    },
    {
      method: "POST",
      path: "/events/:id/dismiss",
      source: "core",
      handler: async (context) => {
        const actor = requireSession(requirePermission(context.actor, "events:manage"));
        return json(await crm.events.dismiss(actor, context.params.id ?? ""));
      },
      openapi: {
        summary: "Dismiss an unmatched event",
        description:
          "Kept, marked dismissed, so the same event id from the SaaS is still a replay and not a second decision.",
        tags,
        parameters: [pathParam("id", "The event.")],
        responses: {
          "200": okJson(ref("StoredEvent"), "The event, dismissed."),
          "403": okJson(ref("Error"), "Needs `events:manage` and a session."),
          "404": okJson(ref("Error"), "No such event."),
          "409": okJson(ref("Error"), "Already handled."),
        },
      },
    },
  ];
}
