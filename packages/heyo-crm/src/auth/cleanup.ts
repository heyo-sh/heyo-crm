import type { JobDefinition } from "../engine/jobs";
import { eq, lt, orderBy } from "../query";

/**
 * Expired sessions and spent links are rows whose only remaining purpose
 * would be to grow their tables.
 *
 * Heyo CMS sweeps them from `sessions.cleanup()` on a timer the package
 * does not own; the CRM registers them as jobs so the Worker's cron
 * (`crmScheduled`) and `crm.jobs.run()` are the one way background work
 * happens, and `crm.inspect().jobs` says so. A session that has expired is
 * already refused by `actorFromRequest` — this is hygiene, not security.
 */
export function sessionCleanupJob(): JobDefinition {
  return sweep("session-cleanup", "sessions");
}

export function tokenCleanupJob(): JobDefinition {
  return sweep("token-cleanup", "invitations");
}

function sweep(name: string, table: string): JobDefinition {
  return {
    name,
    failureType: name,
    async due(host, now, limit) {
      const adapter = await host.database();
      return adapter.transaction((tx) =>
        adapter.query(tx, {
          table,
          select: ["id"],
          where: lt("expires_at", now),
          orderBy: [orderBy("expires_at", "asc"), orderBy("id", "asc")],
          limit,
        }),
      );
    },
    async run(host, row) {
      const adapter = await host.database();
      await adapter.transaction((tx) =>
        adapter.mutate(tx, { kind: "delete", table, where: eq("id", String(row.id)) }),
      );
    },
    failurePayload: (row) => ({ table, id: String(row.id) }),
  };
}
