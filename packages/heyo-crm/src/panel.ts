import { allocationLimit } from "./engine/allocations";
import { describeFieldTypes } from "./fields";
import { toPanelModel } from "./models/describe";
import type { Actor, RecordScope, Role } from "./types/actor";
import type { ResolvedCrmConfig } from "./types/config";
import type { ModelDefinition } from "./types/models";
import type { PanelConfig, PanelNavItem } from "./types/panel";

/**
 * What `GET /panel` answers.
 *
 * The navigation is decided here, on the server, from the caller's role —
 * not assembled in the browser from a permission list. The panel draws what
 * it is given, and a salesperson's bundle therefore never contains a link
 * it has to hide. The models are the rows the administrator created, read
 * from D1 by the route and described here with the `can` flags this caller
 * gets; the built-in Clients model is pinned first by its `system` flag.
 */
export function describePanel(
  config: ResolvedCrmConfig,
  actor: Actor | null,
  options: { setupRequired: boolean; models: ModelDefinition[]; webhooksEnabled: boolean },
): PanelConfig {
  const role = actor?.role ?? null;
  return {
    title: config.admin.title,
    basePath: config.basePath,
    panelPath: `${config.basePath}${config.admin.path}`,
    auth: {
      setupRequired: options.setupRequired,
      apiKeys: config.admin.auth.apiKeys.enabled,
      apiKeyScopes: [...config.admin.auth.apiKeys.scopes],
    },
    webhooks: { events: [...webhookEvents], enabled: options.webhooksEnabled },
    integration: {
      createClientsFromEvents: config.integration.createClientsFromEvents,
      apiFields: [...config.integration.apiFields],
    },
    imports: {
      enabled: config.imports.enabled,
      maxFileSize: config.imports.maxFileSize,
      maxRows: config.imports.maxRows,
      retention: config.imports.retention,
    },
    allocations: { limit: allocationLimit },
    navigation: role ? navigationFor(role, actor?.scope ?? "own") : [],
    role,
    models: actor
      ? options.models
          .filter((model) => model.archivedAt === null)
          .map((model) => toPanelModel(model, actor))
      : [],
    fieldTypes: describeFieldTypes(),
  };
}

/**
 * What a receiver may subscribe to: the `client.*` family. Listed here
 * rather than in the webhook layer so the subscription dialog and the
 * delivery code read one list.
 */
export const webhookEvents = [
  "client.assigned",
  "client.unassigned",
  "client.reassigned",
  "client.updated",
  "client.archived",
] as const;

/**
 * The sidebar, per role.
 *
 * Built like the Heyo CMS sidebar: few places, and the administrative ones
 * folded into **Settings**, which is one entry whose screen carries its
 * tabs.
 *
 * - **Home** is the shell's, as in the CMS: for an administrator it is the
 *   team's numbers, the pool and the recent activity.
 * - **Data** is the shell's too, drawn from `models` the way the CMS draws
 *   its Content tree from the collections: Clients first, then every model
 *   the administrator defined. Importing a CSV is a button on a model's
 *   table, not a place of its own.
 * - **Settings**: Team, Models, API keys, Events (the SaaS's log, with
 *   what waits for a decision), Webhooks and Activity, as tabs.
 *
 * A salesperson: My clients, To contact, New registrations — and nothing
 * administrative, not even greyed out. Their Data tree leaves Clients out,
 * because "My clients" already is that table. One whose reach an
 * administrator widened to every record reads "Clients" instead: the table
 * is no longer theirs alone, and the sidebar should not say it is.
 */
function navigationFor(role: Role, scope: RecordScope): PanelNavItem[] {
  if (role === "sales") {
    return [
      {
        key: "my-clients",
        label: scope === "all" ? "Clients" : "My clients",
        path: "/clients",
        icon: "users",
      },
      {
        key: "to-contact",
        label: "To contact",
        path: "/clients/to-contact",
        icon: "phone",
      },
      {
        key: "new-registrations",
        label: "New registrations",
        path: "/clients/registered",
        icon: "user-check",
      },
    ];
  }
  return [
    {
      key: "settings",
      label: "Settings",
      path: "/settings",
      icon: "settings",
      children: settingsTabs.map((tab) => ({ ...tab, path: `/settings/${tab.key}` })),
    },
  ];
}

/** Settings → its tabs, in the order the strip draws them. */
const settingsTabs = [
  { key: "team", label: "Team", icon: "users-group" },
  { key: "models", label: "Models", icon: "schema" },
  { key: "api", label: "API keys", icon: "key" },
  { key: "events", label: "Events", icon: "bolt" },
  { key: "webhooks", label: "Webhooks", icon: "webhook" },
  { key: "activity", label: "Activity", icon: "activity" },
] as const;
