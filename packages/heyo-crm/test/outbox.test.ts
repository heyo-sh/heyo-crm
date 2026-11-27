import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { heyoCrm } from "../src/config";
import { d1 } from "../src/db/d1";
import { sqlite } from "../src/db/sqlite";
import { Outbox } from "../src/engine/outbox";
import { crmQueue, crmScheduled, runDueJobs } from "../src/jobs/runner";
import { systemSchema } from "../src/schema/system";
import type { DatabaseAdapter } from "../src/types/database";
import type { CrmEvent } from "../src/types/events";
import type { CrmInstance } from "../src/types/instance";
import { fakeD1 } from "./fake-d1";

/**
 * The outbox: what is written with a change is delivered after it, once,
 * in order per subject, with retries and a dead state. The same suite runs
 * on SQLite (real transactions) and on the D1 driver (compensating path),
 * because the promise has to hold on both.
 */
const migration = () => readFile(join(import.meta.dirname, "../migrations/0000_init.sql"), "utf8");

async function prepared(adapter: DatabaseAdapter): Promise<DatabaseAdapter> {
  adapter.useSchema(systemSchema());
  await adapter.applyMigration({ id: "0000_init", content: await migration() });
  return adapter;
}

for (const [name, make] of [
  ["sqlite", () => sqlite(new Database(":memory:"))],
  ["d1", () => d1(fakeD1())],
] as const) {
  describe(`the outbox on ${name}`, () => {
    let adapter: DatabaseAdapter;
    let delivered: CrmEvent[];
    let clock: number;
    const now = () => new Date(clock);

    beforeEach(async () => {
      adapter = await prepared(make());
      delivered = [];
      clock = Date.UTC(2026, 2, 1, 10);
    });

    const outbox = (dispatch = async (event: CrmEvent) => void delivered.push(event)) =>
      new Outbox(adapter, dispatch, { now, backoff: (attempt) => 1000 * attempt });

    test("delivers appended events once, with actor and previous intact", async () => {
      const box = outbox();
      await adapter.transaction((tx) =>
        box.append(
          tx,
          [{ type: "client.assigned", data: { clientId: "rec_1" }, previous: { ownerId: null } }],
          {
            actor: { id: "usr_admin", source: "session", role: "admin", permissions: ["*"] },
            subjectType: "client",
            subjectId: "rec_1",
          },
        ),
      );
      expect(await box.drain()).toBe(1);
      expect(await box.drain()).toBe(0);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatchObject({
        type: "client.assigned",
        data: { clientId: "rec_1" },
        previous: { ownerId: null },
        actor: { id: "usr_admin", source: "session" },
      });
      expect(delivered[0]?.id).toMatch(/^evt_/);
    });

    test("one drain delivers a backlog larger than its page: an allocation of many is one call", async () => {
      const box = outbox();
      const events = Array.from({ length: 130 }, (_, index) => ({
        type: "client.assigned",
        data: { clientId: `rec_${index}` },
      }));
      await adapter.transaction((tx) => box.append(tx, events, { actor: null }));
      // Pages of fifty: three rounds, the last one short, in one call.
      expect(await box.drain(50)).toBe(130);
      expect(delivered).toHaveLength(130);
      expect(await box.drain(50)).toBe(0);
      // The round cap still holds: with a cap of one, one page.
      await adapter.transaction((tx) => box.append(tx, events.slice(0, 70), { actor: null }));
      expect(await box.drain(50, 1)).toBe(50);
      expect(await box.drain(50)).toBe(20);
    });

    test("retries a failing delivery with backoff and gives up after five", async () => {
      let attempts = 0;
      const box = outbox(async () => {
        attempts += 1;
        throw new Error("receiver down");
      });
      await adapter.transaction((tx) =>
        box.append(tx, [{ type: "client.updated", data: {} }], { actor: null }),
      );

      for (let attempt = 1; attempt <= 5; attempt += 1) {
        expect(await box.drain()).toBe(0);
        expect(attempts).toBe(attempt);
        // Not yet due: the backoff is in the future.
        expect(await box.drain()).toBe(0);
        expect(attempts).toBe(attempt);
        clock += 1000 * attempt;
      }
      // The sixth pass finds a dead row and leaves it alone.
      expect(await box.drain()).toBe(0);
      expect(attempts).toBe(5);

      const [row] = await adapter.transaction((tx) => adapter.query(tx, { table: "outbox" }));
      expect(row?.status).toBe("failed");
      expect(row?.error).toBe("receiver down");
    });

    test("keeps events about one subject in order", async () => {
      const seen: string[] = [];
      let failFirst = true;
      const box = outbox(async (event) => {
        if (failFirst && event.type === "client.assigned") {
          failFirst = false;
          throw new Error("flaky");
        }
        seen.push(event.type);
      });
      await adapter.transaction(async (tx) => {
        await box.append(tx, [{ type: "client.assigned", data: {} }], {
          actor: null,
          subjectType: "client",
          subjectId: "rec_1",
        });
        await box.append(tx, [{ type: "client.reassigned", data: {} }], {
          actor: null,
          subjectType: "client",
          subjectId: "rec_1",
        });
        await box.append(tx, [{ type: "client.created", data: {} }], {
          actor: null,
          subjectType: "client",
          subjectId: "rec_2",
        });
      });

      // First pass: the assignment fails, the reassignment is held back
      // behind it, the unrelated client goes through.
      expect(await box.drain()).toBe(1);
      expect(seen).toEqual(["client.created"]);
      clock += 1000;
      expect(await box.drain()).toBe(2);
      expect(seen).toEqual(["client.created", "client.assigned", "client.reassigned"]);
    });

    test("a row another worker claimed is not delivered twice", async () => {
      const box = outbox();
      await adapter.transaction((tx) =>
        box.append(tx, [{ type: "client.updated", data: {} }], { actor: null }),
      );
      // Somebody else is delivering it: the lease is in the future.
      await adapter.transaction((tx) =>
        adapter.mutate(tx, {
          kind: "update",
          table: "outbox",
          where: { kind: "compare", path: "status", operator: "eq", value: "pending" },
          set: { status: "delivering", attempts: 1, available_at: new Date(clock + 300_000) },
          returning: false,
        }),
      );
      expect(await box.drain()).toBe(0);
      expect(delivered).toHaveLength(0);
      // The lease expires: whoever held it died, and the row is claimable.
      clock += 300_001;
      expect(await box.drain()).toBe(1);
    });
  });
}

describe("the instance's event plumbing", () => {
  let crm: CrmInstance;

  beforeEach(async () => {
    crm = heyoCrm({ database: sqlite(new Database(":memory:")) });
    await prepared(await crm.database());
  });

  test("appendEvents + drainEvents reach listeners, and `*` hears everything", async () => {
    const heard: string[] = [];
    const off = crm.on("client.created", (event) => void heard.push(`specific:${event.type}`));
    crm.on("*", (event) => void heard.push(`any:${event.type}`));

    const adapter = await crm.database();
    await adapter.transaction((tx) =>
      crm.appendEvents(tx, [{ type: "client.created", data: { id: "rec_1" } }], { actor: null }),
    );
    expect(await crm.drainEvents()).toBe(1);
    expect(heard.sort()).toEqual(["any:client.created", "specific:client.created"]);

    off();
    await adapter.transaction((tx) =>
      crm.appendEvents(tx, [{ type: "client.created", data: { id: "rec_2" } }], { actor: null }),
    );
    await crm.drainEvents();
    expect(heard.filter((entry) => entry.startsWith("specific"))).toHaveLength(1);
  });

  test("concurrent drains share one pass", async () => {
    const adapter = await crm.database();
    await adapter.transaction((tx) =>
      crm.appendEvents(tx, [{ type: "client.created", data: {} }], { actor: null }),
    );
    const [a, b] = await Promise.all([crm.drainEvents(), crm.drainEvents()]);
    expect(a).toBe(1);
    expect(b).toBe(1);
  });

  test("runDueJobs runs the sweeps then drains; crmScheduled uses waitUntil", async () => {
    const adapter = await crm.database();
    await adapter.transaction((tx) =>
      crm.appendEvents(tx, [{ type: "client.created", data: {} }], { actor: null }),
    );
    const heard: string[] = [];
    crm.on("*", (event) => void heard.push(event.type));

    const report = await runDueJobs(crm);
    // The two hygiene sweeps and the webhook retry every installation has, with nothing due.
    expect(report.results).toEqual([
      { job: "session-cleanup", processed: 0, failed: 0, more: false },
      { job: "token-cleanup", processed: 0, failed: 0, more: false },
      { job: "webhook-retry", processed: 0, failed: 0, more: false },
    ]);
    expect(heard).toEqual(["client.created"]);

    const kept: Promise<unknown>[] = [];
    await adapter.transaction((tx) =>
      crm.appendEvents(tx, [{ type: "client.updated", data: {} }], { actor: null }),
    );
    await crmScheduled(crm)(
      { cron: "* * * * *" },
      {},
      { waitUntil: (promise) => void kept.push(promise) },
    );
    expect(kept).toHaveLength(1);
    expect(heard).toEqual(["client.created", "client.updated"]);
  });

  test("crmQueue acks a handled message and retries an unknown one", async () => {
    const handled: unknown[] = [];
    crm.queue.register("import.batch", async (body) => void handled.push(body));
    const acked: string[] = [];
    const retried: string[] = [];
    const message = (id: string, body: unknown) => ({
      body,
      ack: () => void acked.push(id),
      retry: () => void retried.push(id),
    });
    const original = console.warn;
    console.warn = () => undefined;
    try {
      await crmQueue(crm)({
        queue: "jobs",
        messages: [
          message("a", { type: "import.batch", importId: "imp_1" }),
          message("b", { type: "nobody.knows" }),
          message("c", "not an object"),
        ],
      });
    } finally {
      console.warn = original;
    }
    expect(handled).toEqual([{ type: "import.batch", importId: "imp_1" }]);
    expect(acked).toEqual(["a"]);
    expect(retried).toEqual(["b", "c"]);
    expect(crm.queue.list()).toEqual(["import.batch"]);
  });
});
