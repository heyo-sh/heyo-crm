import type { Actor, Role } from "./actor";
import type { UserStatus } from "./auth";
import type { JsonObject } from "./json";
import type { RecordListOptions } from "./records";

/**
 * Allocation: exactly N clients to one salesperson,
 * or none.
 *
 * Three kinds, each an operation of its own with the old and the new owner
 * named: `assign` takes from the pool, `reassign` moves one person's
 * clients to another, `release` returns them to the pool. Nothing here
 * silently takes a client away from a colleague — the candidates are
 * always "the pool" or "exactly this person's".
 */
export type AllocationKind = "assign" | "reassign" | "release";

/**
 * What selects the candidates: the same parameters a records table runs
 * on, less the two the operation decides for itself. `owner` is the kind
 * and `from`; `archived` is always excluded.
 */
export type AllocationScope = Pick<RecordListOptions, "search" | "filter" | "import" | "view">;

export interface AllocationInput {
  /** The model's slug or id. Defaults to the built-in Clients. */
  model?: string;
  kind: AllocationKind;
  /** The recipient. Required for `assign` and `reassign`. */
  to?: string;
  /** The current owner. Required for `reassign` and `release`. */
  from?: string;
  /** How many, 1–1000, from the whole result in `created_at, id` order. */
  count?: number;
  /** Or exactly these records, every one of which has to be eligible. */
  ids?: string[];
  scope?: AllocationScope;
  /**
   * A caller-chosen key. The same key again with the same request answers
   * the batch the first call made; with a different request it is a 409.
   */
  idempotencyKey?: string;
}

export interface AllocationUser {
  id: string;
  name: string | null;
  email: string | null;
}

export interface AllocationBatch {
  id: string;
  /** The model's slug. */
  model: string;
  modelId: string;
  kind: AllocationKind;
  to: AllocationUser | null;
  from: AllocationUser | null;
  requested: number;
  assigned: number;
  /** `{ kind: "ids" }` or `{ kind: "query", import?, filter?, search?, view? }`. */
  scope: JsonObject;
  idempotencyKey: string;
  createdBy: AllocationUser | null;
  createdAt: string;
  /** On one batch: what it moved. Up to the batch limit. */
  items?: AllocationItem[];
}

export interface AllocationItem {
  recordId: string;
  previousOwnerId: string | null;
}

export interface AllocationResult {
  batch: AllocationBatch;
  /** The key had been used before with this request; nothing was written. */
  replayed: boolean;
}

/**
 * What the dialog shows before anything is written. Nothing is reserved:
 * the number is true at the moment it was counted, and the commit checks
 * again — against the rows, in the same statement that changes them.
 */
export interface AllocationPreview {
  /** Candidates in the scope right now. */
  available: number;
  /** `count`, or how many ids were named. */
  requested: number;
  /** The batch limit the engine applies. */
  limit: number;
  to: AllocationUser | null;
  from: AllocationUser | null;
}

export interface AllocationListOptions {
  /** A model's slug or id. */
  model?: string;
  /** Batches to or from this user. */
  user?: string;
  /** Batches that moved this record. */
  record?: string;
  limit?: number;
  offset?: number;
}

export interface CrmAllocations {
  preview(actor: Actor, input: AllocationInput): Promise<AllocationPreview>;
  run(actor: Actor, input: AllocationInput): Promise<AllocationResult>;
  list(
    actor: Actor,
    options?: AllocationListOptions,
  ): Promise<{ batches: AllocationBatch[]; total: number }>;
  get(actor: Actor, id: string): Promise<AllocationBatch | null>;
}

/**
 * The sales overview: one row per salesperson, counted by the database.
 *
 * An administrator sees everybody and the pool; a salesperson sees their
 * own row and nothing that would tell them how big anybody else's book is.
 */
export interface SalesRow {
  user: {
    id: string;
    name: string | null;
    email: string;
    role: Role;
    status: UserStatus;
  };
  /** Active clients with this owner. */
  allocated: number;
  /** `status = in-contact`. */
  inContact: number;
  /** Lifecycle past `lead`: the SaaS saw them register. */
  registered: number;
  /** `lifecycle = paying`. */
  paying: number;
  /** Next contact today or overdue. */
  due: number;
  /** The later of the last sign-in and the last change to one of their clients. */
  lastActivityAt: string | null;
}

export interface SalesOverview {
  /** Active clients without an owner. `null` for a salesperson. */
  pool: number | null;
  team: SalesRow[];
}

export interface CrmSales {
  overview(actor: Actor): Promise<SalesOverview>;
}
