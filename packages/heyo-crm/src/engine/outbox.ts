import { createId, createOrderedId } from "../ids";
import { and, eq, inList, lt, lte, orderBy } from "../query";
import type { DatabaseAdapter } from "../types/database";
import type { CrmEvent } from "../types/events";
import type { EventMeta, PendingEvent } from "../types/instance";
import type { Row, Tx } from "../types/query";
import { asObject, toIso } from "./rows";

export const outboxTable = "outbox";

export interface OutboxOptions {
  /** Five attempts, then the delivery is dead. */
  maxAttempts?: number;
  /** Exponential by default: 1s, 2s, 4s, 8s. */
  backoff?: (attempt: number) => number;
  /** Abandoned deliveries become claimable again. Subscribers must deduplicate `event.id`. */
  leaseMs?: number;
  now?: () => Date;
}

export type EventDispatch = (event: CrmEvent) => Promise<void>;

/**
 * The transactional outbox, ported from Heyo CMS.
 *
 * Rows are written inside the transaction (or D1 batch) that produced them
 * and delivered afterwards. That is the whole mechanism behind two
 * promises: a rolled back write sends nothing, and a committed one
 * sends even if the process dies one line later. It also means an engine
 * without real transactions still has a defined behaviour — the row lands
 * in the same operation sequence as the record, and the worker is
 * idempotent because it claims a row before delivering it.
 *
 * `append` is what ordinary writes use. The allocation route does not call
 * it: it writes its outbox rows as statements inside the same `batch()` as
 * the owner change, with `rowValues()` giving it the exact shape.
 */
export class Outbox {
  private readonly maxAttempts: number;
  private readonly backoff: (attempt: number) => number;
  private readonly leaseMs: number;
  private readonly now: () => Date;

  constructor(
    private readonly adapter: DatabaseAdapter,
    private readonly dispatch: EventDispatch,
    options: OutboxOptions = {},
  ) {
    this.maxAttempts = options.maxAttempts ?? 5;
    this.backoff = options.backoff ?? ((attempt) => 1000 * 2 ** (attempt - 1));
    this.leaseMs = options.leaseMs ?? 300_000;
    this.now = options.now ?? (() => new Date());
  }

  /** The row one event becomes. Exported so a batch can write it itself. */
  static rowValues(event: PendingEvent, meta: EventMeta, now: Date): Row {
    return {
      id: createOrderedId("obx"),
      event_id: createId("evt"),
      type: event.type,
      payload: event.data,
      previous: event.previous ?? null,
      actor: meta.actor ? { id: meta.actor.id, source: meta.actor.source } : null,
      subject_type: meta.subjectType ?? null,
      subject_id: meta.subjectId ?? null,
      status: "pending",
      attempts: 0,
      available_at: now,
      processed_at: null,
      error: null,
      created_at: now,
    };
  }

  async append(tx: Tx, events: PendingEvent[], meta: EventMeta): Promise<void> {
    const now = this.now();
    for (const event of events) {
      await this.adapter.mutate(tx, {
        kind: "insert",
        table: outboxTable,
        returning: false,
        values: Outbox.rowValues(event, meta, now),
      });
    }
  }

  /**
   * Delivers what is due and reports how much it delivered.
   *
   * In pages of `limit`, until a page comes back short. The CMS this is
   * ported from drained one page, because a CMS write is one event; an
   * allocation of a thousand clients is a thousand rows, and one page per
   * request or per cron minute would hand the SaaS the last `client.assigned`
   * twenty minutes after the first. A page that claimed nothing — every row
   * waiting on an older one about the same client, or taken by another
   * drain — ends the loop too, and the round cap is the guard behind that.
   *
   * Claim, deliver, settle — three short transactions rather than one long
   * one, because a delivery is an HTTP call and holding a row lock across
   * it is how an outbox turns into an outage.
   */
  async drain(limit = 50, maxRounds = 100): Promise<number> {
    let delivered = 0;
    for (let round = 0; round < maxRounds; round += 1) {
      const page = await this.drainPage(limit);
      delivered += page.delivered;
      if (page.due < limit || page.claimed === 0) break;
    }
    return delivered;
  }

  private async drainPage(
    limit: number,
  ): Promise<{ due: number; claimed: number; delivered: number }> {
    const due = await this.adapter.transaction((tx) =>
      this.adapter.query(tx, {
        table: outboxTable,
        where: and(inList("status", ["pending", "delivering"]), lte("available_at", this.now())),
        orderBy: [orderBy("created_at", "asc"), orderBy("id", "asc")],
        limit,
      }),
    );

    let delivered = 0;
    let claims = 0;
    for (const row of due) {
      if (await this.hasPredecessor(row)) continue;
      const claimed = await this.claim(row);
      if (!claimed) continue;
      claims += 1;
      if (Number(claimed.attempts) > this.maxAttempts) {
        await this.settle(
          claimed,
          false,
          new Error("Delivery lease expired; attempt budget exhausted."),
        );
        continue;
      }
      try {
        await this.dispatch(toEvent(claimed));
        await this.settle(claimed, true);
        delivered += 1;
      } catch (error) {
        await this.settle(claimed, false, error);
      }
    }
    return { due: due.length, claimed: claims, delivered };
  }

  /**
   * Per-subject ordering: an older undelivered event about the same client
   * goes first. A webhook receiver that hears `client.reassigned` before
   * `client.assigned` would draw the wrong owner.
   */
  private async hasPredecessor(row: Row): Promise<boolean> {
    if (!row.subject_id) return false;
    const earlier = await this.adapter.transaction((tx) =>
      this.adapter.query(tx, {
        table: outboxTable,
        where: and(
          eq("subject_type", row.subject_type == null ? null : String(row.subject_type)),
          eq("subject_id", String(row.subject_id)),
          lt("id", String(row.id)),
          inList("status", ["pending", "delivering"]),
        ),
        limit: 1,
      }),
    );
    return earlier.length > 0;
  }

  /**
   * Takes ownership of a row, or finds out somebody else already has.
   *
   * A conditional update is the portable claim: it needs no row locking
   * and makes a second worker — or a retried request on serverless —
   * harmless.
   */
  private async claim(row: Row): Promise<Row | null> {
    const set: Row = {
      status: "delivering",
      attempts: Number(row.attempts ?? 0) + 1,
      available_at: new Date(this.now().getTime() + this.leaseMs),
    };
    const result = await this.adapter.transaction((tx) =>
      this.adapter.mutate(tx, {
        kind: "update",
        table: outboxTable,
        where: and(
          eq("id", String(row.id)),
          eq("status", String(row.status)),
          eq("attempts", Number(row.attempts ?? 0)),
          lte("available_at", this.now()),
        ),
        set,
        returning: false,
      }),
    );
    return result.count === 1 ? { ...row, ...set } : null;
  }

  private async settle(row: Row, success: boolean, error?: unknown): Promise<void> {
    const attempts = Number(row.attempts ?? 0);
    const exhausted = attempts >= this.maxAttempts;
    const set: Row = success
      ? { status: "delivered", attempts, processed_at: this.now(), error: null }
      : {
          status: exhausted ? "failed" : "pending",
          attempts,
          available_at: new Date(this.now().getTime() + this.backoff(attempts)),
          error: error instanceof Error ? error.message : String(error),
        };

    await this.adapter.transaction((tx) =>
      this.adapter.mutate(tx, {
        kind: "update",
        table: outboxTable,
        where: and(eq("id", String(row.id)), eq("status", "delivering"), eq("attempts", attempts)),
        set,
        returning: false,
      }),
    );
  }
}

function toEvent(row: Row): CrmEvent {
  const actor = asObject(row.actor);
  return {
    id: String(row.event_id),
    type: String(row.type),
    createdAt: toIso(row.created_at) ?? new Date().toISOString(),
    actor:
      typeof actor.id === "string"
        ? { id: actor.id, source: actor.source === "api-key" ? "api-key" : "session" }
        : null,
    data: asObject(row.payload),
    previous: row.previous === null || row.previous === undefined ? null : asObject(row.previous),
  };
}
