/**
 * `@heyo-sh/heyo-crm/auth`.
 *
 * `crmUsers()` is the configuration builder; the rest is what a seed
 * script or a test needs to create accounts and credentials the same way
 * the panel does — through `crm.auth`, with the same hashes, the same
 * sessions and the same audit lines.
 */
export { crmUsers, type CrmUsersOptions } from "./auth/config";
export { hashPassword, hashToken, randomToken, verifyPassword } from "./auth/crypto";
export {
  apiKeyPrefix,
  createAuth,
  normaliseEmail,
  sessionCookieName,
  toUser,
} from "./auth/service";
export { sessionCleanupJob, tokenCleanupJob } from "./auth/cleanup";
export { apiKeyScopes, userStatuses } from "./types/auth";
export type * from "./types/auth";
