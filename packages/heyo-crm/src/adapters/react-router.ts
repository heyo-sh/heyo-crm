import { boundWaitUntil, handle as respond, type HandlerLike, type WaitUntil } from "./deliver";

/**
 * React Router, framework mode.
 *
 * ```ts
 * // app/routes/api.heyo-crm.$.ts
 * import { crmHandler } from "@heyo-sh/heyo-crm/react-router";
 * import { crm } from "../../heyo-crm.config";
 *
 * export const { loader, action } = crmHandler(crm);
 * ```
 *
 * Two exports rather than seven: React Router routes reads through `loader`
 * and everything else through `action`, so the CRM needs both and the
 * method dispatch happens inside the handler where it already lives.
 */
export type { HandlerLike } from "./deliver";

export interface DataFunctionArgs {
  request: Request;
  /**
   * The load context. On Cloudflare the template puts the Worker's execution
   * context at `context.cloudflare.ctx`, and its `waitUntil` is used.
   */
  context?: unknown;
}

export interface ReactRouterHandlerOptions {
  /** For a platform whose `waitUntil` is not in the load context. */
  waitUntil?: WaitUntil;
}

export type DataFunction = (args: DataFunctionArgs) => Promise<Response>;

export interface ReactRouterRouteHandlers {
  loader: DataFunction;
  action: DataFunction;
}

export function crmHandler(
  crm: HandlerLike,
  options: ReactRouterHandlerOptions = {},
): ReactRouterRouteHandlers {
  const handle: DataFunction = ({ request, context }) =>
    respond(
      crm,
      request,
      options.waitUntil ??
        boundWaitUntil(
          (context as { cloudflare?: { ctx?: unknown } } | undefined)?.cloudflare?.ctx,
        ),
    );
  return { loader: handle, action: handle };
}
