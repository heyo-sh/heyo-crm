import { permits } from "../access/permissions";
import { CrmError } from "../errors";
import { clientsModelId } from "../models/clients";
import { and, eq, inList, or, orderBy } from "../query";
import type { Actor, Role } from "../types/actor";
import type { CrmSales, SalesOverview, SalesRow } from "../types/allocations";
import type { UserStatus } from "../types/auth";
import type { DatabaseAdapter } from "../types/database";
import { toIso } from "./rows";

export interface SalesDependencies {
  database(): Promise<DatabaseAdapter>;
  now?: () => Date;
}

/**
 * The sales overview: one row per salesperson, counted in SQL.
 *
 * No counterpart in Heyo CMS. The screen is a table of numbers — allocated, in
 * contact, registered, paying, due for contact, last activity — and the numbers
 * come from aggregates that respect the archive, not from the browser counting
 * a page. One `GROUP BY owner_id` over the active clients is that query. It is
 * raw SQL run through the adapter's `batch()`, the one door for a statement the
 * query AST was never meant to express; the AST does not do `SUM(CASE …)` and a
 * second query per person per column would be sixty round trips for a team of
 * ten.
 *
 * A salesperson gets their own row and no pool: they see their own
 * numbers, and the size of the pool is a number about everybody
 * else's book.
 */
export class SalesService implements CrmSales {
  private readonly now: () => Date;

  constructor(private readonly dependencies: SalesDependencies) {
    this.now = dependencies.now ?? (() => new Date());
  }

  async overview(actor: Actor): Promise<SalesOverview> {
    if (!permits(actor, "sales:read")) throw CrmError.forbidden('This action needs "sales:read".');
    const adapter = await this.dependencies.database();
    const own = actor.role === "sales";
    const today = this.now().toISOString().slice(0, 10);

    const [aggregates] = await adapter.batch([
      {
        sql: `SELECT "owner_id",
  COUNT(*) AS "allocated",
  SUM(CASE WHEN json_extract("data", '$.status') = 'in-contact' THEN 1 ELSE 0 END) AS "in_contact",
  SUM(CASE WHEN "lifecycle" IS NOT NULL AND "lifecycle" <> 'lead' THEN 1 ELSE 0 END) AS "registered",
  SUM(CASE WHEN "lifecycle" = 'paying' THEN 1 ELSE 0 END) AS "paying",
  SUM(CASE WHEN json_extract("data", '$.next_contact_at') <= ? THEN 1 ELSE 0 END) AS "due",
  MAX("updated_at") AS "last_change_at"
FROM "records"
WHERE "model_id" = ? AND "archived_at" IS NULL AND "owner_id" IS NOT NULL${own ? ' AND "owner_id" = ?' : ""}
GROUP BY "owner_id"`,
        values: own ? [today, clientsModelId, actor.id] : [today, clientsModelId],
      },
    ]);
    const counts = new Map<string, Record<string, unknown>>();
    for (const row of aggregates?.rows ?? []) counts.set(String(row.owner_id), row);

    return adapter.transaction(async (tx) => {
      // Everybody with the sales role who is not merely invited, and anybody
      // else who owns a client — an administrator who kept a few. A deactivated
      // salesperson stays on the list with their book: nothing disappears when
      // somebody leaves, and this is the screen the administrator reassigns it
      // from.
      const owners = [...counts.keys()];
      const people = await adapter.query(tx, {
        table: "users",
        where: own
          ? eq("id", actor.id)
          : or(
              and(eq("role", "sales"), inList("status", ["active", "disabled"])),
              ...(owners.length > 0 ? [inList("id", owners)] : []),
            ),
        orderBy: [orderBy("created_at", "asc"), orderBy("id", "asc")],
        limit: 500,
      });

      let pool: number | null = null;
      if (!own) {
        const [row] = await adapter.query(tx, {
          table: "records",
          where: and(eq("model_id", clientsModelId), eq("archived_at", null), eq("owner_id", null)),
          count: true,
        });
        pool = Number(row?.count ?? 0);
      }

      const team: SalesRow[] = people.map((user) => {
        const id = String(user.id);
        const row = counts.get(id) ?? {};
        const lastChange = typeof row.last_change_at === "number" ? row.last_change_at : null;
        const lastLogin = user.last_login_at instanceof Date ? user.last_login_at.getTime() : null;
        const last = [lastChange, lastLogin].filter((value): value is number => value !== null);
        return {
          user: {
            id,
            name: typeof user.name === "string" ? user.name : null,
            email: String(user.email),
            role: String(user.role) as Role,
            status: String(user.status) as UserStatus,
          },
          allocated: Number(row.allocated ?? 0),
          inContact: Number(row.in_contact ?? 0),
          registered: Number(row.registered ?? 0),
          paying: Number(row.paying ?? 0),
          due: Number(row.due ?? 0),
          lastActivityAt: last.length === 0 ? null : toIso(Math.max(...last)),
        };
      });
      return { pool, team };
    });
  }
}
