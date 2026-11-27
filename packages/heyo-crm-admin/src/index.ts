import type { AdminAssets } from "@heyo-sh/heyo-crm/types";

import { createAdminAssets, type AdminAssetsOptions } from "./assets";
import { bundle } from "./bundle";

/**
 * `@heyo-sh/heyo-crm-admin`: the panel.
 *
 * ```ts
 * import { adminAssets } from "@heyo-sh/heyo-crm-admin";
 *
 * heyoCrm({
 *   admin: { path: "/admin", assets: adminAssets() },
 *   // …
 * });
 * ```
 *
 * One function, because there is one decision to make: whether the panel is
 * installed. Everything else it needs — the models, the fields, what the
 * caller's role may see — it asks the API for at runtime through
 * `GET /panel`, so the bundle is the same bytes in every deployment and a
 * model an administrator adds is visible on the next page load rather than
 * after a rebuild.
 *
 * The package has no runtime dependencies. React, heyo-ui and the rest are
 * compiled into the bundle, which is the only honest way to ship a panel
 * that has to run inside a Worker.
 */
export function adminAssets(options: AdminAssetsOptions = {}): AdminAssets {
  return createAdminAssets(bundle, options);
}

export { createAdminAssets } from "./assets";
export type { AdminAssetsOptions, PanelBundle, PanelBundleFile } from "./assets";
