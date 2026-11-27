import type { CrmInstance } from "@heyo-sh/heyo-crm/types";

/**
 * `heyo-crm seed` runs this.
 *
 * Empty on purpose: the first administrator is created from the register
 * screen, never from a seed, and the starter ships no shared password and
 * no default account. The convention is here so the command is the same in
 * every project — `export async function seed(crm)` — and so a team can
 * put its own fixtures in it. The typed local API is the same code path as
 * the panel and the HTTP routes, with the same access rules:
 *
 * ```ts
 * import { systemActor } from "@heyo-sh/heyo-crm";
 *
 * const clients = await crm.models.get("clients");
 * if (clients) {
 *   await crm.records.create(
 *     systemActor(),
 *     clients,
 *     { data: { name: "Jan Kowalski", email: "jan@example.test" } },
 *     { source: "cli", trusted: true },
 *   );
 * }
 * ```
 */
export async function seed(_crm: CrmInstance): Promise<void> {
  console.log(
    "Nothing to seed. Register the first account in the panel, then add models and records there.",
  );
}
