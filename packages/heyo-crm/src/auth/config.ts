import { parseDuration } from "../duration";
import { CrmConfigError } from "../errors";
import { apiKeyScopes, type ApiKeyScope, type AuthConfig } from "../types/auth";

export interface CrmUsersOptions {
  session?: {
    /** `7d` by default. */
    expiresIn?: string;
  };
  password?: {
    /** 8 by default. */
    minLength?: number;
  };
  signIn?: {
    /** Wrong passwords tolerated inside `lockWindow`. 5 by default. */
    maxAttempts?: number;
    /** `15m` by default. */
    lockWindow?: string;
  };
  invites?: {
    /** `7d` by default. */
    expiresIn?: string;
  };
  passwordReset?: {
    /** `1h` by default. */
    expiresIn?: string;
  };
  apiKeys?: {
    /** On by default: the SaaS integration is the product. */
    enabled?: boolean;
    /** Defaults to every scope. Narrow it to forbid a kind of key entirely. */
    scopes?: ApiKeyScope[];
  };
}

/**
 * The authentication section: `admin.auth: crmUsers({ … })`.
 *
 * Email + password and API keys, and nothing to choose between. The function
 * exists so the configuration reads like the CMS's (`cmsUsers()`), so the
 * defaults live in one place, and so a mistake is a `CrmConfigError` with a
 * path rather than a 500 on the first sign-in.
 */
export function crmUsers(options: CrmUsersOptions = {}): AuthConfig {
  const expiresIn = options.session?.expiresIn ?? "7d";
  parseDuration(expiresIn, "admin.auth.session.expiresIn");

  const minLength = options.password?.minLength ?? 8;
  if (!Number.isInteger(minLength) || minLength < 8) {
    throw new CrmConfigError("admin.auth.password.minLength", "must be an integer of 8 or more");
  }

  const maxAttempts = options.signIn?.maxAttempts ?? 5;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new CrmConfigError("admin.auth.signIn.maxAttempts", "must be a positive integer");
  }
  const lockWindow = options.signIn?.lockWindow ?? "15m";
  parseDuration(lockWindow, "admin.auth.signIn.lockWindow");

  const inviteExpiry = options.invites?.expiresIn ?? "7d";
  parseDuration(inviteExpiry, "admin.auth.invites.expiresIn");
  const resetExpiry = options.passwordReset?.expiresIn ?? "1h";
  parseDuration(resetExpiry, "admin.auth.passwordReset.expiresIn");

  const scopes = options.apiKeys?.scopes ?? [...apiKeyScopes];
  const seen = new Set<string>();
  for (const scope of scopes) {
    if (!apiKeyScopes.includes(scope)) {
      throw new CrmConfigError(
        "admin.auth.apiKeys.scopes",
        `"${scope}" is not a scope; use ${apiKeyScopes.map((entry) => `"${entry}"`).join(", ")}`,
      );
    }
    if (seen.has(scope)) {
      throw new CrmConfigError("admin.auth.apiKeys.scopes", `"${scope}" is listed twice`);
    }
    seen.add(scope);
  }
  if (scopes.length === 0 && options.apiKeys?.enabled !== false) {
    throw new CrmConfigError(
      "admin.auth.apiKeys.scopes",
      "a key with no possible scope cannot do anything; list a scope or set enabled: false",
    );
  }

  return {
    session: { expiresIn },
    password: { minLength },
    signIn: { maxAttempts, lockWindow },
    invites: { expiresIn: inviteExpiry },
    passwordReset: { expiresIn: resetExpiry },
    apiKeys: { enabled: options.apiKeys?.enabled ?? true, scopes },
  };
}
