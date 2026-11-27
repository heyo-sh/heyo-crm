import type { PanelConfig, PanelModel } from "@heyo-sh/heyo-crm/types";

/**
 * Where a model lives, in the panel and in the API.
 *
 * The built-in Clients model is the product and has a word of its own on
 * both sides: `/clients` in the sidebar, `/clients` in the API, and its own
 * `clients:*` permissions. Every other model the administrator defines is
 * addressed by its slug under a namespace — `/m/<slug>` in the panel and
 * `/records/<slug>` in the API — so a model named "users" or "webhooks" can
 * never shadow a route the engine already answers. The CMS checks for that
 * collision at start-up because its collections are code; the CRM's are
 * created from a form, so the namespace is the check.
 */
export function panelPath(model: PanelModel): string {
  return model.system ? "/clients" : `/m/${model.slug}`;
}

export function apiPath(model: PanelModel): string {
  return model.system ? "/clients" : `/records/${model.slug}`;
}

/**
 * Where a CSV import into a model lives: under the model's own table, so
 * the sidebar keeps that model lit and the trail reads "Clients › Import".
 * Without an id it is the upload; with one, the wizard or the result.
 * There is no index of imports — an import is something done to a table.
 */
export function importPath(model: PanelModel, id?: string): string {
  return `${panelPath(model)}/import${id ? `/${id}` : ""}`;
}

/**
 * The models the sidebar's **Data** tree lists, and the palette offers to
 * go to: every model this account may read, less one whose table is
 * already a place of the role's own — a salesperson's "My clients" is
 * the Clients table, and listing it twice would be two rows for one page.
 */
export function dataModels(config: PanelConfig): PanelModel[] {
  return config.models.filter(
    (model) => model.can.read && !config.navigation.some((item) => item.path === panelPath(model)),
  );
}

/**
 * The saved views a salesperson's sidebar opens.
 *
 * Reserved words under `/clients/`, so the router can tell a view from a
 * record id: an id is `rec_…`, and a view is one of these (as are `new`
 * and `import`, which every model's table has). The engine
 * answers each as a filter it owns; the panel only has
 * to name it in the query string.
 */
export const clientViews: Record<string, { label: string; description: string }> = {
  "to-contact": {
    label: "To contact",
    description: "Clients whose next contact is today or overdue.",
  },
  registered: {
    label: "New registrations",
    description: "Clients who registered in the SaaS in the last seven days.",
  },
};

export function modelBySlug(config: PanelConfig, slug: string | undefined): PanelModel | undefined {
  return config.models.find((model) => model.slug === slug);
}

export function clientsModel(config: PanelConfig): PanelModel | undefined {
  return config.models.find((model) => model.system);
}
