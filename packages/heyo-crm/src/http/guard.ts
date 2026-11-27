import { permits } from "../access/permissions";
import { CrmError } from "../errors";
import type { Actor, OperationSource } from "../types/actor";

/**
 * Who may call an endpoint, in two sentences.
 *
 * Every administrative route needs an authenticated caller *and* the named
 * permission. Roles are code (`access/permissions.ts`), so there is no
 * "without RBAC, anyone signed in" case to carry over from the CMS: a
 * `sales` actor asking for `users:invite` is refused here, before a single
 * row is read.
 *
 * Row-level access — "yes, but only your clients" — is not a guard. It is a
 * filter the engine attaches to the query, and it lives next to the query.
 */
export function requireActor(actor: Actor | null): Actor {
  if (!actor) {
    throw CrmError.unauthorized("This endpoint needs a session or an API key.");
  }
  return actor;
}

export function requirePermission(actor: Actor | null, permission: string): Actor {
  const caller = requireActor(actor);
  if (!permits(caller, permission)) {
    throw CrmError.forbidden(`This action needs "${permission}".`);
  }
  return caller;
}

/**
 * A session, specifically.
 *
 * Used by the endpoints that mint credentials or move clients between
 * people: an API key that can create another API key turns a leaked
 * read-only key into a permanent foothold, and a key that can allocate
 * clients is a key that can hand a competitor's export to one salesperson.
 */
export function requireSession(actor: Actor | null): Actor {
  const caller = requireActor(actor);
  if (caller.source !== "session") {
    throw CrmError.forbidden("This endpoint needs a signed-in user; an API key cannot do this.");
  }
  return caller;
}

/**
 * Where the call came from, for events and the audit log.
 *
 * Everything over HTTP is `rest` unless the panel says otherwise with a
 * header. Trusting a client header is fine precisely because it grants
 * nothing: it is a label on a log line, and the panel is the only thing
 * that sends it.
 */
export function requestSource(request: Request): OperationSource {
  return request.headers.get("x-heyo-crm-client") === "admin" ? "admin" : "rest";
}
