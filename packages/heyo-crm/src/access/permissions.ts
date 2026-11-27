import type { Actor, RecordAccess, Role } from "../types/actor";
import type { ApiKeyScope } from "../types/auth";

/**
 * The permission grammar: `resource:action`, with `*` on either side.
 *
 * Deliberately tiny, and ported from Heyo CMS unchanged: a role is a list of
 * patterns, an actor carries the flattened result, and every check in the
 * engine is one string match. What the CRM adds is not a richer grammar but
 * a second question the grammar cannot answer — "yes, but only rows where
 * `owner_id` is me" — and that one is answered by the engine attaching a
 * filter to the query, never by a permission string.
 */

const wildcard = "*";

/**
 * What each role may do. Code, not configuration.
 *
 * Two roles and no role editor. The `sales` list is the ceiling: the engine
 * narrows every one of these to the actor's own clients, and nothing here lets
 * a salesperson allocate, import, invite or read another book.
 */
export const rolePermissions: Record<Role, readonly string[]> = {
  admin: [wildcard],
  sales: [
    "clients:read",
    "clients:create",
    "clients:update",
    "records:read",
    "records:create",
    "records:update",
    "timeline:read",
    "sales:read",
    "panel:read",
    // Who is on the team, by name: what a team member field offers to
    // choose from and how it names the person it holds. Never the
    // account's role, status history or credentials — that is `users:read`.
    "members:read",
  ],
};

/** Splits `clients:*` into its two halves; a lone `*` widens to `*:*`. */
function parts(permission: string): [string, string] {
  if (permission === wildcard) return [wildcard, wildcard];
  const separator = permission.indexOf(":");
  if (separator === -1) return [permission, wildcard];
  return [permission.slice(0, separator), permission.slice(separator + 1)] as [string, string];
}

function covers(pattern: string, value: string): boolean {
  return pattern === wildcard || pattern === value;
}

/** Does one pattern grant one concrete `resource:action`? */
function grants(pattern: string, required: string): boolean {
  const [patternResource, patternAction] = parts(pattern);
  const [resource, action] = parts(required);
  return covers(patternResource, resource) && covers(patternAction, action);
}

/**
 * Does this actor hold the permission?
 *
 * Takes the actor rather than the list so an access rule reads the way it
 * is spoken, and so `null` — an anonymous caller — is answered here instead
 * of at every call site.
 */
export function permits(actor: Actor | null | undefined, required: string): boolean {
  if (!actor) return false;
  return actor.permissions.some((pattern) => grants(pattern, required));
}

/**
 * Whether this actor may change whose a record is.
 *
 * Moving a record between people is an allocation of one record — the same
 * rule, the same history, the same webhook — so it is the same permission,
 * whether it arrives from the Allocate dialog or from the owner field of a
 * form. A salesperson never holds it, whatever their scope: seeing every
 * record is not deciding whose they are.
 */
export function mayAssignOwners(actor: Actor | null | undefined): boolean {
  return permits(actor, "allocations:create");
}

/**
 * The flattened grants of a role, for one person.
 *
 * `access: "read"` is a salesperson an administrator has made read-only:
 * the role's list less every action that writes, so the panel draws their
 * forms disabled and the engine refuses the write whatever the panel drew.
 * An administrator is never narrowed by it — the last person who can
 * change anything must not be able to lose that by a setting.
 */
export function permissionsFor(role: Role, access: RecordAccess = "edit"): string[] {
  const granted = [...rolePermissions[role]];
  if (role === "admin" || access === "edit") return granted;
  return granted.filter((permission) => parts(permission)[1] === "read");
}

/**
 * An API key's scopes as permissions.
 *
 * A scope is already spelled `resource:action`; `clients:write` is the one
 * that stands for two actions, because a SaaS upserting a client is one
 * decision for the administrator issuing the key, not two.
 */
export function permissionsForScopes(scopes: ApiKeyScope[]): string[] {
  const permissions = new Set<string>();
  for (const scope of scopes) {
    if (scope === "clients:write") {
      permissions.add("clients:create");
      permissions.add("clients:update");
    }
    permissions.add(scope);
  }
  return [...permissions].sort();
}
