/**
 * `@heyo-sh/heyo-crm`.
 *
 * ```ts
 * import { heyoCrm } from "@heyo-sh/heyo-crm";
 * import { crmUsers } from "@heyo-sh/heyo-crm/auth";
 * import { adminAssets } from "@heyo-sh/heyo-crm-admin";
 *
 * export const crm = heyoCrm({
 *   database,
 *   admin: { path: "/admin", title: "Acme CRM", assets: adminAssets(), auth: crmUsers() },
 * });
 * ```
 *
 * The subpaths carry the rest: `/auth`, `/d1`, `/sqlite`, `/react-router`,
 * `/jobs`, `/webhooks`, `/migrations`, `/query`, `/http`, `/types`.
 */
export {
  defaultAdminPath,
  defaultBasePath,
  defaultMigrationsDirectory,
  heyoCrm,
  systemActor,
} from "./config";
export { CrmConfigError, CrmError } from "./errors";
export { permits, permissionsFor, rolePermissions } from "./access/permissions";
export { createId } from "./ids";
export { parseByteSize, parseDuration } from "./duration";
export { webhookEvents } from "./panel";
export { clientStatuses, lifecycles } from "./models/clients";
export type * from "./types/actor";
export type * from "./types/allocations";
export type * from "./types/config";
export type * from "./types/imports";
export type * from "./types/instance";
export type * from "./types/integration";
export type * from "./types/models";
export type * from "./types/records";
export type * from "./types/timeline";
export type * from "./types/webhooks";
