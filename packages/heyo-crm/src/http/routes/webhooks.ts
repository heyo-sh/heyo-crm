import { CrmError } from "../../errors";
import type { CrmInstance } from "../../types/instance";
import type { RouteRecord } from "../../types/routes";
import type { WebhookDeliveryStatus, WebhookUpdateInput } from "../../types/webhooks";
import { requirePermission, requireSession } from "../guard";
import { boolean, integer } from "../params";
import {
  json,
  noContent,
  optionalString,
  optionalStringArray,
  readJsonObject,
  requireString,
} from "../respond";
import { jsonBody, okJson, pathParam, queryParam, ref } from "../spec";

/**
 * Webhooks: the subscriptions, what happened to each delivery, test and
 * replay. Heyo CMS's `routes/webhooks.ts`, over `crm.webhooks`.
 *
 * The delivery log is the screen that matters: "it did not arrive" is the
 * only webhook support question there is, and the answer is the status,
 * the attempt and the receiver's own response. Every write needs a
 * session — a key that could subscribe a receiver could stream every
 * client to a stranger.
 *
 * `/webhooks/deliveries` is registered beside `/webhooks/:id`, and the
 * router puts static segments before parameters, so the word `deliveries`
 * can never be mistaken for a subscription id.
 */
export function webhookRoutes(crm: CrmInstance): RouteRecord[] {
  const tags = ["webhooks"];
  const subscriptionBody = {
    type: "object",
    properties: {
      url: {
        type: "string",
        format: "uri",
        description: "https; `http://127.0.0.1` and `http://localhost` for a local receiver.",
      },
      secret: {
        type: "string",
        minLength: 16,
        description:
          "Signs every delivery. Stored encrypted with ENCRYPTION_KEY; paste the same value into the receiver.",
      },
      events: {
        type: "array",
        items: {
          type: "string",
          enum: [
            "client.assigned",
            "client.unassigned",
            "client.reassigned",
            "client.updated",
            "client.archived",
          ],
        },
        minItems: 1,
      },
      active: { type: "boolean" },
    },
  };

  return [
    {
      method: "GET",
      path: "/webhooks",
      source: "core",
      handler: async (context) => {
        const actor = requirePermission(context.actor, "webhooks:read");
        return json({ webhooks: await crm.webhooks.list(actor) });
      },
      openapi: {
        summary: "The subscriptions",
        description: "Every receiver, oldest first. The secret is never returned.",
        tags,
        responses: {
          "200": okJson(
            { type: "object", properties: { webhooks: { type: "array", items: ref("Webhook") } } },
            "The subscriptions.",
          ),
          "403": okJson(ref("Error"), "Needs `webhooks:read`."),
        },
      },
    },
    {
      method: "POST",
      path: "/webhooks",
      source: "core",
      handler: async (context) => {
        const actor = requireSession(requirePermission(context.actor, "webhooks:create"));
        const body = await readJsonObject(context.request);
        const subscription = await crm.webhooks.create(actor, {
          url: requireString(body, "url"),
          secret: requireString(body, "secret"),
          events: optionalStringArray(body, "events") ?? [],
        });
        return json(subscription, 201);
      },
      openapi: {
        summary: "Subscribe a receiver",
        description:
          'Deliveries to it are signed `x-heyo-signature: t=<unix>,v1=<hmac-sha256(secret, "<t>.<body>")>`; verify with `verifySignature` from `@heyo-sh/heyo-crm/webhooks` and reject a `t` older than five minutes. Needs `ENCRYPTION_KEY` to store the secret; without it this answers 503 `encryption_key_missing`.',
        tags,
        requestBody: jsonBody({ ...subscriptionBody, required: ["url", "secret", "events"] }),
        responses: {
          "201": okJson(ref("Webhook"), "The subscription."),
          "403": okJson(ref("Error"), "Needs `webhooks:create` and a session."),
          "422": okJson(ref("Error"), "Not https, an unknown event, a short secret."),
          "503": okJson(ref("Error"), "`encryption_key_missing`: ENCRYPTION_KEY is not set."),
        },
      },
    },
    {
      method: "GET",
      path: "/webhooks/deliveries",
      source: "core",
      handler: async (context) => {
        const actor = requirePermission(context.actor, "webhooks:read");
        return json({
          entries: await crm.webhooks.deliveries(actor, deliveryOptions(context.query)),
        });
      },
      openapi: {
        summary: "Recent deliveries, across every subscription",
        tags,
        parameters: deliveryParams(),
        responses: {
          "200": okJson(
            {
              type: "object",
              properties: { entries: { type: "array", items: ref("WebhookDelivery") } },
            },
            "Deliveries, newest first.",
          ),
          "403": okJson(ref("Error"), "Needs `webhooks:read`."),
        },
      },
    },
    {
      method: "POST",
      path: "/webhooks/deliveries/:id/retry",
      source: "core",
      handler: async (context) => {
        const actor = requireSession(requirePermission(context.actor, "webhooks:test"));
        return json(await crm.webhooks.retry(actor, context.params.id ?? ""), 201);
      },
      openapi: {
        summary: "Replay a delivery",
        description:
          "A new delivery of the same event — same event id, so the receiver's deduplication still applies — attempted now. The original row stays in the log.",
        tags,
        parameters: [pathParam("id", "The delivery to send again.")],
        responses: {
          "201": okJson(ref("WebhookDelivery"), "The new delivery, after its first attempt."),
          "403": okJson(ref("Error"), "Needs `webhooks:test` and a session."),
          "404": okJson(ref("Error"), "No such delivery, or its subscription is gone."),
          "409": okJson(ref("Error"), "The payload was removed with the client it was about."),
        },
      },
    },
    {
      method: "GET",
      path: "/webhooks/:id",
      source: "core",
      handler: async (context) => {
        const actor = requirePermission(context.actor, "webhooks:read");
        const subscription = await crm.webhooks.get(actor, context.params.id ?? "");
        if (!subscription) throw CrmError.notFound("No such subscription.");
        return json(subscription);
      },
      openapi: {
        summary: "One subscription",
        tags,
        parameters: [pathParam("id", "The subscription.")],
        responses: {
          "200": okJson(ref("Webhook"), "The subscription."),
          "404": okJson(ref("Error"), "No such subscription."),
        },
      },
    },
    {
      method: "PATCH",
      path: "/webhooks/:id",
      source: "core",
      handler: async (context) => {
        const actor = requireSession(requirePermission(context.actor, "webhooks:update"));
        const body = await readJsonObject(context.request);
        const input: WebhookUpdateInput = {};
        const url = optionalString(body, "url");
        if (url !== undefined) input.url = url;
        const secret = optionalString(body, "secret");
        if (secret !== undefined) input.secret = secret;
        const events = optionalStringArray(body, "events");
        if (events !== undefined) input.events = events;
        if (body.active !== undefined) input.active = body.active as boolean;
        return json(await crm.webhooks.update(actor, context.params.id ?? "", input));
      },
      openapi: {
        summary: "Change a subscription",
        description:
          "URL, secret, events, or `active`. Pausing (`active: false`) stops new deliveries and keeps the log; deliveries already queued stay queued and resume with it.",
        tags,
        parameters: [pathParam("id", "The subscription.")],
        requestBody: jsonBody(subscriptionBody),
        responses: {
          "200": okJson(ref("Webhook"), "The subscription, as it is now."),
          "403": okJson(ref("Error"), "Needs `webhooks:update` and a session."),
          "404": okJson(ref("Error"), "No such subscription."),
          "422": okJson(ref("Error"), "Not https, an unknown event, a short secret."),
        },
      },
    },
    {
      method: "DELETE",
      path: "/webhooks/:id",
      source: "core",
      handler: async (context) => {
        const actor = requireSession(requirePermission(context.actor, "webhooks:delete"));
        await crm.webhooks.remove(actor, context.params.id ?? "");
        return noContent();
      },
      openapi: {
        summary: "Delete a subscription",
        description: "The receiver stops being told about anything; its delivery log goes with it.",
        tags,
        parameters: [pathParam("id", "The subscription.")],
        responses: {
          "204": { description: "Gone." },
          "403": okJson(ref("Error"), "Needs `webhooks:delete` and a session."),
          "404": okJson(ref("Error"), "No such subscription."),
        },
      },
    },
    {
      method: "POST",
      path: "/webhooks/:id/test",
      source: "core",
      handler: async (context) => {
        const actor = requireSession(requirePermission(context.actor, "webhooks:test"));
        return json(await crm.webhooks.test(actor, context.params.id ?? ""), 201);
      },
      openapi: {
        summary: "Send a test event",
        description:
          "A `webhook.test` delivery to this receiver, signed exactly like a real one, attempted now. The answer is the delivery with the receiver's response — what the log shows.",
        tags,
        parameters: [pathParam("id", "The subscription.")],
        responses: {
          "201": okJson(ref("WebhookDelivery"), "The delivery, after its first attempt."),
          "403": okJson(ref("Error"), "Needs `webhooks:test` and a session."),
          "404": okJson(ref("Error"), "No such subscription."),
          "503": okJson(
            ref("Error"),
            "`encryption_key_missing`: the secret cannot be read without ENCRYPTION_KEY.",
          ),
        },
      },
    },
    {
      method: "GET",
      path: "/webhooks/:id/deliveries",
      source: "core",
      handler: async (context) => {
        const actor = requirePermission(context.actor, "webhooks:read");
        const id = context.params.id ?? "";
        if (!(await crm.webhooks.get(actor, id))) throw CrmError.notFound("No such subscription.");
        return json({
          entries: await crm.webhooks.deliveries(actor, {
            ...deliveryOptions(context.query),
            webhookId: id,
          }),
        });
      },
      openapi: {
        summary: "Deliveries for one subscription",
        tags,
        parameters: [pathParam("id", "The subscription."), ...deliveryParams()],
        responses: {
          "200": okJson(
            {
              type: "object",
              properties: { entries: { type: "array", items: ref("WebhookDelivery") } },
            },
            "Deliveries, newest first.",
          ),
          "403": okJson(ref("Error"), "Needs `webhooks:read`."),
          "404": okJson(ref("Error"), "No such subscription."),
        },
      },
    },
  ];
}

function deliveryOptions(query: URLSearchParams) {
  const limit = integer(query.get("limit"), "limit", 1, 200);
  const status = query.get("status");
  if (status !== null && !["pending", "delivered", "failed"].includes(status)) {
    throw CrmError.validation('"status" has to be pending, delivered or failed.');
  }
  const includeBody = boolean(query.get("includeBody"), "includeBody");
  return {
    ...(limit === undefined ? {} : { limit }),
    ...(status === null ? {} : { status: status as WebhookDeliveryStatus }),
    ...(includeBody === undefined ? {} : { includeBody }),
  };
}

function deliveryParams() {
  return [
    queryParam("limit", "integer", "Page size, 1–200. Defaults to 25."),
    queryParam("status", "string", "pending, delivered or failed.", {
      enum: ["pending", "delivered", "failed"],
    }),
    queryParam("includeBody", "boolean", "Also return the payload as it was sent."),
  ];
}
