import { sessionCookieName } from "../../auth/service";
import type { RequestMeta, SignedIn } from "../../types/auth";
import type { CrmInstance } from "../../types/instance";
import type { RouteRecord } from "../../types/routes";
import { requireSession } from "../guard";
import { json, noContent, optionalString, readJsonObject, requireString } from "../respond";
import { jsonBody, okJson, ref } from "../spec";

/**
 * Authentication over HTTP: every handler is a call into `crm.auth` plus a
 * cookie. Ported from Heyo CMS's `routes/auth.ts` with the methods the CRM
 * does not have — magic links, OAuth, two-factor — left out, so
 * `crm.inspect().routes` is a true statement about the doors this
 * deployment has.
 *
 * Every route here is reachable by a stranger except the password change,
 * and that is the point of the module: these are the doors. What sits
 * behind them — the team — is `routes/users.ts`, and administrative.
 */
export function authRoutes(crm: CrmInstance): RouteRecord[] {
  const basePath = crm._config.basePath;
  const tags = ["auth"];

  /**
   * The cookie the panel uses, and the token the body carries.
   *
   * Both, deliberately. A browser needs an HttpOnly cookie — a token in
   * `localStorage` is readable by every script on the page — and a test or
   * a CLI needs the string. `Path` is the mount point rather than `/`, so
   * the rest of the application never receives the session.
   */
  const withSession = (result: SignedIn, request: Request): Response =>
    json(
      {
        status: result.status,
        expiresAt: result.expiresAt,
        user: result.user,
        actor: result.actor,
      },
      200,
      {
        "set-cookie": sessionCookie(result.token, result.expiresAt, request, basePath),
        "cache-control": "no-store",
      },
    );

  return [
    {
      method: "POST",
      path: "/auth/setup",
      source: "core",
      handler: async (context) => {
        const body = await readJsonObject(context.request);
        const name = optionalString(body, "name");
        const result = await crm.auth.setup.claim({
          email: requireString(body, "email"),
          password: requireString(body, "password"),
          ...(name === undefined ? {} : { name }),
          ...requestMeta(context.request),
        });
        return withSession(result, context.request);
      },
      openapi: {
        summary: "Claim a CRM that has no accounts",
        description:
          "The one unauthenticated write in the API, and self-closing: creates the first account with the `admin` role and signs it in, and answers 409 once any account exists — including one created by a request that arrived a millisecond earlier, because the count is taken by the statement that does the insert. There is no token, no secret and no CLI alternative.",
        tags,
        security: false,
        requestBody: jsonBody({
          type: "object",
          required: ["email", "password"],
          properties: {
            email: { type: "string", format: "email" },
            password: { type: "string", minLength: 8 },
            name: { type: "string" },
          },
        }),
        responses: {
          "200": okJson(ref("SignedIn"), "A session for the administrator."),
          "409": okJson(ref("Error"), "Somebody got here first. Sign in."),
          "422": okJson(ref("Error"), "The email or the password does not pass."),
        },
      },
    },
    {
      method: "POST",
      path: "/auth/sign-in",
      source: "core",
      handler: async (context) => {
        const body = await readJsonObject(context.request);
        const result = await crm.auth.password.signIn({
          email: requireString(body, "email"),
          password: requireString(body, "password"),
          ...requestMeta(context.request),
        });
        return withSession(result, context.request);
      },
      openapi: {
        summary: "Sign in with email and password",
        description:
          "Wrong credentials are one answer in constant time. Too many of them for one account or from one address inside the lock window is a 429 with `Retry-After`.",
        tags,
        security: false,
        requestBody: jsonBody({
          type: "object",
          required: ["email", "password"],
          properties: {
            email: { type: "string", format: "email" },
            password: { type: "string" },
          },
        }),
        responses: {
          "200": okJson(ref("SignedIn"), "A session."),
          "401": okJson(ref("Error"), "Wrong email or password."),
          "403": okJson(
            ref("Error"),
            "The account is deactivated, or has not accepted its invitation.",
          ),
          "429": okJson(ref("Error"), "Too many attempts; `Retry-After` says when."),
        },
      },
    },
    {
      method: "GET",
      path: "/auth/session",
      source: "core",
      handler: async (context) => {
        // Not an error when absent: "am I signed in" is a question the
        // sign-in screen asks before it has an answer, and a 401 there
        // would put a failure in every browser console on first load.
        const user = await crm.auth.userFor(context.actor);
        return json({ actor: context.actor, user }, 200, { "cache-control": "no-store" });
      },
      openapi: {
        summary: "The current session",
        tags,
        security: false,
        responses: {
          "200": okJson(ref("Session"), "The caller, or `null` for both when anonymous."),
        },
      },
    },
    {
      method: "POST",
      path: "/auth/sign-out",
      source: "core",
      handler: async (context) => {
        const token = sessionToken(context.request);
        if (token) await crm.auth.sessions.revoke(token);
        return noContent({ "set-cookie": clearedCookie(context.request, basePath) });
      },
      openapi: {
        summary: "Sign out",
        description: "Revokes the session server-side and clears the cookie. Idempotent.",
        tags,
        security: false,
        responses: { "204": { description: "The session is gone." } },
      },
    },
    {
      method: "POST",
      path: "/auth/tokens/inspect",
      source: "core",
      handler: async (context) => {
        const body = await readJsonObject(context.request);
        return json(await crm.auth.tokens.inspect(requireString(body, "token")), 200, {
          "cache-control": "no-store",
        });
      },
      openapi: {
        summary: "What an invitation or reset link will do",
        description:
          "For the screen that asks for the password: whose account the link opens and whether it is an invitation or a reset. The token travels in the body so it never lands in an access log.",
        tags,
        security: false,
        requestBody: jsonBody({
          type: "object",
          required: ["token"],
          properties: { token: { type: "string" } },
        }),
        responses: {
          "200": okJson(ref("TokenPreview"), "A live link."),
          "401": okJson(ref("Error"), "Unknown, expired or already used."),
        },
      },
    },
    {
      method: "POST",
      path: "/auth/invite/accept",
      source: "core",
      handler: async (context) => {
        const body = await readJsonObject(context.request);
        const name = optionalString(body, "name");
        const result = await crm.auth.users.acceptInvite({
          token: requireString(body, "token"),
          password: requireString(body, "password"),
          ...(name === undefined ? {} : { name }),
          ...requestMeta(context.request),
        });
        return withSession(result, context.request);
      },
      openapi: {
        summary: "Accept an invitation",
        description:
          "Sets the password, activates the account and signs it in. The email and the role are the invitation's, as the administrator set them; the body cannot change either. The link works once.",
        tags,
        security: false,
        requestBody: jsonBody({
          type: "object",
          required: ["token", "password"],
          properties: {
            token: { type: "string" },
            password: { type: "string", minLength: 8 },
            name: { type: "string" },
          },
        }),
        responses: {
          "200": okJson(ref("SignedIn"), "A session."),
          "401": okJson(ref("Error"), "The invitation is spent, expired or unknown."),
        },
      },
    },
    {
      method: "POST",
      path: "/auth/password/reset",
      source: "core",
      handler: async (context) => {
        const body = await readJsonObject(context.request);
        const result = await crm.auth.password.reset({
          token: requireString(body, "token"),
          password: requireString(body, "password"),
          ...requestMeta(context.request),
        });
        return withSession(result, context.request);
      },
      openapi: {
        summary: "Set a new password with a reset link",
        description:
          "Every existing session of that account ends and a new one opens for the caller. The link works once; an administrator mints it with `POST /users/{id}/reset-password`.",
        tags,
        security: false,
        requestBody: jsonBody({
          type: "object",
          required: ["token", "password"],
          properties: {
            token: { type: "string" },
            password: { type: "string", minLength: 8 },
          },
        }),
        responses: {
          "200": okJson(ref("SignedIn"), "A session."),
          "401": okJson(ref("Error"), "The link is spent, expired or unknown."),
        },
      },
    },
    {
      method: "POST",
      path: "/auth/password/change",
      source: "core",
      handler: async (context) => {
        const actor = requireSession(context.actor);
        const body = await readJsonObject(context.request);
        const keepToken = sessionToken(context.request);
        await crm.auth.password.change({
          userId: actor.id,
          current: requireString(body, "current"),
          password: requireString(body, "password"),
          ...(keepToken === null ? {} : { keepToken }),
        });
        return noContent();
      },
      openapi: {
        summary: "Change your own password",
        description:
          "Needs the current password. Every other session of the account ends; the one making the call stays.",
        tags,
        requestBody: jsonBody({
          type: "object",
          required: ["current", "password"],
          properties: {
            current: { type: "string" },
            password: { type: "string", minLength: 8 },
          },
        }),
        responses: {
          "204": { description: "Changed." },
          "403": okJson(
            ref("Error"),
            "`wrong_password`: the current password is not right; or the caller is an API key.",
          ),
          "422": okJson(ref("Error"), "The new password does not pass."),
        },
      },
    },
  ];
}

/**
 * Where the request came from, for the session row and the audit line.
 *
 * Only what a proxy actually set. Cloudflare sets `cf-connecting-ip` on
 * every request; `x-forwarded-for` covers a local proxy in front of
 * `wrangler dev`.
 */
function requestMeta(request: Request): RequestMeta {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  const ip = request.headers.get("cf-connecting-ip") ?? forwarded ?? null;
  return {
    ip: ip && ip.length > 0 ? ip : null,
    userAgent: request.headers.get("user-agent"),
  };
}

/** `${origin}` of the request, for the links an administrator is handed. */
export function requestOrigin(request: Request): string {
  return new URL(request.url).origin;
}

function sessionToken(request: Request): string | null {
  const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (bearer) return bearer;
  const header = request.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() !== sessionCookieName) continue;
    const value = part.slice(separator + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return null;
}

/**
 * The session cookie.
 *
 * `Secure` is set whenever the request arrived over HTTPS and omitted on
 * plain HTTP — which is only ever `localhost`, where setting it would stop
 * development from working at all. `SameSite=Lax` keeps it off cross-site
 * requests while letting a link into the panel carry it; the Origin check
 * in the handler covers the rest.
 */
function sessionCookie(
  token: string,
  expiresAt: string,
  request: Request,
  basePath: string,
): string {
  return [
    `${sessionCookieName}=${encodeURIComponent(token)}`,
    `Path=${basePath}`,
    `Expires=${new Date(expiresAt).toUTCString()}`,
    "HttpOnly",
    "SameSite=Lax",
    ...(secure(request) ? ["Secure"] : []),
  ].join("; ");
}

function clearedCookie(request: Request, basePath: string): string {
  return [
    `${sessionCookieName}=`,
    `Path=${basePath}`,
    "Max-Age=0",
    "HttpOnly",
    "SameSite=Lax",
    ...(secure(request) ? ["Secure"] : []),
  ].join("; ");
}

function secure(request: Request): boolean {
  return new URL(request.url).protocol === "https:";
}
