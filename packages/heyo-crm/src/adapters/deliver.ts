import type { CrmHandler } from "../types/instance";

/** What an adapter needs from the instance: the handler, and the outbox. */
export interface HandlerLike {
  handler: CrmHandler;
  /** `crm.drainEvents`, for delivering a write's events through `waitUntil`. */
  drainEvents?: (limit?: number) => Promise<number>;
}

export type WaitUntil = (promise: Promise<unknown>) => void;

const safeMethods = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * `crm.handler(request)`, and then the platform's `waitUntil` for a write.
 *
 * A Worker may freeze the moment the response is sent, leaving the webhook
 * a write just queued for the next request or the next cron; handing the
 * outbox drain to `waitUntil` keeps it alive. Reads have nothing to deliver
 * and a drain costs a query, so only the methods that write ask for one.
 *
 * Here rather than in `crm.handler`: a second parameter on the handler
 * would meet whatever a framework passes there and fail its type check.
 */
export async function handle(
  crm: HandlerLike,
  request: Request,
  waitUntil: WaitUntil | undefined,
): Promise<Response> {
  const response = await crm.handler(request);
  if (waitUntil && crm.drainEvents && !safeMethods.has(request.method)) {
    waitUntil(crm.drainEvents().catch(() => 0));
  }
  return response;
}

/** `context.waitUntil`, bound to its context, when the context has one. */
export function boundWaitUntil(context: unknown): WaitUntil | undefined {
  const target = context as { waitUntil?: WaitUntil } | null | undefined;
  const waitUntil = target?.waitUntil;
  return typeof waitUntil === "function" ? waitUntil.bind(target) : undefined;
}
