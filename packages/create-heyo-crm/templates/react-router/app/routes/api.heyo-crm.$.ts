import { crmHandler } from "@heyo-sh/heyo-crm/react-router";

import { crm } from "../../heyo-crm.config.ts";

/**
 * The whole CRM, mounted. This file never changes again.
 *
 * Everything the CRM answers is behind this one splat route: the panel and
 * its API, the API your SaaS calls, the OpenAPI document, the health check.
 * A screen or an endpoint added in a later release appears here without
 * touching the file.
 *
 * The handler is built inside the function rather than beside it, and that
 * is load-bearing: a route module is compiled into the browser bundle too,
 * with its server exports removed. A `crmHandler(crm)` evaluated at module
 * scope is a side effect the client build cannot drop, so the whole engine
 * would be dragged in front of a browser.
 *
 *   GET  /api/heyo-crm/health
 *   GET  /api/heyo-crm/openapi.json
 *   GET  /api/heyo-crm/admin          ← the panel
 *   POST /api/heyo-crm/v1/events      ← your SaaS
 */
export async function loader(args: { request: Request; context?: unknown }): Promise<Response> {
  return crmHandler(crm).loader(args);
}

export const action = loader;
