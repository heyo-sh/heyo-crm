import type { Actor, RecordAccess, RecordScope, Role } from "./actor";

/**
 * The authentication section of the configuration (`crmUsers()`).
 *
 * Email and password, sessions in D1, API keys with scopes. Nothing else:
 * OAuth, TOTP and magic links exist in Heyo CMS and are deliberately not
 * ported — a CRM with two roles and an administrator who invites every user
 * has no login problem those would solve.
 */
export interface AuthConfig {
  session: {
    /** `7d`, `12h`. How long a sign-in lasts. */
    expiresIn: string;
  };
  password: {
    /** Characters. 8 by default. */
    minLength: number;
  };
  signIn: {
    /**
     * Wrong passwords tolerated per account and per address inside
     * `lockWindow` before sign-in answers 429. 5 by default.
     */
    maxAttempts: number;
    /** `15m` by default. */
    lockWindow: string;
  };
  invites: {
    /** How long an invitation link works. `7d` by default. */
    expiresIn: string;
  };
  passwordReset: {
    /** How long a reset link works. `1h` by default. */
    expiresIn: string;
  };
  apiKeys: {
    enabled: boolean;
    /** The scopes a key may be issued with. A key can never widen them. */
    scopes: ApiKeyScope[];
  };
}

/**
 * What a SaaS key may be allowed to do.
 *
 * Three, fixed. A key never allocates clients, never changes a role and
 * never reads somebody else's secret — none of those is a scope, so none of
 * them can be granted by mistake.
 */
export type ApiKeyScope = "clients:read" | "clients:write" | "events:write";

export const apiKeyScopes: readonly ApiKeyScope[] = [
  "clients:read",
  "clients:write",
  "events:write",
];

export type UserStatus = "active" | "invited" | "disabled";

export const userStatuses: readonly UserStatus[] = ["active", "invited", "disabled"];

export interface CrmUser {
  id: string;
  email: string;
  name: string | null;
  role: Role;
  status: UserStatus;
  /**
   * What a salesperson may do with what they see, and what they see:
   * `edit`/`read` and `own`/`all`. An administrator's are `edit` and `all`
   * whatever is stored, because nothing narrows an administrator.
   */
  access: RecordAccess;
  scope: RecordScope;
  lastLoginAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * An API key as the panel lists it: never the key itself.
 *
 * `prefix` and `last4` are what an administrator recognises a key by; the
 * server keeps a hash. `issue` answers the full value exactly once.
 */
export interface ApiKeyRecord {
  id: string;
  name: string;
  prefix: string;
  last4: string;
  scopes: ApiKeyScope[];
  createdBy: string | null;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface IssuedApiKey extends ApiKeyRecord {
  /** Shown once and never recoverable. */
  key: string;
}

export interface ApiKeyIssueInput {
  name: string;
  scopes: ApiKeyScope[];
  /** `30d`; unset means the key does not expire. */
  expiresIn?: string;
}

/**
 * What a request knows about its sender, for the session row and the audit
 * line. Only what a proxy actually set: inventing an address from the
 * socket would make every record read as the load balancer.
 */
export interface RequestMeta {
  ip?: string | null;
  userAgent?: string | null;
}

/** A session that has just been opened. */
export interface SignedIn {
  status: "signed-in";
  /** The session secret; the HTTP layer puts it in the cookie. */
  token: string;
  expiresAt: string;
  user: CrmUser;
  actor: Actor;
}

/**
 * A single-use link, as the administrator receives it.
 *
 * The CRM never sends email, so the token comes back to the person who
 * asked for it and nowhere else. `url` is complete and clickable; `token`
 * is the same secret for a client that builds its own link.
 */
export interface IssuedLink {
  token: string;
  url: string;
  expiresAt: string;
}

export interface InviteResult extends IssuedLink {
  user: CrmUser;
}

/**
 * What the person holding a link is told before they use it: whose account
 * it opens and what it will do. Never the token's hash, never the user id.
 */
export interface TokenPreview {
  kind: "invite" | "reset";
  email: string;
  name: string | null;
  role: Role;
  expiresAt: string;
}

export interface UserUpdate {
  name?: string | null;
  role?: Role;
  status?: "active" | "disabled";
  access?: RecordAccess;
  scope?: RecordScope;
}

/**
 * A team member as a team member field shows them: a name to choose, and
 * nothing about the account behind it. What `GET /members` answers, so a
 * salesperson's form can name a colleague without `users:read`.
 */
export interface CrmMember {
  id: string;
  name: string | null;
  email: string;
  role: Role;
}

export interface UserListArgs {
  status?: UserStatus;
  search?: string;
  limit?: number;
  offset?: number;
}

/**
 * `crm.auth`: every operation on accounts and credentials.
 *
 * One implementation behind the panel, the CLI and a seed script, so a user
 * created by any of them has the same hashed password, the same session
 * rules and the same audit line. Ported from Heyo CMS with the methods a
 * two-role CRM has no use for removed.
 */
export interface CrmAuth {
  /**
   * Who is calling, or `null`.
   *
   * Reads the session cookie or a `Bearer` token. A credential that does
   * not resolve is anonymous, not a 401: endpoints that need somebody say
   * so themselves. A credential that resolves to a disabled account throws,
   * because that is a denial the caller must see.
   */
  actorFromRequest(request: Request): Promise<Actor | null>;
  /** The user behind a session actor, for the panel's account menu. */
  userFor(actor: Actor | null): Promise<CrmUser | null>;

  setup: {
    /**
     * Whether the first account still has to be created.
     *
     * True until any user exists — any, not any active one: deactivating
     * every salesperson must never reopen registration. The route that
     * creates the account counts again inside the statement that inserts
     * it, so two browsers racing for the first account cannot both win.
     */
    required(): Promise<boolean>;
    /** Creates the administrator and signs it in. 409 once any account exists. */
    claim(
      args: { email: string; password: string; name?: string } & RequestMeta,
    ): Promise<SignedIn>;
  };

  sessions: {
    /** Ends one session by its token. Idempotent. */
    revoke(token: string): Promise<boolean>;
    /** Ends every session of a user. Returns how many. */
    revokeAll(userId: string, options?: { except?: string }): Promise<number>;
  };

  password: {
    signIn(args: { email: string; password: string } & RequestMeta): Promise<SignedIn>;
    /** Needs the current password; ends every other session of the user. */
    change(args: {
      userId: string;
      current: string;
      password: string;
      keepToken?: string;
    }): Promise<void>;
    /** An administrator mints a reset link for somebody else. */
    requestReset(args: { userId: string; actor: Actor; origin: string }): Promise<IssuedLink>;
    /** Sets the password with a reset link, ends every session, opens a new one. */
    reset(args: { token: string; password: string } & RequestMeta): Promise<SignedIn>;
  };

  tokens: {
    /** What a link will do, for the screen that asks for the password. */
    inspect(token: string): Promise<TokenPreview>;
  };

  users: {
    list(args?: UserListArgs): Promise<{ users: CrmUser[]; total: number }>;
    get(id: string): Promise<CrmUser | null>;
    /** Creates an `invited` account and returns its single-use link. */
    invite(args: {
      email: string;
      role: Role;
      name?: string;
      access?: RecordAccess;
      scope?: RecordScope;
      actor: Actor;
      origin: string;
    }): Promise<InviteResult>;
    /** Sets the password, activates the account, signs it in. */
    acceptInvite(
      args: { token: string; password: string; name?: string } & RequestMeta,
    ): Promise<SignedIn>;
    /** The active accounts, by name, for a team member field. */
    members(): Promise<CrmMember[]>;
    /**
     * Role, status, name, and a salesperson's access and scope.
     *
     * Deactivation ends every session at once. Access and scope apply from
     * the person's next request: the actor is read from the row each time. The last active
     * administrator cannot be deactivated or demoted, and the check is in
     * the same statement as the change, so two requests cannot both pass.
     */
    update(id: string, changes: UserUpdate, actor: Actor): Promise<CrmUser>;
    /** Removes an `invited` or `disabled` account. Deactivate an active one first. */
    remove(id: string, actor: Actor): Promise<void>;
  };

  /**
   * The keys the SaaS calls with.
   *
   * Every operation needs an administrator's session: a key that could
   * issue a key would turn a leaked read-only key into a permanent
   * foothold, which is why `apikeys:*` is not a scope. The value is in the
   * answer to `issue` and `rotate` and nowhere else; the row keeps a hash.
   */
  apiKeys: {
    list(): Promise<ApiKeyRecord[]>;
    issue(input: ApiKeyIssueInput, actor: Actor): Promise<IssuedApiKey>;
    /** A new key with the old one's name and scopes; the old one is revoked in the same batch. */
    rotate(id: string, actor: Actor): Promise<IssuedApiKey>;
    /** Immediate. Every request still carrying the key answers 401 from now on. */
    revoke(id: string, actor: Actor): Promise<void>;
  };
}
