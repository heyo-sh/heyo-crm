/**
 * Who is performing an operation.
 *
 * A signed-in user and a SaaS API key collapse into the same shape on
 * purpose: every access rule and every audit line then has one thing to
 * read, and a rule written against sessions cannot silently stop applying
 * to keys.
 */
export interface Actor {
  id: string;
  source: ActorSource;
  /**
   * `admin` or `sales` for a session; `api-key` carries none.
   *
   * Two roles and no role editor: what a role may do is code in
   * `access/permissions.ts`, not a row somebody can widen.
   */
  role: Role | null;
  /** Flattened `resource:action` grants, wildcards already expanded. */
  permissions: string[];
  /**
   * Which records a salesperson's every query reaches: `own` (the default,
   * and what an absent value means) is the rows whose owner they are; `all`
   * is every live row. Set per person by an administrator on the Team tab.
   * An administrator and an API key do not carry it — their reach is the
   * role's and the key's.
   */
  scope?: RecordScope;
}

export type ActorSource = "session" | "api-key";

export type Role = "admin" | "sales";

export const roles: readonly Role[] = ["admin", "sales"];

/**
 * A salesperson's reach and rights, set per person on the Team tab.
 *
 * Not a role editor — the two roles stay two — but the two knobs a team
 * actually turns: whether somebody may *change* what they see
 * (`edit`, or `read` only), and whether what they see is their own book
 * (`own`) or every record (`all`). "No access at all" is not a third
 * value here: it is a deactivated account, which ends every session.
 * An administrator always edits everything; the two are ignored for one.
 */
export type RecordAccess = "edit" | "read";

export type RecordScope = "own" | "all";

export const recordAccesses: readonly RecordAccess[] = ["edit", "read"];

export const recordScopes: readonly RecordScope[] = ["own", "all"];

/**
 * Where an operation entered the engine. Carried through to events and the
 * audit trail. `rest` is the SaaS; `admin` is the panel; `cli` is a seed.
 */
export type OperationSource = "rest" | "admin" | "local" | "cli" | "job";
