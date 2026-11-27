import { CrmError } from "../errors";
import type { Actor } from "../types/actor";
import type { CrmHandler, CrmInstance, RouteInspection } from "../types/instance";
import type { JsonObject } from "../types/json";
import type { HttpHook, HttpHookContext, RouteContext, RouteRecord } from "../types/routes";
import { buildOpenApi } from "./openapi";
import { errorResponse, json, readJson, text } from "./respond";
import { Router } from "./router";
import { adminRoutes, openApiRoute } from "./routes/admin";
import { activityRoutes } from "./routes/activity";
import { allocationRoutes } from "./routes/allocations";
import { apiKeyRoutes } from "./routes/api-keys";
import { authRoutes } from "./routes/auth";
import { eventRoutes } from "./routes/events";
import { importRoutes } from "./routes/imports";
import { modelRoutes } from "./routes/models";
import { panelRoutes } from "./routes/panel";
import { recordRoutes } from "./routes/records";
import { saasRoutes } from "./routes/saas";
import { healthRoutes, jobRoutes } from "./routes/system";
import { userRoutes } from "./routes/users";
import { webhookRoutes } from "./routes/webhooks";

/**
 * `crm.handler`: the only HTTP contract in the product.
 *
 * `basePath` is stripped and the rest is matched: one catch-all route in
 * React Router mounts the API, the panel and everything added later, and a
 * route added to the engine tomorrow needs no change in the application.
 *
 * The order inside a request is fixed and worth knowing:
 *
 * 1. the path is resolved against `basePath`,
 * 2. the Origin is checked for browser writes,
 * 3. the caller is resolved from the cookie or the `Authorization` header,
 * 4. `hooks.before` run, and may answer instead of the route,
 * 5. the route's own middleware wrap the handler,
 * 6. `hooks.after` see the response and may add to it.
 *
 * Authentication is resolved before the hooks because a rate limiter that
 * cannot tell an administrator from a stranger is a rate limiter on the
 * wrong thing.
 */
export interface CrmHttp {
  handler: CrmHandler;
  /** What `crm.inspect().routes` prints. */
  routes(): RouteInspection[];
  /** The generated document, memoised. */
  openapi(): JsonObject;
}

export function createCrmHttp(crm: CrmInstance): CrmHttp {
  const config = crm._config;
  const basePath = config.basePath;
  const router = new Router();

  let document: JsonObject | undefined;
  const openapi = (): JsonObject => {
    document ??= buildOpenApi(crm, router.list());
    return document;
  };

  for (const route of coreRoutes(crm)) router.add(route);
  // Last, so the document it describes contains every other route; the
  // generation itself is deferred to the first request.
  router.add(openApiRoute(openapi));

  const before = sortHooks(config.hooks?.before ?? []);
  const after = sortHooks(config.hooks?.after ?? []);

  const handler: CrmHandler = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const path = stripBasePath(url.pathname, basePath);

    if (path === null) {
      // The catch-all is mounted somewhere else, or the application
      // forwarded a request that was never ours. Saying so beats a 404 that
      // looks like a missing endpoint.
      return json(
        {
          error: {
            message: `This handler serves ${basePath}; the request was for ${url.pathname}.`,
            code: "outside_base_path",
            status: 404,
          },
        },
        404,
      );
    }

    let actor: Actor | null = null;
    const meta: Record<string, unknown> = {};
    let response: Response | undefined;

    try {
      assertRequestOrigin(request);
      actor = await resolveActor(crm, request);
      const hookContext: HttpHookContext = {
        request,
        path,
        method: request.method,
        headers: request.headers,
        actor,
        crm,
        meta,
      };
      for (const hook of before) {
        if (!hook.matcher(hookContext)) continue;
        const answer = await hook.handler(hookContext);
        if (answer instanceof Response) {
          response = answer;
          break;
        }
      }

      response ??= await dispatch({ crm, router, request, url, path, actor, meta });
    } catch (error) {
      response = errorResponse(error);
    }

    if (after.length === 0) return response;
    return runAfterHooks({ after, crm, request, path, actor, meta, response });
  };

  return {
    handler,
    routes: () => router.routes(basePath),
    openapi,
  };
}

interface DispatchOptions {
  crm: CrmInstance;
  router: Router;
  request: Request;
  url: URL;
  path: string;
  actor: Actor | null;
  meta: Record<string, unknown>;
}

async function dispatch(options: DispatchOptions): Promise<Response> {
  const { crm, router, request, url, path, actor, meta } = options;
  const match = router.match(request.method, path);

  if (match.kind === "method-not-allowed") {
    return json(
      {
        error: {
          message: `${request.method} is not allowed on ${path}.`,
          code: "method_not_allowed",
          status: 405,
        },
      },
      405,
      { allow: [...match.allowed, "OPTIONS"].join(", ") },
    );
  }
  if (match.kind === "not-found") {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { allow: "OPTIONS" } });
    }
    return json(
      {
        error: {
          message: `No route for ${request.method} ${path}.`,
          code: "not_found",
          status: 404,
        },
      },
      404,
    );
  }

  const context: RouteContext = {
    request,
    params: match.params,
    query: url.searchParams,
    actor,
    crm,
    database: () => crm.database(),
    body: () => readJson(request),
    meta,
    json: (body, status) => json(body, status),
    text: (body, status) => text(body, status),
  };

  const response = await invoke(match.route, context);

  // HEAD is matched against GET; the body has to go, the headers stay.
  if (request.method === "HEAD") {
    return new Response(null, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }
  return response;
}

/** The route's own middleware, innermost last, around the handler. */
function invoke(route: RouteRecord, context: RouteContext): Promise<Response> {
  const middleware = route.middleware ?? [];
  let index = -1;

  const next = async (): Promise<Response> => {
    index += 1;
    const current = middleware[index];
    if (!current) return route.handler(context);
    return current(context, next);
  };
  return next();
}

interface AfterOptions {
  after: HttpHook[];
  crm: CrmInstance;
  request: Request;
  path: string;
  actor: Actor | null;
  meta: Record<string, unknown>;
  response: Response;
}

/**
 * `hooks.after`, with headers they can actually write to.
 *
 * The headers of an existing `Response` are not reliably mutable across
 * runtimes, so the hooks are handed a copy and the response is rebuilt from
 * it. Only when there are hooks: rebuilding every response to support a
 * feature nobody configured would be a cost on every request.
 */
async function runAfterHooks(options: AfterOptions): Promise<Response> {
  const { after, crm, request, path, actor, meta, response } = options;
  const headers = new Headers(response.headers);
  const context: HttpHookContext = {
    request,
    path,
    method: request.method,
    headers,
    status: response.status,
    actor,
    crm,
    meta,
  };

  try {
    for (const hook of after) {
      if (!hook.matcher(context)) continue;
      const answer = await hook.handler(context);
      if (answer instanceof Response) return answer;
    }
  } catch (error) {
    return errorResponse(error);
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function coreRoutes(crm: CrmInstance): RouteRecord[] {
  return [
    ...healthRoutes(crm),
    ...authRoutes(crm),
    ...userRoutes(crm),
    ...apiKeyRoutes(crm),
    ...webhookRoutes(crm),
    ...jobRoutes(crm),
    ...panelRoutes(crm),
    ...modelRoutes(crm),
    ...recordRoutes(crm),
    ...importRoutes(crm),
    ...allocationRoutes(crm),
    ...eventRoutes(crm),
    ...activityRoutes(crm),
    ...saasRoutes(crm),
    ...adminRoutes(crm),
  ];
}

/**
 * Who is calling, or nobody.
 *
 * A credential that does not resolve is an anonymous caller rather than a
 * 401: a stale cookie on `GET /panel` should serve the sign-in screen, and
 * the endpoints that need somebody say so themselves.
 */
async function resolveActor(crm: CrmInstance, request: Request): Promise<Actor | null> {
  try {
    return await crm.auth.actorFromRequest(request);
  } catch (error) {
    // Only invalid credentials degrade to anonymous. Database failures or
    // explicit account denials must go through the HTTP error boundary.
    if (error instanceof CrmError && error.status === 401) return null;
    throw error;
  }
}

/**
 * The mount point, removed.
 *
 * `/api/heyo-crm/clients` under `/api/heyo-crm` is `/clients`; the base
 * path itself is `/`. A path that merely starts with the same characters —
 * `/api/heyo-crm-staging` — is not ours, which is why the boundary is
 * checked rather than the prefix.
 */
function stripBasePath(pathname: string, basePath: string): string | null {
  if (basePath === "/") return pathname;
  if (!pathname.startsWith(basePath)) return null;
  const rest = pathname.slice(basePath.length);
  if (rest.length === 0) return "/";
  if (!rest.startsWith("/")) return null;
  return rest;
}

/**
 * SameSite alone does not cover sibling origins on the same site. Browser
 * writes (including sign-in) must come from this origin. Explicit bearer
 * clients — the SaaS — and non-browser callers without Origin remain
 * supported; no CORS permission is implied. Checked before auth or hooks
 * perform any side effect.
 */
function assertRequestOrigin(request: Request): void {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return;
  if (/^Bearer\s+\S+/i.test(request.headers.get("authorization") ?? "")) return;
  const origin = request.headers.get("origin");
  if (
    (origin !== null && origin !== new URL(request.url).origin) ||
    request.headers.get("sec-fetch-site") === "cross-site"
  ) {
    throw CrmError.forbidden("Cross-origin browser writes are not allowed.");
  }
}

/** Lower priority first; ties keep their order. */
function sortHooks(hooks: HttpHook[]): HttpHook[] {
  return [...hooks]
    .map((hook, index) => ({ hook, index }))
    .sort((a, b) => (a.hook.priority ?? 100) - (b.hook.priority ?? 100) || a.index - b.index)
    .map((entry) => entry.hook);
}
