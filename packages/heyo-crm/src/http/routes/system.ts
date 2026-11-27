import type { CrmInstance } from "../../types/instance";
import type { RouteRecord } from "../../types/routes";
import { requirePermission } from "../guard";
import { integer } from "../params";
import { json } from "../respond";
import { okJson, queryParam, ref } from "../spec";

/**
 * `GET /health`: is the Worker up, can it reach D1, and does an
 * administrator exist yet.
 *
 * Public and free of client data by design — it is what a deploy pipeline
 * polls and what the README tells you to check right after `deploy`:
 * `setup: pending` means the installation is open to whoever opens the
 * register screen first, and the fix is to be that person now.
 */
export function healthRoutes(crm: CrmInstance): RouteRecord[] {
  return [
    {
      method: "GET",
      path: "/health",
      source: "core",
      handler: async () => {
        try {
          const required = await crm.auth.setup.required();
          return json({ status: "ok", setup: required ? "pending" : "done", database: "ok" }, 200, {
            "cache-control": "no-store",
          });
        } catch (error) {
          // The reason stays in the log; the response says only that the
          // database did not answer, because this endpoint is public.
          console.error("[heyo-crm] health check could not reach the database", error);
          return json({ status: "degraded", setup: "unknown", database: "error" }, 503, {
            "cache-control": "no-store",
          });
        }
      },
      openapi: {
        summary: "Health",
        description:
          "Whether the database answers and whether the first administrator has been created. Never contains client data.",
        tags: ["system"],
        security: false,
        responses: {
          "200": okJson(ref("Health"), "Up."),
          "503": okJson(ref("Health"), "The database did not answer."),
        },
      },
    },
  ];
}

/**
 * The sweeps, as endpoints.
 *
 * The package deliberately starts no timer, so something has to call this:
 * the Worker's cron through `crmScheduled`, or an administrator with curl.
 */
export function jobRoutes(crm: CrmInstance): RouteRecord[] {
  const tags = ["jobs"];

  return [
    {
      method: "POST",
      path: "/jobs/run",
      source: "core",
      handler: async (context) => {
        requirePermission(context.actor, "jobs:run");
        const limit = integer(context.query.get("limit"), "limit", 1, 1000);
        const only = context.query.getAll("only");
        const report = await crm.jobs.run({
          ...(limit === undefined ? {} : { limit }),
          ...(only.length === 0 ? {} : { only }),
        });
        // Delivered before the answer, so an invocation that is about to
        // freeze does not leave the events its own sweep produced sitting in
        // the outbox until the next cron.
        await crm.drainEvents();
        return json(report);
      },
      openapi: {
        summary: "Run the due background work",
        description: `Registered sweeps: ${crm.jobs.list().join(", ") || "none"}. Reports whether more was waiting than \`limit\` allowed, so a cron can loop instead of watching a backlog build.`,
        tags,
        parameters: [
          queryParam("limit", "integer", "Items examined per job."),
          queryParam("only", "string", "Run one job. Repeatable."),
        ],
        responses: {
          "200": okJson(ref("JobRunReport"), "What the sweep did."),
          "403": okJson(ref("Error"), "Needs `jobs:run`."),
        },
      },
    },
    {
      method: "GET",
      path: "/jobs/failures",
      source: "core",
      handler: async (context) => {
        requirePermission(context.actor, "jobs:read");
        const type = context.query.get("type");
        const limit = integer(context.query.get("limit"), "limit", 1, 200);
        const failures = await crm.jobs.failures({
          ...(type === null ? {} : { type }),
          ...(limit === undefined ? {} : { limit }),
        });
        return json({ failures });
      },
      openapi: {
        summary: "What failed",
        tags,
        parameters: [
          queryParam("type", "string", "Job name."),
          queryParam("limit", "integer", "Page size. Defaults to 50."),
        ],
        responses: {
          "200": okJson(
            {
              type: "object",
              properties: { failures: { type: "array", items: ref("JobFailure") } },
            },
            "Recorded failures, newest first.",
          ),
        },
      },
    },
  ];
}
