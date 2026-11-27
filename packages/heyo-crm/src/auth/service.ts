import { permissionsFor, permissionsForScopes, permits } from "../access/permissions";
import { sqliteDialect } from "../db/sql/dialect";
import { auditRow, auditTable, recordAudit } from "../engine/audit";
import { Outbox, outboxTable } from "../engine/outbox";
import { toIso } from "../engine/rows";
import { CrmError } from "../errors";
import { createId } from "../ids";
import { parseDuration } from "../duration";
import { and, eq, gt, like, ne, or, orderBy } from "../query";
import { systemTables } from "../schema/system";
import {
  recordAccesses,
  recordScopes,
  roles,
  type Actor,
  type RecordAccess,
  type RecordScope,
  type Role,
} from "../types/actor";
import {
  apiKeyScopes,
  type ApiKeyRecord,
  type ApiKeyScope,
  type CrmAuth,
  type CrmMember,
  type CrmUser,
  type InviteResult,
  type IssuedApiKey,
  type IssuedLink,
  type RequestMeta,
  type SignedIn,
  type TokenPreview,
  type UserStatus,
} from "../types/auth";
import type { ResolvedCrmConfig } from "../types/config";
import type { DatabaseAdapter, SqlStatement } from "../types/database";
import type { EventMeta, PendingEvent } from "../types/instance";
import type { Row, Tx, Where } from "../types/query";
import type { ColumnType } from "../types/schema";
import { hashPassword, hashToken, randomToken, verifyPassword } from "./crypto";

export const sessionCookieName = "heyo_crm_session";
/** What an API key starts with, so one header can carry either credential. */
export const apiKeyPrefix = "crm_";

const usersTable = "users";
const sessionsTable = "sessions";
const invitationsTable = "invitations";
const apiKeysTable = "api_keys";

/** What a failed sign-in is filed under, so the lockout can count it. */
const signInSubject = "sign-in";
const maxPasswordLength = 1024;
const emailFormat = /^[^@\s]+@[^@\s.]+\.[^@\s]+$/;

export interface AuthDependencies {
  config: ResolvedCrmConfig;
  database(): Promise<DatabaseAdapter>;
  now?: () => Date;
}

/**
 * Accounts, sessions, invitations, resets: `crm.auth`.
 *
 * Ported from Heyo CMS with the methods a two-role CRM does not need taken
 * out, and with one thing added: the operations whose correctness depends
 * on two statements agreeing — the first account, the last administrator,
 * deactivation — are written as `batch()`es of raw SQL whose *conditions*
 * live in the statements. D1 has no interactive transaction, so "count,
 * then insert" would be two requests that can both see zero; "insert where
 * the count is zero" is one statement that cannot.
 *
 * Everything else — sign-in, invitations, password changes — takes the
 * ordinary adapter path, where a race is harmless or a unique index settles
 * it.
 */
export function createAuth(dependencies: AuthDependencies): CrmAuth {
  const { config, database } = dependencies;
  const now = dependencies.now ?? (() => new Date());
  const auth = config.admin.auth;

  /**
   * A hash to check a password against when the account does not exist.
   *
   * Without it, "unknown email" answers in a millisecond and "wrong
   * password" in fifty, which is a user enumeration oracle that needs no
   * special tools to read. Derived on first use: `heyoCrm()` runs on every
   * cold start, and 100k PBKDF2 rounds is a strange price for a request
   * that never signs anybody in.
   */
  let decoy: Promise<string> | undefined;
  const decoyHash = (): Promise<string> => (decoy ??= hashPassword(randomToken(16)));

  /**
   * Whether this deployment is known to have an account.
   *
   * One-way: it starts as "not known" and the first sighting of an account
   * settles it, which keeps the sign-in screen from counting users on every
   * load. It is a cache of the *closed* answer only — the statement that
   * creates the first account does not read it.
   */
  let claimed = false;

  const panelPath = `${config.basePath}${config.admin.path}`;

  // -------------------------------------------------------------------------
  // Plumbing
  // -------------------------------------------------------------------------

  async function run<T>(fn: (tx: Tx, adapter: DatabaseAdapter) => Promise<T>): Promise<T> {
    const adapter = await database();
    return adapter.transaction((tx) => fn(tx, adapter));
  }

  async function findOne(
    tx: Tx,
    adapter: DatabaseAdapter,
    table: string,
    where: Where,
  ): Promise<Row | null> {
    const [row] = await adapter.query(tx, { table, where, limit: 1 });
    return row ?? null;
  }

  async function userRow(tx: Tx, adapter: DatabaseAdapter, id: string): Promise<Row | null> {
    return findOne(tx, adapter, usersTable, eq("id", id));
  }

  async function userByEmail(tx: Tx, adapter: DatabaseAdapter, email: string): Promise<Row | null> {
    return findOne(tx, adapter, usersTable, eq("email", email));
  }

  function sessionTtl(): number {
    return parseDuration(auth.session.expiresIn);
  }

  function assertPassword(password: string): void {
    if (password.length < auth.password.minLength) {
      throw CrmError.validation(
        `The password must be at least ${auth.password.minLength} characters.`,
      );
    }
    if (password.length > maxPasswordLength) {
      throw CrmError.validation(
        `The password cannot be longer than ${maxPasswordLength} characters.`,
      );
    }
  }

  function assertRole(value: unknown): Role {
    if (!roles.includes(value as Role)) {
      throw CrmError.validation(
        `"${String(value)}" is not a role; use ${roles.map((role) => `"${role}"`).join(" or ")}.`,
      );
    }
    return value as Role;
  }

  /** The row a session is, and the token that opens it. */
  function sessionValues(userId: string, meta: RequestMeta, at: Date) {
    const token = randomToken();
    const expiresAt = new Date(at.getTime() + sessionTtl());
    return {
      token,
      expiresAt,
      row: async (): Promise<Row> => ({
        id: createId("ses"),
        user_id: userId,
        token_hash: await hashToken(token),
        expires_at: expiresAt,
        ip: meta.ip ?? null,
        user_agent: meta.userAgent ?? null,
        last_seen_at: null,
        created_at: at,
      }),
    };
  }

  function signedIn(user: CrmUser, token: string, expiresAt: Date): SignedIn {
    return {
      status: "signed-in",
      token,
      expiresAt: expiresAt.toISOString(),
      user,
      actor: actorForUser(user),
    };
  }

  /**
   * Opens a session on the ordinary adapter path.
   *
   * Sign-in, invitation acceptance and reset all end here. The first
   * account does not: its session is a statement inside the batch that
   * creates the user, so the two cannot disagree.
   */
  async function startSession(
    tx: Tx,
    adapter: DatabaseAdapter,
    user: CrmUser,
    meta: RequestMeta,
  ): Promise<SignedIn> {
    const at = now();
    const session = sessionValues(user.id, meta, at);
    await adapter.mutate(tx, {
      kind: "insert",
      table: sessionsTable,
      values: await session.row(),
      returning: false,
    });
    await adapter.mutate(tx, {
      kind: "update",
      table: usersTable,
      where: eq("id", user.id),
      set: { last_login_at: at },
      returning: false,
    });
    return signedIn({ ...user, lastLoginAt: at.toISOString() }, session.token, session.expiresAt);
  }

  async function emit(
    tx: Tx,
    adapter: DatabaseAdapter,
    event: PendingEvent,
    meta: EventMeta,
  ): Promise<void> {
    await adapter.mutate(tx, {
      kind: "insert",
      table: outboxTable,
      returning: false,
      values: Outbox.rowValues(event, meta, now()),
    });
  }

  function link(origin: string, path: string, token: string): string {
    return `${origin}${panelPath}${path}?token=${encodeURIComponent(token)}`;
  }

  // -------------------------------------------------------------------------
  // Tokens: invitations and resets share a table and a lifecycle
  // -------------------------------------------------------------------------

  async function issueToken(
    tx: Tx,
    adapter: DatabaseAdapter,
    args: { kind: "invite" | "reset"; user: Row; role: Role; actor: Actor | null; ttl: number },
  ): Promise<{ token: string; expiresAt: Date }> {
    const at = now();
    // One live link per person and kind: a second invitation voids the
    // first, so a link that leaked before it was used stops working the
    // moment a new one is minted.
    await adapter.mutate(tx, {
      kind: "update",
      table: invitationsTable,
      where: and(eq("user_id", String(args.user.id)), eq("kind", args.kind), eq("used_at", null)),
      set: { used_at: at },
      returning: false,
    });
    const token = randomToken();
    const expiresAt = new Date(at.getTime() + args.ttl);
    await adapter.mutate(tx, {
      kind: "insert",
      table: invitationsTable,
      returning: false,
      values: {
        id: createId("inv"),
        kind: args.kind,
        email: String(args.user.email),
        role: args.role,
        user_id: String(args.user.id),
        token_hash: await hashToken(token),
        created_by: args.actor?.id ?? null,
        expires_at: expiresAt,
        used_at: null,
        created_at: at,
      },
    });
    return { token, expiresAt };
  }

  /** A live link, without spending it. */
  async function readToken(
    tx: Tx,
    adapter: DatabaseAdapter,
    kind: "invite" | "reset" | null,
    token: string,
  ): Promise<Row> {
    const row = await findOne(
      tx,
      adapter,
      invitationsTable,
      kind === null
        ? eq("token_hash", await hashToken(token))
        : and(eq("token_hash", await hashToken(token)), eq("kind", kind)),
    );
    if (!row || expired(row.expires_at, now())) {
      throw CrmError.unauthorized("This link is invalid or has expired.");
    }
    // "Already used" is told apart from "unknown" deliberately: the token is
    // a secret its holder already proved they have, so there is nothing
    // left to leak, and "you clicked twice" is the difference between a
    // support ticket and a shrug.
    if (row.used_at !== null && row.used_at !== undefined) {
      throw CrmError.unauthorized("This link has already been used.");
    }
    return row;
  }

  /**
   * Spends a link.
   *
   * One conditional statement rather than a read followed by a write: two
   * requests arriving with the same invitation must not both succeed, and
   * on D1 — where `transaction()` is a courtesy — a read-then-write would
   * let them. The statement is the lock.
   */
  async function spendToken(
    tx: Tx,
    adapter: DatabaseAdapter,
    kind: "invite" | "reset",
    token: string,
  ): Promise<Row> {
    const row = await readToken(tx, adapter, kind, token);
    const spent = await adapter.mutate(tx, {
      kind: "update",
      table: invitationsTable,
      where: and(eq("id", String(row.id)), eq("used_at", null), gt("expires_at", now())),
      set: { used_at: now() },
      returning: false,
    });
    if (spent.count !== 1) {
      throw CrmError.unauthorized("This link has already been used.");
    }
    return row;
  }

  // -------------------------------------------------------------------------
  // The lockout
  // -------------------------------------------------------------------------

  /**
   * Too many wrong passwords, per account and per address.
   *
   * Counted from the audit trail inside the window rather than from a
   * counter: the failures are history the administrator wants anyway, and
   * a counter that lives in D1 is still a row per attempt. The address
   * limit is four times the account limit — one person forgetting one
   * password must never lock an office that shares an address, while a
   * run through a list of addresses from one place still hits a wall.
   */
  async function assertNotLocked(
    tx: Tx,
    adapter: DatabaseAdapter,
    emailHash: string,
    ip: string | null,
  ): Promise<void> {
    const window = parseDuration(auth.signIn.lockWindow);
    const since = new Date(now().getTime() - window);
    const failed = (where: Where) =>
      adapter.query(tx, {
        table: auditTable,
        where: and(eq("subject_type", signInSubject), gt("created_at", since), where),
        orderBy: [orderBy("created_at", "asc")],
        limit: auth.signIn.maxAttempts * 4,
      });

    const byAccount = await failed(eq("subject_id", emailHash));
    const byAddress = ip === null ? [] : await failed(eq("ip", ip));
    const limited =
      byAccount.length >= auth.signIn.maxAttempts
        ? byAccount
        : byAddress.length >= auth.signIn.maxAttempts * 4
          ? byAddress
          : null;
    if (!limited) return;

    // The window slides: the lock lifts when the oldest counted failure
    // ages out, and the header says exactly when.
    const oldest = limited[0]?.created_at;
    const liftsAt = (oldest instanceof Date ? oldest.getTime() : Number(oldest)) + window;
    throw CrmError.rateLimited(
      "Too many sign-in attempts. Try again later.",
      Math.max(1, (liftsAt - now().getTime()) / 1000),
    );
  }

  // -------------------------------------------------------------------------
  // Raw statements for the batches
  // -------------------------------------------------------------------------

  const columnTypes = new Map<string, Record<string, ColumnType>>(
    systemTables().map((table) => [table.name, table.columns]),
  );

  /**
   * `INSERT INTO t (…) SELECT … WHERE <condition>`: a row that is written
   * only when the condition holds at the moment the batch runs.
   *
   * This is how a batch on D1 makes its later statements depend on its
   * earlier ones. The condition is read inside the same transaction, after
   * the statements before it, so "insert the session if the user was just
   * created" is expressed as `WHERE EXISTS (SELECT 1 FROM users WHERE id =
   * ?)` and can never produce a session for a user the batch did not make.
   */
  function insertWhere(
    table: string,
    row: Row,
    condition: string,
    conditionValues: unknown[],
  ): SqlStatement {
    const types = columnTypes.get(table);
    if (!types) throw new Error(`Unknown system table: ${table}`);
    const columns = Object.keys(row);
    for (const column of columns) {
      if (!(column in types)) throw new Error(`Unknown column ${table}.${column}`);
    }
    const values = columns.map((column) =>
      sqliteDialect.encode(row[column], types[column] as ColumnType),
    );
    return {
      sql: `INSERT INTO "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) SELECT ${columns.map(() => "?").join(", ")} WHERE ${condition}`,
      values: [...values, ...conditionValues],
    };
  }

  function outboxRow(event: PendingEvent, meta: EventMeta, at: Date): Row {
    return Outbox.rowValues(event, meta, at);
  }

  // -------------------------------------------------------------------------
  // Actors
  // -------------------------------------------------------------------------

  /**
   * The actor a session stands for, read from the user's row on every
   * request: a role, an access or a scope changed by an administrator
   * applies to the person's next click, not to their next sign-in.
   */
  function actorForUser(user: CrmUser): Actor {
    const actor: Actor = {
      id: user.id,
      source: "session",
      role: user.role,
      permissions: permissionsFor(user.role, user.access),
    };
    if (user.role === "sales") actor.scope = user.scope;
    return actor;
  }

  async function sessionActor(token: string): Promise<Actor | null> {
    const adapter = await database();
    const hash = await hashToken(token);
    const [session] = await adapter.transaction((tx) =>
      adapter.query(tx, {
        table: sessionsTable,
        where: and(eq("token_hash", hash), gt("expires_at", now())),
        limit: 1,
      }),
    );
    if (!session) return null;

    const [user] = await adapter.transaction((tx) =>
      adapter.query(tx, { table: usersTable, where: eq("id", String(session.user_id)), limit: 1 }),
    );
    if (!user) return null;
    if (user.status !== "active") {
      // Not anonymous: a disabled account presenting a valid session is a
      // denial the caller must see, and the panel must not quietly show
      // them the sign-in screen as if they had logged out.
      throw CrmError.forbidden("This account is disabled.");
    }
    return actorForUser(toUser(user));
  }

  async function apiKeyActor(token: string): Promise<Actor | null> {
    if (!auth.apiKeys.enabled) return null;
    const adapter = await database();
    const hash = await hashToken(token);
    const [key] = await adapter.transaction((tx) =>
      adapter.query(tx, { table: apiKeysTable, where: eq("key_hash", hash), limit: 1 }),
    );
    if (!key) return null;
    if (key.revoked_at !== null && key.revoked_at !== undefined) {
      throw CrmError.unauthorized("This API key has been revoked.");
    }
    if (key.expires_at instanceof Date && key.expires_at.getTime() <= now().getTime()) {
      throw CrmError.unauthorized("This API key has expired.");
    }
    const scopes = (Array.isArray(key.scopes) ? key.scopes : []).filter(
      (scope): scope is ApiKeyScope => typeof scope === "string",
    );
    // "Last used" is what the list shows beside a key somebody is about
    // to revoke. Written at most once a minute per key, not per request:
    // a SaaS reporting a thousand events an hour must not turn every read
    // into a write.
    const lastUsed = key.last_used_at instanceof Date ? key.last_used_at.getTime() : 0;
    if (now().getTime() - lastUsed > 60_000) {
      await adapter.transaction((tx) =>
        adapter.mutate(tx, {
          kind: "update",
          table: apiKeysTable,
          where: eq("id", String(key.id)),
          set: { last_used_at: now() },
          returning: false,
        }),
      );
    }
    return {
      id: String(key.id),
      source: "api-key",
      role: null,
      permissions: permissionsForScopes(scopes),
    };
  }

  /**
   * A key's row, with the value that goes to the administrator and nowhere
   * else. `crm_` is the prefix `actorFromRequest` dispatches on; the six
   * characters after it and the last four are what the list shows —
   * enough to recognise a key in a SaaS's secrets, far too little to use.
   */
  async function apiKeyRow(
    input: { name: string; scopes: ApiKeyScope[]; expiresAt: Date | null },
    actor: Actor,
    at: Date,
  ): Promise<{ row: Row; key: string }> {
    const key = `${apiKeyPrefix}${randomToken(24)}`;
    return {
      key,
      row: {
        id: createId("key"),
        name: input.name,
        prefix: key.slice(0, apiKeyPrefix.length + 6),
        last4: key.slice(-4),
        key_hash: await hashToken(key),
        scopes: input.scopes,
        created_by: actor.id,
        last_used_at: null,
        expires_at: input.expiresAt,
        revoked_at: null,
        created_at: at,
      },
    };
  }

  function requireKeyAdmin(actor: Actor, permission: string): void {
    if (!permits(actor, permission)) throw CrmError.forbidden(`This action needs "${permission}".`);
    if (actor.source !== "session")
      throw CrmError.forbidden(
        "API keys are managed by a signed-in administrator; a key cannot issue, rotate or revoke a key.",
      );
  }

  function assertScopes(raw: unknown): ApiKeyScope[] {
    if (!auth.apiKeys.enabled) {
      throw new CrmError("API keys are switched off; set admin.auth.apiKeys.enabled.", {
        status: 409,
        code: "api_keys_disabled",
      });
    }
    if (!Array.isArray(raw) || !raw.every((scope) => typeof scope === "string")) {
      throw CrmError.validation('"scopes" has to be an array of scopes.');
    }
    const scopes = [...new Set(raw as string[])];
    if (scopes.length === 0) throw CrmError.validation("A key needs at least one scope.");
    const unknown = scopes.filter((scope) => !apiKeyScopes.includes(scope as ApiKeyScope));
    if (unknown.length > 0) {
      throw CrmError.validation(
        `${unknown.map((scope) => `"${scope}"`).join(", ")} ${unknown.length === 1 ? "is not a scope" : "are not scopes"}. The scopes are ${apiKeyScopes.join(", ")}.`,
      );
    }
    const refused = scopes.filter((scope) => !auth.apiKeys.scopes.includes(scope as ApiKeyScope));
    if (refused.length > 0) {
      throw CrmError.validation(
        `${refused.map((scope) => `"${scope}"`).join(", ")} ${refused.length === 1 ? "is" : "are"} not in admin.auth.apiKeys.scopes for this installation.`,
      );
    }
    return scopes as ApiKeyScope[];
  }

  // -------------------------------------------------------------------------
  // The public surface
  // -------------------------------------------------------------------------

  const api: CrmAuth = {
    async actorFromRequest(request: Request): Promise<Actor | null> {
      const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
      const token = bearer ?? readCookie(request, sessionCookieName);
      if (!token) return null;
      if (token.startsWith(apiKeyPrefix)) return apiKeyActor(token);
      return sessionActor(token);
    },

    async userFor(actor: Actor | null): Promise<CrmUser | null> {
      if (!actor || actor.source !== "session") return null;
      const row = await run((tx, adapter) => userRow(tx, adapter, actor.id));
      return row ? toUser(row) : null;
    },

    // ---- the first account ----------------------------------------------
    setup: {
      async required(): Promise<boolean> {
        if (claimed) return false;
        const [row] = await run((tx, adapter) =>
          adapter.query(tx, { table: usersTable, count: true }),
        );
        const count = Number(row?.count ?? 0);
        if (count > 0) claimed = true;
        return count === 0;
      },

      async claim(args): Promise<SignedIn> {
        const email = normaliseEmail(args.email);
        assertPassword(args.password);
        const name = cleanName(args.name);
        const at = now();
        const id = createId("usr");
        const passwordHash = await hashPassword(args.password);
        const session = sessionValues(id, args, at);
        const actor: Actor = {
          id,
          source: "session",
          role: "admin",
          permissions: permissionsFor("admin"),
        };

        /**
         * One batch, four statements, one condition.
         *
         * The user is inserted only where no user exists — counted in the
         * same statement, by the engine, under the write lock — and every
         * later row is written only where that user now exists. Ten
         * browsers submitting at once produce ten batches; D1 runs them one
         * after another, and only the first finds the table empty. There
         * is no memo and no prior count anywhere on this path.
         */
        const adapter = await database();
        const [inserted] = await adapter.batch([
          insertWhere(
            usersTable,
            {
              id,
              email,
              name,
              role: "admin",
              status: "active",
              password_hash: passwordHash,
              last_login_at: at,
              created_at: at,
              updated_at: at,
            },
            `NOT EXISTS (SELECT 1 FROM "users")`,
            [],
          ),
          insertWhere(
            sessionsTable,
            await session.row(),
            `EXISTS (SELECT 1 FROM "users" WHERE "id" = ?)`,
            [id],
          ),
          insertWhere(
            auditTable,
            auditRow(
              {
                action: "user.joined",
                actor,
                subjectType: "user",
                subjectId: id,
                details: { first: true, role: "admin" },
                ip: args.ip ?? null,
              },
              at,
            ),
            `EXISTS (SELECT 1 FROM "users" WHERE "id" = ?)`,
            [id],
          ),
          insertWhere(
            outboxTable,
            outboxRow(
              { type: "user.joined", data: { userId: id, email, role: "admin", first: true } },
              { actor, subjectType: "user", subjectId: id },
              at,
            ),
            `EXISTS (SELECT 1 FROM "users" WHERE "id" = ?)`,
            [id],
          ),
        ]);

        if (inserted?.rowsAffected !== 1) {
          claimed = true;
          throw CrmError.conflict("This CRM already has an account. Sign in instead.");
        }
        claimed = true;

        const user: CrmUser = {
          id,
          email,
          name,
          role: "admin",
          status: "active",
          access: "edit",
          scope: "all",
          lastLoginAt: at.toISOString(),
          createdAt: at.toISOString(),
          updatedAt: at.toISOString(),
        };
        return signedIn(user, session.token, session.expiresAt);
      },
    },

    // ---- sessions -------------------------------------------------------
    sessions: {
      async revoke(token: string): Promise<boolean> {
        const hash = await hashToken(token);
        const result = await run((tx, adapter) =>
          adapter.mutate(tx, {
            kind: "delete",
            table: sessionsTable,
            where: eq("token_hash", hash),
          }),
        );
        return result.count > 0;
      },

      async revokeAll(userId, options = {}): Promise<number> {
        const keep = options.except === undefined ? null : await hashToken(options.except);
        const result = await run((tx, adapter) =>
          adapter.mutate(tx, {
            kind: "delete",
            table: sessionsTable,
            where:
              keep === null
                ? eq("user_id", userId)
                : and(eq("user_id", userId), ne("token_hash", keep)),
          }),
        );
        return result.count;
      },
    },

    // ---- password -------------------------------------------------------
    password: {
      async signIn(args): Promise<SignedIn> {
        const email = normaliseEmail(args.email);
        const emailHash = await hashToken(email);
        const ip = args.ip ?? null;
        const adapter = await database();

        await adapter.transaction((tx) => assertNotLocked(tx, adapter, emailHash, ip));
        const row = await adapter.transaction((tx) => userByEmail(tx, adapter, email));
        const stored = row ? (row.password_hash as string | null) : await decoyHash();
        const correct = await verifyPassword(args.password, stored);

        if (!row || !correct) {
          // Recorded in its own transaction, before the refusal: a failure
          // written inside the transaction that then throws would be
          // rolled back with it, and the lockout would count nothing. One
          // message for "no such account" and "wrong password" — the
          // difference is exactly what a credential stuffing run probes for.
          await adapter.transaction((tx) =>
            recordAudit(
              tx,
              adapter,
              {
                action: "auth.sign_in.failed",
                actor: null,
                subjectType: signInSubject,
                subjectId: emailHash,
                ip,
              },
              now(),
            ),
          );
          throw CrmError.unauthorized("Invalid email or password.");
        }

        const user = toUser(row);
        if (user.status === "disabled") {
          throw CrmError.forbidden("This account is disabled.");
        }
        if (user.status === "invited") {
          throw CrmError.forbidden(
            "This invitation has not been accepted yet. Use the invitation link.",
          );
        }

        return adapter.transaction(async (tx) => {
          const session = await startSession(tx, adapter, user, args);
          await recordAudit(
            tx,
            adapter,
            {
              action: "auth.sign_in",
              actor: session.actor,
              subjectType: "user",
              subjectId: user.id,
              ip,
            },
            now(),
          );
          return session;
        });
      },

      async change(args): Promise<void> {
        assertPassword(args.password);
        await run(async (tx, adapter) => {
          const row = await userRow(tx, adapter, args.userId);
          if (!row || row.status !== "active") throw CrmError.notFound("No such user.");
          const correct = await verifyPassword(args.current, row.password_hash as string | null);
          if (!correct) {
            throw new CrmError("The current password is not right.", {
              status: 403,
              code: "wrong_password",
            });
          }
          const at = now();
          await adapter.mutate(tx, {
            kind: "update",
            table: usersTable,
            where: eq("id", args.userId),
            set: { password_hash: await hashPassword(args.password), updated_at: at },
            returning: false,
          });
          // Every *other* session ends: the person changing a password after
          // a scare expects the stranger's tab to stop working, and expects
          // their own to keep working.
          const keep = args.keepToken === undefined ? null : await hashToken(args.keepToken);
          await adapter.mutate(tx, {
            kind: "delete",
            table: sessionsTable,
            where:
              keep === null
                ? eq("user_id", args.userId)
                : and(eq("user_id", args.userId), ne("token_hash", keep)),
          });
          const user = toUser(row);
          await recordAudit(
            tx,
            adapter,
            {
              action: "user.password.changed",
              actor: actorForUser(user),
              subjectType: "user",
              subjectId: user.id,
            },
            at,
          );
        });
      },

      async requestReset(args): Promise<IssuedLink> {
        return run(async (tx, adapter) => {
          const row = await userRow(tx, adapter, args.userId);
          if (!row) throw CrmError.notFound("No such user.");
          if (row.status === "invited") {
            throw CrmError.conflict(
              "This account has not accepted its invitation; send a new invitation instead.",
            );
          }
          if (row.status === "disabled") {
            throw CrmError.conflict("This account is deactivated; reactivate it first.");
          }
          const issued = await issueToken(tx, adapter, {
            kind: "reset",
            user: row,
            role: asRole(row.role),
            actor: args.actor,
            ttl: parseDuration(auth.passwordReset.expiresIn),
          });
          await recordAudit(
            tx,
            adapter,
            {
              action: "user.password.reset_requested",
              actor: args.actor,
              subjectType: "user",
              subjectId: String(row.id),
            },
            now(),
          );
          return {
            token: issued.token,
            url: link(args.origin, "/reset-password", issued.token),
            expiresAt: issued.expiresAt.toISOString(),
          };
        });
      },

      async reset(args): Promise<SignedIn> {
        assertPassword(args.password);
        return run(async (tx, adapter) => {
          const token = await spendToken(tx, adapter, "reset", args.token);
          const row = await userRow(tx, adapter, String(token.user_id));
          if (!row || row.status !== "active") {
            throw CrmError.unauthorized("This link is no longer valid.");
          }
          const at = now();
          await adapter.mutate(tx, {
            kind: "update",
            table: usersTable,
            where: eq("id", String(row.id)),
            set: { password_hash: await hashPassword(args.password), updated_at: at },
            returning: false,
          });
          // A reset is what somebody does when they believe their password
          // is known to a stranger; every existing session goes.
          await adapter.mutate(tx, {
            kind: "delete",
            table: sessionsTable,
            where: eq("user_id", String(row.id)),
          });
          const user = toUser({ ...row, updated_at: at });
          await recordAudit(
            tx,
            adapter,
            {
              action: "user.password.reset",
              actor: actorForUser(user),
              subjectType: "user",
              subjectId: user.id,
              ip: args.ip ?? null,
            },
            at,
          );
          return startSession(tx, adapter, user, args);
        });
      },
    },

    // ---- links ----------------------------------------------------------
    tokens: {
      async inspect(token: string): Promise<TokenPreview> {
        return run(async (tx, adapter) => {
          const row = await readToken(tx, adapter, null, token);
          const user = await userRow(tx, adapter, String(row.user_id));
          if (!user) throw CrmError.unauthorized("This link is no longer valid.");
          const kind = row.kind === "reset" ? "reset" : "invite";
          return {
            kind,
            email: String(user.email),
            name: user.name === null || user.name === undefined ? null : String(user.name),
            role: kind === "invite" ? asRole(row.role) : asRole(user.role),
            expiresAt: toIso(row.expires_at) ?? new Date(0).toISOString(),
          };
        });
      },
    },

    // ---- users ----------------------------------------------------------
    users: {
      async list(args = {}) {
        const conditions: Where[] = [];
        if (args.status) conditions.push(eq("status", args.status));
        if (args.search && args.search.trim().length > 0) {
          const pattern = `%${args.search.trim()}%`;
          conditions.push(or(like("email", pattern, true), like("name", pattern, true)));
        }
        const where = conditions.length === 0 ? undefined : and(...conditions);
        const [rows, [count]] = await run((tx, adapter) =>
          Promise.all([
            adapter.query(tx, {
              table: usersTable,
              ...(where ? { where } : {}),
              orderBy: [orderBy("created_at", "asc"), orderBy("id", "asc")],
              limit: args.limit ?? 100,
              offset: args.offset ?? 0,
            }),
            adapter.query(tx, { table: usersTable, ...(where ? { where } : {}), count: true }),
          ]),
        );
        return { users: rows.map(toUser), total: Number(count?.count ?? 0) };
      },

      async get(id: string): Promise<CrmUser | null> {
        const row = await run((tx, adapter) => userRow(tx, adapter, id));
        return row ? toUser(row) : null;
      },

      async members(): Promise<CrmMember[]> {
        // Active accounts only: the people a team member field may be set
        // to. Somebody deactivated is still *named* where a record already
        // holds them — the record's own lookup table carries that — but
        // is not offered again.
        const rows = await run((tx, adapter) =>
          adapter.query(tx, {
            table: usersTable,
            select: ["id", "name", "email", "role"],
            where: eq("status", "active"),
            orderBy: [orderBy("name", "asc"), orderBy("email", "asc")],
            limit: 500,
          }),
        );
        return rows.map((row) => ({
          id: String(row.id),
          name: row.name === null || row.name === undefined ? null : String(row.name),
          email: String(row.email),
          role: asRole(row.role),
        }));
      },

      async invite(args): Promise<InviteResult> {
        const email = normaliseEmail(args.email);
        const role = assertRole(args.role);
        const name = cleanName(args.name);
        const access = assertAccess(args.access ?? "edit");
        const scope = assertScope(args.scope ?? "own");

        return run(async (tx, adapter) => {
          const existing = await userByEmail(tx, adapter, email);
          if (existing && existing.status === "active") {
            throw CrmError.conflict(`${email} already has an account.`);
          }
          if (existing && existing.status === "disabled") {
            throw CrmError.conflict(
              `${email} is a deactivated account; reactivate it instead of inviting it again.`,
            );
          }

          const at = now();
          let user = existing;
          if (!user) {
            // The unique index on email is what settles two administrators
            // inviting the same address at once: the second insert is a 409
            // from the adapter, not a second account.
            const result = await adapter.mutate(tx, {
              kind: "insert",
              table: usersTable,
              values: {
                id: createId("usr"),
                email,
                name,
                role,
                status: "invited",
                access,
                scope,
                password_hash: null,
                last_login_at: null,
                created_at: at,
                updated_at: at,
              },
            });
            user = result.rows[0] ?? null;
            if (!user) throw new Error("Insert into users returned no row.");
          } else if (
            user.role !== role ||
            (name !== null && user.name !== name) ||
            (args.access !== undefined && user.access !== access) ||
            (args.scope !== undefined && user.scope !== scope)
          ) {
            // Re-inviting may correct the role, the name, the access or the
            // scope; the earlier link is voided by `issueToken` either way.
            const set = {
              role,
              ...(name === null ? {} : { name }),
              ...(args.access === undefined ? {} : { access }),
              ...(args.scope === undefined ? {} : { scope }),
              updated_at: at,
            };
            await adapter.mutate(tx, {
              kind: "update",
              table: usersTable,
              where: eq("id", String(user.id)),
              set,
              returning: false,
            });
            user = { ...user, ...set };
          }

          const issued = await issueToken(tx, adapter, {
            kind: "invite",
            user,
            role,
            actor: args.actor,
            ttl: parseDuration(auth.invites.expiresIn),
          });
          const id = String(user.id);
          await recordAudit(
            tx,
            adapter,
            {
              action: "user.invited",
              actor: args.actor,
              subjectType: "user",
              subjectId: id,
              details: { role },
            },
            at,
          );
          // The event carries who was invited, never the token: a subscriber
          // that could read the secret could become the invitee.
          await emit(
            tx,
            adapter,
            { type: "user.invited", data: { userId: id, email, role } },
            { actor: args.actor, subjectType: "user", subjectId: id },
          );

          return {
            user: toUser(user),
            token: issued.token,
            url: link(args.origin, "/invite", issued.token),
            expiresAt: issued.expiresAt.toISOString(),
          };
        });
      },

      async acceptInvite(args): Promise<SignedIn> {
        assertPassword(args.password);
        const name = cleanName(args.name);
        return run(async (tx, adapter) => {
          const token = await spendToken(tx, adapter, "invite", args.token);
          const row = await userRow(tx, adapter, String(token.user_id));
          if (!row || row.status !== "invited") {
            throw CrmError.unauthorized("This invitation is no longer valid.");
          }
          const at = now();
          // The email and the role are the invitation's, as the
          // administrator set them; the body cannot change either.
          const set: Row = {
            status: "active",
            password_hash: await hashPassword(args.password),
            updated_at: at,
          };
          if (name !== null) set.name = name;
          await adapter.mutate(tx, {
            kind: "update",
            table: usersTable,
            where: eq("id", String(row.id)),
            set,
            returning: false,
          });

          const user = toUser({ ...row, ...set });
          await recordAudit(
            tx,
            adapter,
            {
              action: "user.joined",
              actor: actorForUser(user),
              subjectType: "user",
              subjectId: user.id,
              details: { role: user.role },
              ip: args.ip ?? null,
            },
            at,
          );
          await emit(
            tx,
            adapter,
            {
              type: "user.joined",
              data: { userId: user.id, email: user.email, role: user.role, first: false },
            },
            { actor: actorForUser(user), subjectType: "user", subjectId: user.id },
          );
          return startSession(tx, adapter, user, args);
        });
      },

      async update(id, changes, actor): Promise<CrmUser> {
        if (changes.role !== undefined) assertRole(changes.role);
        if (changes.access !== undefined) assertAccess(changes.access);
        if (changes.scope !== undefined) assertScope(changes.scope);
        if (
          changes.status !== undefined &&
          changes.status !== "active" &&
          changes.status !== "disabled"
        ) {
          throw CrmError.validation('"status" has to be "active" or "disabled".');
        }
        if (
          id === actor.id &&
          (changes.role !== undefined ||
            changes.status !== undefined ||
            changes.access !== undefined ||
            changes.scope !== undefined)
        ) {
          // Demoting or deactivating yourself is how a one-administrator
          // deployment locks everybody out; the panel disables these
          // controls on your own row, and the engine refuses regardless.
          throw CrmError.conflict("You cannot change your own role or status.");
        }

        const adapter = await database();
        const current = await adapter.transaction((tx) => userRow(tx, adapter, id));
        if (!current) throw CrmError.notFound("No such user.");
        const before = toUser(current);
        if (before.status === "invited" && changes.status !== undefined) {
          throw CrmError.conflict(
            "An invited account becomes active by accepting its invitation; to withdraw it, remove the account.",
          );
        }

        const role = changes.role ?? before.role;
        const status = changes.status ?? before.status;
        const name = changes.name === undefined ? before.name : cleanName(changes.name);
        const stored = toStoredAccess(current);
        const access = changes.access ?? stored.access;
        const scope = changes.scope ?? stored.scope;
        if (
          role === before.role &&
          status === before.status &&
          name === before.name &&
          access === stored.access &&
          scope === stored.scope
        )
          return before;

        const at = now();
        const events: PendingEvent[] = [];
        if (role !== before.role)
          events.push({
            type: "user.role.changed",
            data: { userId: id, role, previous: before.role },
          });
        if (access !== stored.access || scope !== stored.scope)
          events.push({
            type: "user.access.changed",
            data: {
              userId: id,
              access,
              scope,
              previous: { access: stored.access, scope: stored.scope },
            },
          });
        if (status !== before.status) {
          events.push(
            status === "disabled"
              ? { type: "user.deactivated", data: { userId: id, email: before.email, role } }
              : { type: "user.reactivated", data: { userId: id, email: before.email, role } },
          );
        }
        const meta: EventMeta = { actor, subjectType: "user", subjectId: id };

        /**
         * The last administrator, decided by the statement that changes
         * the row.
         *
         * The `UPDATE` applies only where the row is not an active
         * administrator, or the new state still is one, or another active
         * administrator exists — all read under the same lock as the write.
         * Two requests demoting the two remaining administrators run one
         * after the other on D1, and the second finds nobody else left and
         * changes nothing. Every later statement is conditional on the row
         * now carrying the new state, so a refused update writes no audit
         * line, ends no session and sends no event.
         */
        const nowHas = `EXISTS (SELECT 1 FROM "users" WHERE "id" = ? AND "role" = ? AND "status" = ? AND "updated_at" = ?)`;
        const nowHasValues = [id, role, status, at.getTime()];
        const statements: SqlStatement[] = [
          {
            sql: `UPDATE "users" SET "role" = ?, "status" = ?, "name" = ?, "access" = ?, "scope" = ?, "updated_at" = ? WHERE "id" = ? AND ("role" <> 'admin' OR "status" <> 'active' OR (? = 'admin' AND ? = 'active') OR EXISTS (SELECT 1 FROM "users" AS "other" WHERE "other"."role" = 'admin' AND "other"."status" = 'active' AND "other"."id" <> ?))`,
            values: [role, status, name, access, scope, at.getTime(), id, role, status, id],
          },
          insertWhere(
            auditTable,
            auditRow(
              {
                action: "user.updated",
                actor,
                subjectType: "user",
                subjectId: id,
                details: {
                  role,
                  status,
                  access,
                  scope,
                  previous: {
                    role: before.role,
                    status: before.status,
                    access: stored.access,
                    scope: stored.scope,
                  },
                  nameChanged: name !== before.name,
                },
              },
              at,
            ),
            nowHas,
            nowHasValues,
          ),
          ...events.map((event) =>
            insertWhere(outboxTable, outboxRow(event, meta, at), nowHas, nowHasValues),
          ),
        ];
        if (status === "disabled") {
          // Access is made of sessions, so deactivation ends them in the
          // same batch — and voids any link that could open a new one.
          statements.push(
            {
              sql: `DELETE FROM "sessions" WHERE "user_id" = ? AND ${nowHas}`,
              values: [id, ...nowHasValues],
            },
            {
              sql: `UPDATE "invitations" SET "used_at" = ? WHERE "user_id" = ? AND "used_at" IS NULL AND ${nowHas}`,
              values: [at.getTime(), id, ...nowHasValues],
            },
          );
        }
        const [updated] = await adapter.batch(statements);
        if (updated?.rowsAffected !== 1) {
          throw CrmError.conflict(
            "This is the last active administrator; promote somebody else first.",
          );
        }
        return toUser({
          ...current,
          role,
          status,
          name,
          access,
          scope,
          updated_at: at,
        });
      },

      async remove(id, actor): Promise<void> {
        if (id === actor.id) throw CrmError.conflict("You cannot remove your own account.");
        const adapter = await database();
        const current = await adapter.transaction((tx) => userRow(tx, adapter, id));
        if (!current) throw CrmError.notFound("No such user.");
        const user = toUser(current);
        const at = now();

        // Deactivate first, then remove: an active salesperson owns clients
        // that have to be reassigned while their name is still on them. The
        // condition is in the statements, so an account reactivated a
        // moment ago is not deleted by a stale screen.
        const gone = `"status" <> 'active'`;
        const notActive = `EXISTS (SELECT 1 FROM "users" WHERE "id" = ? AND ${gone})`;
        const [, , , deleted] = await adapter.batch([
          { sql: `DELETE FROM "sessions" WHERE "user_id" = ? AND ${notActive}`, values: [id, id] },
          {
            sql: `DELETE FROM "invitations" WHERE "user_id" = ? AND ${notActive}`,
            values: [id, id],
          },
          insertWhere(
            outboxTable,
            outboxRow(
              {
                type: "user.removed",
                data: { userId: id, email: user.email, role: user.role, status: user.status },
              },
              { actor, subjectType: "user", subjectId: id },
              at,
            ),
            notActive,
            [id],
          ),
          { sql: `DELETE FROM "users" WHERE "id" = ? AND ${gone}`, values: [id] },
          insertWhere(
            auditTable,
            auditRow(
              {
                action: "user.removed",
                actor,
                subjectType: "user",
                subjectId: id,
                details: { role: user.role, status: user.status },
              },
              at,
            ),
            `NOT EXISTS (SELECT 1 FROM "users" WHERE "id" = ?)`,
            [id],
          ),
        ]);
        if (deleted?.rowsAffected !== 1) {
          throw CrmError.conflict("Deactivate the account before removing it.");
        }
      },
    },

    // ---- api keys -------------------------------------------------------
    apiKeys: {
      async list(): Promise<ApiKeyRecord[]> {
        const rows = await run((tx, adapter) =>
          adapter.query(tx, {
            table: apiKeysTable,
            orderBy: [orderBy("created_at", "desc"), orderBy("id", "desc")],
            limit: 200,
          }),
        );
        return rows.map(toApiKey);
      },

      async issue(input, actor): Promise<IssuedApiKey> {
        requireKeyAdmin(actor, "apikeys:create");
        const name = cleanName(input.name);
        if (name === null)
          throw CrmError.validation(
            '"name" is required; name the key after the thing that will hold it.',
          );
        const scopes = assertScopes(input.scopes);
        const at = now();
        const expiresAt =
          input.expiresIn === undefined
            ? null
            : new Date(at.getTime() + parseDuration(input.expiresIn));
        const { row, key } = await apiKeyRow({ name, scopes, expiresAt }, actor, at);
        const id = String(row.id);
        const adapter = await database();
        await adapter.batch([
          adapter.compile({ kind: "insert", table: apiKeysTable, values: row, returning: false }),
          adapter.compile({
            kind: "insert",
            table: auditTable,
            returning: false,
            values: auditRow(
              {
                action: "apikey.created",
                actor,
                subjectType: "apikey",
                subjectId: id,
                details: { name, scopes },
              },
              at,
            ),
          }),
          adapter.compile({
            kind: "insert",
            table: outboxTable,
            returning: false,
            values: outboxRow(
              { type: "apikey.created", data: { id, name, scopes } },
              { actor, subjectType: "apikey", subjectId: id },
              at,
            ),
          }),
        ]);
        return { ...toApiKey(row), key };
      },

      /**
       * The old key is revoked and the new one written in one batch, so
       * there is never a moment with two live keys or with none; the new
       * row is inserted only where the old one was revoked by this very
       * call, which is what makes two rotations racing produce one key.
       */
      async rotate(id, actor): Promise<IssuedApiKey> {
        requireKeyAdmin(actor, "apikeys:create");
        const adapter = await database();
        const current = await adapter.transaction((tx) =>
          findOne(tx, adapter, apiKeysTable, eq("id", id)),
        );
        if (!current) throw CrmError.notFound("No such API key.");
        if (current.revoked_at !== null && current.revoked_at !== undefined) {
          throw CrmError.conflict("This key is revoked; issue a new one instead of rotating it.");
        }
        const at = now();
        const scopes = (Array.isArray(current.scopes) ? current.scopes : []).filter(
          (scope): scope is ApiKeyScope => typeof scope === "string",
        );
        const expiresAt = current.expires_at instanceof Date ? current.expires_at : null;
        const { row, key } = await apiKeyRow(
          { name: String(current.name), scopes, expiresAt },
          actor,
          at,
        );
        const newId = String(row.id);
        const revokedNow = `EXISTS (SELECT 1 FROM "api_keys" WHERE "id" = ? AND "revoked_at" = ?)`;
        const [revoked] = await adapter.batch([
          {
            sql: `UPDATE "api_keys" SET "revoked_at" = ? WHERE "id" = ? AND "revoked_at" IS NULL`,
            values: [at.getTime(), id],
          },
          insertWhere(apiKeysTable, row, revokedNow, [id, at.getTime()]),
          insertWhere(
            auditTable,
            auditRow(
              {
                action: "apikey.rotated",
                actor,
                subjectType: "apikey",
                subjectId: newId,
                details: { previous: id, name: String(current.name), scopes },
              },
              at,
            ),
            revokedNow,
            [id, at.getTime()],
          ),
          insertWhere(
            outboxTable,
            outboxRow(
              {
                type: "apikey.rotated",
                data: { id: newId, previous: id, name: String(current.name), scopes },
              },
              { actor, subjectType: "apikey", subjectId: newId },
              at,
            ),
            revokedNow,
            [id, at.getTime()],
          ),
        ]);
        if (revoked?.rowsAffected !== 1) {
          throw CrmError.conflict("This key was revoked a moment ago; issue a new one instead.");
        }
        return { ...toApiKey(row), key };
      },

      /**
       * Revoked, not deleted: the audit trail refers to the key by id, and
       * a trail that points at a row which no longer exists is not a
       * trail. Idempotent — revoking a revoked key changes nothing and
       * says nothing, which is what a retried request wants.
       */
      async revoke(id, actor): Promise<void> {
        requireKeyAdmin(actor, "apikeys:revoke");
        const adapter = await database();
        const current = await adapter.transaction((tx) =>
          findOne(tx, adapter, apiKeysTable, eq("id", id)),
        );
        if (!current) throw CrmError.notFound("No such API key.");
        if (current.revoked_at !== null && current.revoked_at !== undefined) return;
        const at = now();
        const revokedNow = `EXISTS (SELECT 1 FROM "api_keys" WHERE "id" = ? AND "revoked_at" = ?)`;
        await adapter.batch([
          {
            sql: `UPDATE "api_keys" SET "revoked_at" = ? WHERE "id" = ? AND "revoked_at" IS NULL`,
            values: [at.getTime(), id],
          },
          insertWhere(
            auditTable,
            auditRow(
              {
                action: "apikey.revoked",
                actor,
                subjectType: "apikey",
                subjectId: id,
                details: { name: String(current.name) },
              },
              at,
            ),
            revokedNow,
            [id, at.getTime()],
          ),
          insertWhere(
            outboxTable,
            outboxRow(
              { type: "apikey.revoked", data: { id, name: String(current.name) } },
              { actor, subjectType: "apikey", subjectId: id },
              at,
            ),
            revokedNow,
            [id, at.getTime()],
          ),
        ]);
      },
    },
  };

  return api;
}

function toApiKey(row: Row): ApiKeyRecord {
  const scopes = (Array.isArray(row.scopes) ? row.scopes : []).filter(
    (scope): scope is ApiKeyScope =>
      typeof scope === "string" && apiKeyScopes.includes(scope as ApiKeyScope),
  );
  return {
    id: String(row.id),
    name: String(row.name),
    prefix: String(row.prefix),
    last4: String(row.last4),
    scopes,
    createdBy:
      row.created_by === null || row.created_by === undefined ? null : String(row.created_by),
    lastUsedAt: toIso(row.last_used_at),
    expiresAt: toIso(row.expires_at),
    revokedAt: toIso(row.revoked_at),
    createdAt: toIso(row.created_at) ?? new Date(0).toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Row mapping and helpers
// ---------------------------------------------------------------------------

function asRole(value: unknown): Role {
  return roles.includes(value as Role) ? (value as Role) : "sales";
}

/** What the row says, before the role has its say. Unknown reads as the default. */
function toStoredAccess(row: Row): {
  access: RecordAccess;
  scope: RecordScope;
} {
  return {
    access: recordAccesses.includes(row.access as RecordAccess)
      ? (row.access as RecordAccess)
      : "edit",
    scope: recordScopes.includes(row.scope as RecordScope) ? (row.scope as RecordScope) : "own",
  };
}

function assertAccess(value: unknown): RecordAccess {
  if (!recordAccesses.includes(value as RecordAccess)) {
    throw CrmError.validation(`"access" has to be one of ${recordAccesses.join(", ")}.`);
  }
  return value as RecordAccess;
}

function assertScope(value: unknown): RecordScope {
  if (!recordScopes.includes(value as RecordScope)) {
    throw CrmError.validation(`"scope" has to be one of ${recordScopes.join(", ")}.`);
  }
  return value as RecordScope;
}

export function toUser(row: Row): CrmUser {
  const role = asRole(row.role);
  const stored = toStoredAccess(row);
  return {
    id: String(row.id),
    email: String(row.email),
    name: row.name === null || row.name === undefined ? null : String(row.name),
    role,
    status: String(row.status) as UserStatus,
    // Nothing narrows an administrator, whatever the row was left holding
    // from a time the person was a salesperson.
    access: role === "admin" ? "edit" : stored.access,
    scope: role === "admin" ? "all" : stored.scope,
    lastLoginAt: toIso(row.last_login_at),
    createdAt: toIso(row.created_at) ?? new Date(0).toISOString(),
    updatedAt: toIso(row.updated_at) ?? new Date(0).toISOString(),
  };
}

/** `trim + lowercase`, and a shape check that refuses obvious non-addresses. */
export function normaliseEmail(email: string): string {
  const cleaned = email.trim().toLowerCase();
  if (cleaned.length === 0 || cleaned.length > 254 || !emailFormat.test(cleaned)) {
    throw CrmError.validation(`"${email}" is not an email address.`);
  }
  return cleaned;
}

function cleanName(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 200)
    throw CrmError.validation("The name cannot be longer than 200 characters.");
  return trimmed;
}

function expired(value: unknown, at: Date): boolean {
  if (value === null || value === undefined) return false;
  const date = value instanceof Date ? value : new Date(Number(value));
  return date.getTime() <= at.getTime();
}

function readCookie(request: Request, name: string): string | undefined {
  const header = request.headers.get("cookie");
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() !== name) continue;
    const value = part.slice(separator + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return undefined;
}
