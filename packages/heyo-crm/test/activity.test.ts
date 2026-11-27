import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import type { ActivityPage } from "../src/types/activity";
import { body, createHarness, jsonRequest, users, type Harness } from "./support";

/**
 * The audit trail, read back (`GET /activity`).
 *
 * The lines are written by the services that cause them; what this suite
 * proves is the reading: newest first, people named rather than left as
 * ids, prefixes that narrow and widen it, and an administrator's door —
 * a salesperson's session and a SaaS key are refused.
 */
describe("the activity feed", () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
    const admin = await h.as(users.admin.id);
    await h.call(
      "/api/heyo-crm/users/invite",
      jsonRequest("POST", { email: "cezary@x.pl", role: "sales" }, admin),
    );
    await h.call(
      "/api/heyo-crm/models",
      jsonRequest("POST", { singular: "Contract", plural: "Contracts" }, admin),
    );
    await h.call(
      "/api/heyo-crm/auth/sign-in",
      jsonRequest("POST", { email: "nobody@x.pl", password: "wrong-password-1" }),
    );
  });

  afterAll(() => h.crm.close());

  test("lists what happened, newest first, with the person who did it named", async () => {
    const page = await body<ActivityPage>(
      await h.call("/api/heyo-crm/activity", await h.as(users.admin.id)),
    );
    const actions = page.entries.map((entry) => entry.action);
    expect(actions).toContain("user.invited");
    expect(actions).toContain("model.created");
    expect(actions).toContain("auth.sign_in.failed");
    expect(page.total).toBe(page.entries.length);

    const times = page.entries.map((entry) => entry.createdAt);
    expect([...times].sort().reverse()).toEqual(times);

    const invited = page.entries.find((entry) => entry.action === "user.invited");
    expect(invited?.actor).toEqual({
      id: users.admin.id,
      source: "session",
      name: "Owner",
      email: "owner@x.pl",
    });
    expect(invited?.subjectType).toBe("user");
    // A failed sign-in has nobody behind it, and never the address typed.
    const failed = page.entries.find((entry) => entry.action === "auth.sign_in.failed");
    expect(failed?.actor).toBeNull();
    expect(JSON.stringify(failed)).not.toContain("nobody@x.pl");
  });

  test("only and exclude narrow by action prefix; a prefix that is not one is refused", async () => {
    const admin = await h.as(users.admin.id);
    const work = await body<ActivityPage>(
      await h.call("/api/heyo-crm/activity?exclude=auth.", admin),
    );
    expect(work.entries.some((entry) => entry.action.startsWith("auth."))).toBe(false);
    expect(work.entries.length).toBeGreaterThan(0);

    const auth = await body<ActivityPage>(await h.call("/api/heyo-crm/activity?only=auth.", admin));
    expect(auth.entries.length).toBeGreaterThan(0);
    expect(auth.entries.every((entry) => entry.action.startsWith("auth."))).toBe(true);

    const paged = await body<ActivityPage>(await h.call("/api/heyo-crm/activity?limit=1", admin));
    expect(paged.entries).toHaveLength(1);
    expect(paged.total).toBeGreaterThan(1);

    expect((await h.call("/api/heyo-crm/activity?only=%25", admin)).status).toBe(422);
    expect((await h.call("/api/heyo-crm/activity?limit=0", admin)).status).toBe(422);
  });

  test("actor keeps one person's lines and since the recent ones; a date that is not one is refused", async () => {
    const admin = await h.as(users.admin.id);
    const mine = await body<ActivityPage>(
      await h.call(`/api/heyo-crm/activity?actor=${users.admin.id}`, admin),
    );
    expect(mine.entries.length).toBeGreaterThan(0);
    expect(mine.entries.every((entry) => entry.actor?.id === users.admin.id)).toBe(true);
    // Nobody signed in as the failed attempt, so it is not the owner's line.
    expect(mine.entries.some((entry) => entry.action === "auth.sign_in.failed")).toBe(false);

    const nobody = await body<ActivityPage>(
      await h.call("/api/heyo-crm/activity?actor=usr_nobody", admin),
    );
    expect(nobody).toEqual({ entries: [], total: 0 });

    const all = await body<ActivityPage>(await h.call("/api/heyo-crm/activity", admin));
    const past = await body<ActivityPage>(
      await h.call("/api/heyo-crm/activity?since=2000-01-01T00:00:00Z", admin),
    );
    expect(past.total).toBe(all.total);
    const future = await body<ActivityPage>(
      await h.call(
        `/api/heyo-crm/activity?since=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`,
        admin,
      ),
    );
    expect(future.total).toBe(0);

    expect((await h.call("/api/heyo-crm/activity?since=yesterday", admin)).status).toBe(422);
  });

  test("is the administrator's: a salesperson and an API key are refused", async () => {
    expect((await h.call("/api/heyo-crm/activity", await h.as(users.anna.id))).status).toBe(403);
    const key = await h.crm.auth.apiKeys.issue(
      { name: "saas", scopes: ["events:write", "clients:read"] },
      h.actor(users.admin.id),
    );
    expect(
      (await h.call("/api/heyo-crm/activity", { headers: { authorization: `Bearer ${key.key}` } }))
        .status,
    ).toBe(403);
    expect((await h.call("/api/heyo-crm/activity")).status).toBe(401);
  });
});
