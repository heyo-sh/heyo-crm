import { crmQueue, crmScheduled, type ExecutionContextLike } from "@heyo-sh/heyo-crm/jobs";
import { createRequestHandler } from "react-router";

import { crm } from "../heyo-crm.config.ts";

const handleRequest = createRequestHandler(
  () => import("virtual:react-router/server-build"),
  import.meta.env.MODE,
);

/**
 * The Worker: one of them handles everything.
 *
 * `fetch` is React Router's, which reaches the CRM through the splat route.
 * `scheduled` is the cron in `wrangler.json`: every minute the outbox is
 * drained to your webhooks, and once a day the import files past their
 * retention are deleted. `queue` is the consumer for import batches, with
 * the dead letter queue catching what fails five times.
 *
 * `crmScheduled` and `crmQueue` use `waitUntil`, so delivering the outbox
 * is allowed to outlive the handler instead of being killed mid-webhook.
 */
export default {
  fetch(request: Request, env: Record<string, unknown>, ctx: ExecutionContextLike) {
    // The bindings and secrets, handed to `heyo-crm.config.ts`. It also
    // reads `cloudflare:workers` when that resolves; this is the half that
    // works in every build.
    (globalThis as { __heyoCloudflareEnv?: unknown }).__heyoCloudflareEnv = env;
    return handleRequest(request, { cloudflare: { env, ctx } });
  },
  scheduled: crmScheduled(crm, {
    crons: {
      // The daily trigger runs only the retention sweep; the minute trigger
      // runs everything else and drains the outbox.
      "0 3 * * *": { only: ["file-retention"] },
    },
  }),
  queue: crmQueue(crm),
};
