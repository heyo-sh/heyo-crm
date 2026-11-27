import type { ApiKeyScope } from "../../types/auth";
import type { CrmInstance } from "../../types/instance";
import type { RouteRecord } from "../../types/routes";
import { requirePermission, requireSession } from "../guard";
import { json, noContent, optionalString, readJsonObject, requireString } from "../respond";
import { jsonBody, okJson, pathParam, ref } from "../spec";

/**
 * API keys: the keys the SaaS calls with.
 *
 * Heyo CMS's API key routes, with one rule stated twice. A key is issued,
 * rotated and revoked by a signed-in administrator and never by a key:
 * `requireSession` here, and the engine says it again for the local API.
 * What is never in a response, in either half, is the key — except once,
 * in the answer to `POST` and `rotate`, which the panel shows and then
 * forgets. A row carries its prefix and last four characters, which is
 * what somebody matching a key in a SaaS's secrets against this list
 * needs and nothing an attacker reading this response could use.
 */
export function apiKeyRoutes(crm: CrmInstance): RouteRecord[] {
  const tags = ["auth"];

  return [
    {
      method: "GET",
      path: "/auth/api-keys",
      source: "core",
      handler: async (context) => {
        requirePermission(context.actor, "apikeys:read");
        return json({ keys: await crm.auth.apiKeys.list() });
      },
      openapi: {
        summary: "The API keys",
        description:
          "Every key, newest first, including revoked ones. Never the key itself — a prefix and the last four characters.",
        tags,
        responses: {
          "200": okJson(
            { type: "object", properties: { keys: { type: "array", items: ref("ApiKey") } } },
            "The keys.",
          ),
          "403": okJson(ref("Error"), "Needs `apikeys:read`."),
        },
      },
    },
    {
      method: "POST",
      path: "/auth/api-keys",
      source: "core",
      handler: async (context) => {
        const actor = requireSession(requirePermission(context.actor, "apikeys:create"));
        const body = await readJsonObject(context.request);
        const expiresIn = optionalString(body, "expiresIn");
        const issued = await crm.auth.apiKeys.issue(
          {
            name: requireString(body, "name"),
            scopes: (Array.isArray(body.scopes) ? body.scopes : []) as ApiKeyScope[],
            ...(expiresIn === undefined ? {} : { expiresIn }),
          },
          actor,
        );
        // The value is here and nowhere else; the row keeps a hash.
        return json(issued, 201, { "cache-control": "no-store" });
      },
      openapi: {
        summary: "Issue an API key",
        description:
          "Answers the key exactly once. `scopes` is a subset of the installation's `admin.auth.apiKeys.scopes`; a key never allocates, never changes a role and never issues another key, because none of those is a scope.",
        tags,
        requestBody: jsonBody({
          type: "object",
          required: ["name", "scopes"],
          properties: {
            name: { type: "string", description: "What will hold it: `production SaaS`." },
            scopes: {
              type: "array",
              items: { type: "string", enum: ["clients:read", "clients:write", "events:write"] },
              minItems: 1,
            },
            expiresIn: {
              type: "string",
              description: "`30d`, `1y`. Unset means the key does not expire.",
            },
          },
        }),
        responses: {
          "201": okJson(ref("IssuedApiKey"), "The key, shown once."),
          "403": okJson(ref("Error"), "Needs `apikeys:create` and a session."),
          "422": okJson(ref("Error"), "A scope is not one the installation allows."),
        },
      },
    },
    {
      method: "POST",
      path: "/auth/api-keys/:id/rotate",
      source: "core",
      handler: async (context) => {
        const actor = requireSession(requirePermission(context.actor, "apikeys:create"));
        const issued = await crm.auth.apiKeys.rotate(context.params.id ?? "", actor);
        return json(issued, 201, { "cache-control": "no-store" });
      },
      openapi: {
        summary: "Rotate an API key",
        description:
          "A new key with the same name and scopes; the old one is revoked in the same batch and every request still carrying it answers 401 from now on. Paste the new value into the SaaS first if you need no gap — there is none on the CRM's side either way.",
        tags,
        parameters: [pathParam("id", "The key to replace.")],
        responses: {
          "201": okJson(ref("IssuedApiKey"), "The new key, shown once."),
          "403": okJson(ref("Error"), "Needs `apikeys:create` and a session."),
          "404": okJson(ref("Error"), "No such key."),
          "409": okJson(ref("Error"), "The key is already revoked."),
        },
      },
    },
    {
      method: "DELETE",
      path: "/auth/api-keys/:id",
      source: "core",
      handler: async (context) => {
        const actor = requireSession(requirePermission(context.actor, "apikeys:revoke"));
        await crm.auth.apiKeys.revoke(context.params.id ?? "", actor);
        return noContent();
      },
      openapi: {
        summary: "Revoke an API key",
        description:
          "Immediate and permanent. The row stays, revoked, so the audit trail keeps its subject; revoking a revoked key is a no-op.",
        tags,
        parameters: [pathParam("id", "The key.")],
        responses: {
          "204": { description: "Revoked." },
          "403": okJson(ref("Error"), "Needs `apikeys:revoke` and a session."),
          "404": okJson(ref("Error"), "No such key."),
        },
      },
    },
  ];
}
