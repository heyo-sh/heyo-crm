import { CrmError } from "../../errors";
import { userStatuses, type UserStatus, type UserUpdate } from "../../types/auth";
import {
  recordAccesses,
  recordScopes,
  type RecordAccess,
  type RecordScope,
  type Role,
} from "../../types/actor";
import type { CrmInstance } from "../../types/instance";
import type { RouteRecord } from "../../types/routes";
import { requirePermission, requireSession } from "../guard";
import { integer } from "../params";
import { json, noContent, optionalString, readJsonObject, requireString } from "../respond";
import { jsonBody, okJson, pathParam, queryParam, ref } from "../spec";
import { requestOrigin } from "./auth";

/**
 * The team: who may sign in and as what.
 *
 * Heyo CMS's `routes/access.ts` without the role editor — roles are two
 * words and code. Every route is administrative, by permission *and* by
 * credential: `requireSession` on the writes means an API key, which holds
 * none of these permissions anyway, is refused before a row is read. A
 * salesperson has no reason to know who else is on the team, and never
 * learns the size of anything that is not theirs.
 *
 * The CRM never sends email. An invitation and a reset come back here as a
 * single-use link for the administrator to pass on, and nowhere else.
 */
export function userRoutes(crm: CrmInstance): RouteRecord[] {
  const tags = ["auth"];

  return [
    {
      method: "GET",
      path: "/members",
      source: "core",
      handler: async (context) => {
        requirePermission(context.actor, "members:read");
        return json({ members: await crm.auth.users.members() });
      },
      openapi: {
        summary: "The team, by name",
        description:
          "The active accounts — id, name, email and role — for choosing somebody in a team member field, such as a record's owner. Needs `members:read`, which a salesperson holds too: a form that names a colleague has to be able to say who they are. Nothing else about the accounts is here; that is `GET /users`, for administrators.",
        tags,
        responses: {
          "200": okJson(
            { type: "object", properties: { members: { type: "array", items: ref("Member") } } },
            "The active accounts.",
          ),
          "403": okJson(ref("Error"), "Needs `members:read`."),
        },
      },
    },
    {
      method: "GET",
      path: "/users",
      source: "core",
      handler: async (context) => {
        requirePermission(context.actor, "users:read");
        const status = context.query.get("status");
        const search = context.query.get("search");
        const limit = integer(context.query.get("limit"), "limit", 1, 200);
        const offset = integer(context.query.get("offset"), "offset", 0, 1_000_000);
        const result = await crm.auth.users.list({
          ...(status === null ? {} : { status: userStatus(status) }),
          ...(search === null ? {} : { search }),
          ...(limit === undefined ? {} : { limit }),
          ...(offset === undefined ? {} : { offset }),
        });
        return json(result);
      },
      openapi: {
        summary: "The team",
        description:
          "Every account, in the order it was created. Needs `users:read`, which only an administrator holds.",
        tags,
        parameters: [
          queryParam("status", "string", "active, invited or disabled.", {
            enum: [...userStatuses],
          }),
          queryParam("search", "string", "Matches the email or the name."),
          queryParam("limit", "integer", "Page size, 1–200. Defaults to 100."),
          queryParam("offset", "integer", "Rows to skip."),
        ],
        responses: {
          "200": okJson(
            {
              type: "object",
              properties: {
                users: { type: "array", items: ref("User") },
                total: { type: "integer" },
              },
            },
            "The accounts.",
          ),
          "403": okJson(ref("Error"), "Needs `users:read`."),
        },
      },
    },
    {
      method: "POST",
      path: "/users/invite",
      source: "core",
      handler: async (context) => {
        const actor = requireSession(requirePermission(context.actor, "users:invite"));
        const body = await readJsonObject(context.request);
        const name = optionalString(body, "name");
        const access = optionalString(body, "access");
        const scope = optionalString(body, "scope");
        const invite = await crm.auth.users.invite({
          email: requireString(body, "email"),
          role: requireString(body, "role") as Role,
          ...(name === undefined ? {} : { name }),
          ...(access === undefined ? {} : { access: access as RecordAccess }),
          ...(scope === undefined ? {} : { scope: scope as RecordScope }),
          actor,
          origin: requestOrigin(context.request),
        });
        // The token is returned here and nowhere else: an administrator who
        // may already create accounts is being handed a link to send, not
        // a way to become somebody else.
        return json(invite, 201, { "cache-control": "no-store" });
      },
      openapi: {
        summary: "Invite somebody",
        description:
          "Creates the account in `invited` state with the role given and returns the single-use link, because the CRM does not send email. Inviting an address that is already invited mints a new link and voids the old one. `user.invited` carries who was invited and never the token.",
        tags,
        requestBody: jsonBody({
          type: "object",
          required: ["email", "role"],
          properties: {
            email: { type: "string", format: "email" },
            role: { type: "string", enum: ["admin", "sales"] },
            name: { type: "string" },
            access: {
              type: "string",
              enum: [...recordAccesses],
              description: "A salesperson's: `edit` (default) or `read` only.",
            },
            scope: {
              type: "string",
              enum: [...recordScopes],
              description: "A salesperson's: their `own` records (default) or `all`.",
            },
          },
        }),
        responses: {
          "201": okJson(ref("Invite"), "The invitation and its link."),
          "403": okJson(ref("Error"), "Needs `users:invite` and a session."),
          "409": okJson(ref("Error"), "That address already has an account."),
        },
      },
    },
    {
      method: "GET",
      path: "/users/:id",
      source: "core",
      handler: async (context) => {
        requirePermission(context.actor, "users:read");
        const user = await crm.auth.users.get(context.params.id ?? "");
        if (!user) throw CrmError.notFound("No such user.");
        return json({ user });
      },
      openapi: {
        summary: "One account",
        tags,
        parameters: [pathParam("id", "User id.")],
        responses: {
          "200": okJson({ type: "object", properties: { user: ref("User") } }, "The user."),
          "404": okJson(ref("Error"), "No such user."),
        },
      },
    },
    {
      method: "PATCH",
      path: "/users/:id",
      source: "core",
      handler: async (context) => {
        const actor = requireSession(requirePermission(context.actor, "users:update"));
        const body = await readJsonObject(context.request);
        const changes: UserUpdate = {};
        if (body.name !== undefined) {
          if (body.name !== null && typeof body.name !== "string")
            throw CrmError.validation('"name" has to be a string or null.');
          changes.name = body.name;
        }
        const role = optionalString(body, "role");
        if (role !== undefined) changes.role = role as Role;
        const status = optionalString(body, "status");
        if (status !== undefined) changes.status = status as "active" | "disabled";
        const access = optionalString(body, "access");
        if (access !== undefined) changes.access = access as RecordAccess;
        const scope = optionalString(body, "scope");
        if (scope !== undefined) changes.scope = scope as RecordScope;
        const user = await crm.auth.users.update(context.params.id ?? "", changes, actor);
        return json({ user });
      },
      openapi: {
        summary: "Change a role or access, deactivate or reactivate",
        description:
          "A role, access or scope change takes effect on the person's next request. `access: read` makes a salesperson read-only; `scope: all` lets them see every live record rather than their own (an administrator always edits everything, so both are kept but ignored for one). Deactivation ends every one of their sessions at once and voids their pending links; their clients keep their owner until an administrator reassigns or releases them. The last active administrator cannot be deactivated or demoted — the check is in the statement that applies the change, so two concurrent requests cannot both pass. Nobody can change their own role or status.",
        tags,
        parameters: [pathParam("id", "User id.")],
        requestBody: jsonBody({
          type: "object",
          properties: {
            name: { type: ["string", "null"] },
            role: { type: "string", enum: ["admin", "sales"] },
            status: { type: "string", enum: ["active", "disabled"] },
            access: { type: "string", enum: [...recordAccesses] },
            scope: { type: "string", enum: [...recordScopes] },
          },
        }),
        responses: {
          "200": okJson(
            { type: "object", properties: { user: ref("User") } },
            "The user, as it is now.",
          ),
          "403": okJson(ref("Error"), "Needs `users:update` and a session."),
          "404": okJson(ref("Error"), "No such user."),
          "409": okJson(ref("Error"), "The last active administrator, or your own account."),
        },
      },
    },
    {
      method: "DELETE",
      path: "/users/:id",
      source: "core",
      handler: async (context) => {
        const actor = requireSession(requirePermission(context.actor, "users:delete"));
        await crm.auth.users.remove(context.params.id ?? "", actor);
        return noContent();
      },
      openapi: {
        summary: "Remove an invited or deactivated account",
        description:
          "Deactivate an active account first: its clients have to be reassigned while the owner's name is still on them. Removing an invited account revokes the invitation. Clients, allocation history and the audit trail are untouched.",
        tags,
        parameters: [pathParam("id", "User id.")],
        responses: {
          "204": { description: "Removed." },
          "403": okJson(ref("Error"), "Needs `users:delete` and a session."),
          "404": okJson(ref("Error"), "No such user."),
          "409": okJson(ref("Error"), "The account is still active, or is your own."),
        },
      },
    },
    {
      method: "POST",
      path: "/users/:id/reset-password",
      source: "core",
      handler: async (context) => {
        const actor = requireSession(requirePermission(context.actor, "users:update"));
        const link = await crm.auth.password.requestReset({
          userId: context.params.id ?? "",
          actor,
          origin: requestOrigin(context.request),
        });
        return json(link, 201, { "cache-control": "no-store" });
      },
      openapi: {
        summary: "Mint a password reset link for somebody",
        description:
          "Single-use and expiring. Using it ends every session of that account. A second link voids the first.",
        tags,
        parameters: [pathParam("id", "User id.")],
        responses: {
          "201": okJson(ref("IssuedLink"), "The link, once."),
          "403": okJson(ref("Error"), "Needs `users:update` and a session."),
          "404": okJson(ref("Error"), "No such user."),
          "409": okJson(ref("Error"), "The account is invited or deactivated."),
        },
      },
    },
  ];
}

function userStatus(value: string): UserStatus {
  if (!userStatuses.includes(value as UserStatus)) {
    throw CrmError.validation(`"status" has to be one of ${userStatuses.join(", ")}.`);
  }
  return value as UserStatus;
}
