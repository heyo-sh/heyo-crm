import { describePanel } from "../../panel";
import type { CrmInstance } from "../../types/instance";
import type { JsonObject } from "../../types/json";
import type { ModelDefinition } from "../../types/models";
import type { RouteRecord } from "../../types/routes";
import { json } from "../respond";
import { okJson } from "../spec";

/**
 * `GET /panel`: the configuration, as data.
 *
 * The panel is one static bundle that has to render every installation, so the
 * first thing it does is ask what this one is: the title, where it is mounted,
 * whether the first account still has to be created, what the caller's role may
 * see, and which models exist and what fields they carry, read from D1 on every
 * call. There is no second place to maintain it.
 *
 * Open to anonymous callers on purpose. It describes the shape of the
 * installation, never its content and never a secret, and the sign-in
 * screen needs the title and `setupRequired` *before* anybody is signed in.
 * The models are only read for a signed-in caller.
 */
export function panelRoutes(crm: CrmInstance): RouteRecord[] {
  return [
    {
      method: "GET",
      path: "/panel",
      source: "core",
      handler: async (context) =>
        json(
          describePanel(crm._config, context.actor, {
            setupRequired: await setupRequired(crm),
            models: context.actor ? await models(crm) : [],
            // Whether ENCRYPTION_KEY resolves, for the Webhooks tab. Only
            // asked for a signed-in caller: the sign-in screen has no use
            // for it, and the answer says something about the deployment.
            webhooksEnabled: context.actor ? await webhooksEnabled(crm) : false,
          }) as unknown as JsonObject,
          200,
          { "cache-control": "no-store" },
        ),
      openapi: {
        summary: "What the panel renders",
        description:
          "Title, mount point, navigation for the caller's role, the models with their fields and schema revision, the field type vocabulary, and whether the first account is still to be created. Public; the per-actor flags are advisory — the engine decides every read and write.",
        tags: ["admin"],
        security: false,
        responses: {
          "200": okJson({ type: "object" }, "The panel's description of this installation."),
        },
      },
    },
  ];
}

/**
 * Degrades to `false` rather than throwing: this is the first request the
 * panel makes, and a database that cannot be counted yet must not replace
 * the sign-in screen with a stack trace. `false` is also the safe side of
 * the mistake — it hides a form rather than opening one.
 */
async function setupRequired(crm: CrmInstance): Promise<boolean> {
  try {
    return await crm.auth.setup.required();
  } catch {
    return false;
  }
}

async function webhooksEnabled(crm: CrmInstance): Promise<boolean> {
  try {
    return await crm.webhooks.enabled();
  } catch {
    return false;
  }
}

/** Same reasoning: a database without the model tables yet shows an empty sidebar, not an error. */
async function models(crm: CrmInstance): Promise<ModelDefinition[]> {
  try {
    return await crm.models.list();
  } catch {
    return [];
  }
}
