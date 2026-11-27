import type { CrmInstance } from "../../types/instance";
import type { RouteRecord } from "../../types/routes";
import { requirePermission } from "../guard";
import { integer } from "../params";
import { json } from "../respond";
import { okJson, queryParam, ref } from "../spec";

/**
 * The audit trail, read: `GET /activity`.
 *
 * The CMS's dashboard feed and its Settings → Activity tab answer from a
 * route like this one. Administrative, like every other screen that names
 * other people's accounts.
 */
export function activityRoutes(crm: CrmInstance): RouteRecord[] {
  return [
    {
      method: "GET",
      path: "/activity",
      source: "core",
      handler: async (context) => {
        const actor = requirePermission(context.actor, "activity:read");
        const limit = integer(context.query.get("limit"), "limit", 1, 200);
        const offset = integer(context.query.get("offset"), "offset", 0, 1_000_000);
        const only = list(context.query.get("only"));
        const exclude = list(context.query.get("exclude"));
        const actorId = context.query.get("actor")?.trim() ?? "";
        const since = context.query.get("since")?.trim() ?? "";
        return json(
          await crm.activity.list(actor, {
            ...(limit === undefined ? {} : { limit }),
            ...(offset === undefined ? {} : { offset }),
            ...(only.length > 0 ? { only } : {}),
            ...(exclude.length > 0 ? { exclude } : {}),
            ...(actorId === "" ? {} : { actor: actorId }),
            ...(since === "" ? {} : { since: new Date(since) }),
          }),
        );
      },
      openapi: {
        summary: "The audit trail",
        description:
          "Who did what, newest first: invitations and role changes, sign-ins, imports, allocations, schema changes, API keys and webhooks. Written inside the write that caused each line. `only` and `exclude` take comma-separated action prefixes such as `auth.`; `actor` keeps one person's or one key's lines, `since` the ones from a moment on.",
        tags: ["activity"],
        parameters: [
          queryParam("limit", "integer", "Page size, 1–200. Defaults to 50."),
          queryParam("offset", "integer", "Rows to skip."),
          queryParam(
            "only",
            "string",
            "Comma-separated action prefixes to keep, e.g. `allocation.,import.`.",
          ),
          queryParam(
            "exclude",
            "string",
            "Comma-separated action prefixes to leave out, e.g. `auth.`.",
          ),
          queryParam("actor", "string", "A user id or an API key id: only what they did."),
          queryParam(
            "since",
            "string",
            "An ISO 8601 date and time: only lines written from then on.",
          ),
        ],
        responses: {
          "200": okJson(ref("ActivityPage"), "One page of the trail."),
          "403": okJson(ref("Error"), "Needs `activity:read`."),
          "422": okJson(ref("Error"), "A bad page size, prefix, actor or date."),
        },
      },
    },
  ];
}

function list(value: string | null): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}
