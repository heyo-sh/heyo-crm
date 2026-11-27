import type { Actor } from "./actor";
import type { DatabaseAdapter } from "./database";
import type { CrmInstance } from "./instance";
import type { JsonObject } from "./json";

/**
 * What a route handler receives.
 *
 * Deliberately not a third-party router's context. The router inside the
 * engine is the engine's own (ported from Heyo CMS): a route that only ever
 * needs `Request` and the matched parameters has no business importing one,
 * and the handler is part of the public contract of `crm.handler`.
 */
export interface RouteContext {
  request: Request;
  /** Path parameters, e.g. `{ id: "rec_1" }` for `/clients/:id`. */
  params: Record<string, string>;
  query: URLSearchParams;
  actor: Actor | null;
  crm: CrmInstance;
  /**
   * The adapter, built on first use.
   *
   * A function rather than a resolved value: a route that serves a bundled
   * asset or the OpenAPI document must not open a connection, and a D1
   * binding only exists inside a request in the first place.
   */
  database(): Promise<DatabaseAdapter>;
  /** The parsed JSON body. Throws a 400 `CrmError` when it is not JSON. */
  body(): Promise<unknown>;
  /** Shared with the HTTP hooks that run around this request. */
  meta: Record<string, unknown>;
  json(body: unknown, status?: number): Response;
  text(body: string, status?: number): Response;
}

export type RouteMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

/**
 * An OpenAPI fragment carried by a route into the generated document.
 *
 * Attached to the route rather than written in a separate file, which is
 * what makes an undocumented endpoint impossible: the generator reads the
 * router, so a route that forgot its fragment shows up as one in the
 * document.
 */
export interface OpenApiRouteSpec {
  summary?: string;
  description?: string;
  tags?: string[];
  /** Query and path parameters, as OpenAPI parameter objects. */
  parameters?: JsonObject[];
  requestBody?: JsonObject;
  responses?: JsonObject;
  /** `false` marks a route that needs no credentials, e.g. a sign-in. */
  security?: boolean;
}

export type RouteHandler = (context: RouteContext) => Response | Promise<Response>;

export type RouteMiddleware = (
  context: RouteContext,
  next: () => Promise<Response>,
) => Promise<Response>;

export interface RouteRecord {
  method: RouteMethod;
  /** Relative to `basePath`: `/clients/:id`, `/admin/*`. */
  path: string;
  /** `core`, or the name of the module that registered it. */
  source: string;
  handler: RouteHandler;
  middleware?: RouteMiddleware[];
  openapi?: OpenApiRouteSpec;
}

/**
 * A hook around every HTTP request, before or after the route.
 *
 * The one extension point the HTTP layer has. A `before` hook may answer
 * instead of the route — which is how a rate limit on sign-in is written
 * without a second middleware concept — and an `after` hook sees the
 * response and may add headers to it.
 */
export interface HttpHookContext {
  request: Request;
  /** Below `basePath`: `/clients`, not `/api/heyo-crm/clients`. */
  path: string;
  method: string;
  /** Request headers before the route; a writable copy of the response's after. */
  headers: Headers;
  /** The response status, on `after` hooks only. */
  status?: number;
  actor: Actor | null;
  crm: CrmInstance;
  meta: Record<string, unknown>;
}

export interface HttpHook {
  matcher: (context: HttpHookContext) => boolean;
  handler: (
    context: HttpHookContext,
  ) => Response | undefined | void | Promise<Response | undefined | void>;
  /** Lower runs first. Defaults to 100. */
  priority?: number;
}
