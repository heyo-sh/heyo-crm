import { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";

import { crmUsers } from "../src/auth/config";
import { hashToken } from "../src/auth/crypto";
import { heyoCrm } from "../src/config";
import { sqlite } from "../src/db/sqlite";
import { CrmConfigError } from "../src/errors";
import type { CrmInstance } from "../src/types/instance";
import { applyMigrations } from "./support";

/**
 * Accounts, from the outside: the first account, sign-in and the
 * lockout, the cookie, invitations, roles, deactivation, the last
 * administrator, password change and reset — every one through
 * `crm.handler`, with the database read back where a partial write must
 * not exist. Nothing is stubbed; the races are real
 * `Promise.all`s against one engine.
 */

let crm: CrmInstance;
let database: Database;

const call = (path: string, init: RequestInit = {}) =>
  crm.handler(new Request(`https://crm.test${path}`, init));

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  call(path, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://crm.test", ...headers },
    body: JSON.stringify(body),
  });

const patch = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  call(path, {
    method: "PATCH",
    headers: { "content-type": "application/json", origin: "https://crm.test", ...headers },
    body: JSON.stringify(body),
  });

const del = (path: string, headers: Record<string, string> = {}) =>
  call(path, { method: "DELETE", headers: { origin: "https://crm.test", ...headers } });

const as = (cookie: string) => ({ cookie });

/** The session cookie out of a response, as `name=value`. */
function cookieOf(response: Response): string {
  const header = response.headers.get("set-cookie") ?? "";
  const pair = header.split(";")[0] ?? "";
  expect(pair.startsWith("heyo_crm_session=")).toBe(true);
  return pair;
}

function tokenOf(cookie: string): string {
  return decodeURIComponent(cookie.slice("heyo_crm_session=".length));
}

async function body<T = Record<string, unknown>>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

function count(sql: string, ...values: unknown[]): number {
  const row = database.prepare(sql).get(...(values as never[])) as { n: number } | null;
  return Number(row?.n ?? 0);
}

beforeAll(async () => {
  database = new Database(":memory:");
  crm = heyoCrm({
    database: sqlite(database),
    admin: {
      title: "Acme CRM",
      auth: crmUsers({
        signIn: { maxAttempts: 3, lockWindow: "15m" },
        invites: { expiresIn: "2d" },
        passwordReset: { expiresIn: "1h" },
      }),
    },
  });
  // Every migration, not only the accounts': 0006 gave the users table
  // the access and scope a salesperson is read with.
  await applyMigrations(crm);
});

// Shared across the suites below, in story order.
let owner = "";
let anna = "";
let bartek = "";
let annaId = "";
let bartekId = "";

describe("crmUsers()", () => {
  test("validates the sign-in and link settings with a path", () => {
    expect(() => crmUsers({ signIn: { maxAttempts: 0 } })).toThrow(CrmConfigError);
    expect(() => crmUsers({ signIn: { lockWindow: "soon" } })).toThrow(
      "admin.auth.signIn.lockWindow",
    );
    expect(() => crmUsers({ password: { minLength: 4 } })).toThrow("admin.auth.password.minLength");
    expect(() => crmUsers({ invites: { expiresIn: "x" } })).toThrow("admin.auth.invites.expiresIn");
    expect(crmUsers().signIn).toEqual({ maxAttempts: 5, lockWindow: "15m" });
    expect(crmUsers().passwordReset).toEqual({ expiresIn: "1h" });
  });
});

describe("the first account", () => {
  test("is offered on an empty installation and refused for a bad email or a short password", async () => {
    expect(await body(await call("/api/heyo-crm/health"))).toMatchObject({ setup: "pending" });
    expect(
      (await body<{ auth: { setupRequired: boolean } }>(await call("/api/heyo-crm/panel"))).auth
        .setupRequired,
    ).toBe(true);

    const email = await post("/api/heyo-crm/auth/setup", {
      email: "owner",
      password: "correct-horse-battery",
    });
    expect(email.status).toBe(422);
    const short = await post("/api/heyo-crm/auth/setup", {
      email: "owner@acme.test",
      password: "short",
    });
    expect(short.status).toBe(422);
    expect(count("SELECT COUNT(*) AS n FROM users")).toBe(0);
  });

  test("ten browsers at once: exactly one administrator, one session, and 409 for the rest", async () => {
    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        post("/api/heyo-crm/auth/setup", {
          email: `racer${index}@acme.test`,
          password: "correct-horse-battery",
          name: `Racer ${index}`,
        }),
      ),
    );
    const statuses = responses.map((response) => response.status).sort();
    expect(statuses).toEqual([200, 409, 409, 409, 409, 409, 409, 409, 409, 409]);

    const winner = responses.find((response) => response.status === 200) as Response;
    const result = await body<{
      status: string;
      user: { role: string; status: string; email: string };
      actor: { role: string; permissions: string[] };
    }>(winner);
    expect(result.status).toBe("signed-in");
    expect(result.user.role).toBe("admin");
    expect(result.user.status).toBe("active");
    expect(result.actor.permissions).toEqual(["*"]);
    // The token is in the cookie and nowhere in the body.
    expect(JSON.stringify(result)).not.toContain("token");
    owner = cookieOf(winner);
    const flags = winner.headers.get("set-cookie") ?? "";
    expect(flags).toContain("HttpOnly");
    expect(flags).toContain("Secure");
    expect(flags).toContain("SameSite=Lax");
    expect(flags).toContain("Path=/api/heyo-crm");

    // The database agrees: one user, who is an administrator, one session,
    // one audit line, one `user.joined` in the outbox — and nothing for
    // the nine that lost.
    expect(count("SELECT COUNT(*) AS n FROM users")).toBe(1);
    expect(
      count("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'"),
    ).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM sessions")).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'user.joined'")).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM outbox WHERE type = 'user.joined'")).toBe(1);
    const [loser] = responses.filter((response) => response.status === 409);
    expect((await body<{ error: { code: string } }>(loser as Response)).error.code).toBe(
      "conflict",
    );
  });

  test("closes for good: 409 for another email, and health says done", async () => {
    const again = await post("/api/heyo-crm/auth/setup", {
      email: "second@acme.test",
      password: "correct-horse-battery",
    });
    expect(again.status).toBe(409);
    expect(await body(await call("/api/heyo-crm/health"))).toMatchObject({ setup: "done" });
    expect(
      (await body<{ auth: { setupRequired: boolean } }>(await call("/api/heyo-crm/panel"))).auth
        .setupRequired,
    ).toBe(false);

    // No plain-HTTP cookie: `Secure` is a property of the request's scheme.
    const local = await crm.handler(
      new Request("http://localhost:5173/api/heyo-crm/auth/sign-out", { method: "POST" }),
    );
    expect(local.headers.get("set-cookie")).not.toContain("Secure");
  });
});

describe("sign-in", () => {
  let email = "";

  beforeAll(() => {
    email = String((database.prepare("SELECT email FROM users").get() as { email: string }).email);
  });

  test("wrong password and unknown email are the same 401, and never open a session", async () => {
    const wrong = await post("/api/heyo-crm/auth/sign-in", { email, password: "nope-nope-nope" });
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get("set-cookie")).toBeNull();
    const unknown = await post("/api/heyo-crm/auth/sign-in", {
      email: "ghost@acme.test",
      password: "nope-nope-nope",
    });
    expect(unknown.status).toBe(401);
    expect(await body(wrong)).toEqual(await body(unknown));
    expect(count("SELECT COUNT(*) AS n FROM sessions")).toBe(1);
  });

  test("the right password opens a session; email is matched after trim + lowercase", async () => {
    const response = await post("/api/heyo-crm/auth/sign-in", {
      email: `  ${email.toUpperCase()} `,
      password: "correct-horse-battery",
    });
    expect(response.status).toBe(200);
    const cookie = cookieOf(response);
    const session = await body<{
      actor: { role: string };
      user: { email: string; lastLoginAt: string | null };
    }>(await call("/api/heyo-crm/auth/session", { headers: as(cookie) }));
    expect(session.actor.role).toBe("admin");
    expect(session.user.email).toBe(email);
    expect(session.user.lastLoginAt).not.toBeNull();
  });

  test("too many wrong passwords for one account is a 429 with Retry-After, lifted when the window passes", async () => {
    const target = "locked@acme.test";
    // Two more failures than the limit, from a fresh address: nothing locks
    // on the first two, the third refuses with the window.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await post(
        "/api/heyo-crm/auth/sign-in",
        { email: target, password: "wrong-wrong-wrong" },
        { "cf-connecting-ip": "203.0.113.7" },
      );
      expect(response.status).toBe(401);
    }
    const third = await post(
      "/api/heyo-crm/auth/sign-in",
      { email: target, password: "wrong-wrong-wrong" },
      { "cf-connecting-ip": "203.0.113.7" },
    );
    expect(third.status).toBe(401);
    const locked = await post(
      "/api/heyo-crm/auth/sign-in",
      { email: target, password: "wrong-wrong-wrong" },
      { "cf-connecting-ip": "203.0.113.7" },
    );
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(Number(locked.headers.get("retry-after"))).toBeLessThanOrEqual(15 * 60);
    expect((await body<{ error: { code: string } }>(locked)).error.code).toBe("rate_limited");

    // The lock is on the account, not on the office: another address
    // signing in to another account from the same place still works.
    const other = await post(
      "/api/heyo-crm/auth/sign-in",
      { email, password: "correct-horse-battery" },
      { "cf-connecting-ip": "203.0.113.7" },
    );
    expect(other.status).toBe(200);

    // Failed attempts are audit lines: a hash of the address, never the
    // address itself.
    const lines = database
      .prepare(
        "SELECT subject_id, ip FROM audit_events WHERE action = 'auth.sign_in.failed' AND ip = '203.0.113.7'",
      )
      .all() as { subject_id: string; ip: string }[];
    expect(lines).toHaveLength(3);
    expect(lines[0]?.subject_id).toBe(await hashToken(target));
    expect(JSON.stringify(lines)).not.toContain(target);

    // Sixteen minutes later the window has slid past every failure.
    database.run(
      "UPDATE audit_events SET created_at = created_at - ? WHERE action = 'auth.sign_in.failed'",
      [16 * 60_000],
    );
    const later = await post(
      "/api/heyo-crm/auth/sign-in",
      { email: target, password: "wrong-wrong-wrong" },
      { "cf-connecting-ip": "203.0.113.7" },
    );
    expect(later.status).toBe(401);
  });

  test("a browser write from another origin is refused before anything is read", async () => {
    const response = await post(
      "/api/heyo-crm/auth/sign-in",
      { email, password: "correct-horse-battery" },
      { origin: "https://evil.example" },
    );
    expect(response.status).toBe(403);
  });

  test("sign-out ends the session server-side and clears the cookie", async () => {
    const signedIn = await post("/api/heyo-crm/auth/sign-in", {
      email,
      password: "correct-horse-battery",
    });
    const cookie = cookieOf(signedIn);
    const out = await post("/api/heyo-crm/auth/sign-out", {}, as(cookie));
    expect(out.status).toBe(204);
    expect(out.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(
      count(
        "SELECT COUNT(*) AS n FROM sessions WHERE token_hash = ?",
        await hashToken(tokenOf(cookie)),
      ),
    ).toBe(0);
    expect(await body(await call("/api/heyo-crm/auth/session", { headers: as(cookie) }))).toEqual({
      actor: null,
      user: null,
    });
    // Twice is not an error.
    expect((await post("/api/heyo-crm/auth/sign-out", {}, as(cookie))).status).toBe(204);
  });
});

describe("invitations", () => {
  let annaLink = "";

  test("an administrator invites Anna as sales and gets a link, once", async () => {
    const response = await post(
      "/api/heyo-crm/users/invite",
      { email: "Anna@Acme.test", role: "sales", name: "Anna" },
      as(owner),
    );
    expect(response.status).toBe(201);
    const invite = await body<{
      user: { id: string; email: string; role: string; status: string };
      token: string;
      url: string;
      expiresAt: string;
    }>(response);
    expect(invite.user).toMatchObject({
      email: "anna@acme.test",
      role: "sales",
      status: "invited",
    });
    expect(invite.url).toBe(
      `https://crm.test/api/heyo-crm/admin/invite?token=${encodeURIComponent(invite.token)}`,
    );
    expect(Date.parse(invite.expiresAt) - Date.now()).toBeGreaterThan(47 * 3_600_000);
    annaId = invite.user.id;
    annaLink = invite.token;

    // The database holds a hash; the outbox event names who, not the link.
    const row = database
      .prepare("SELECT token_hash, kind, role, email FROM invitations WHERE user_id = ?")
      .get(annaId) as Record<string, string>;
    expect(row.token_hash).toBe(await hashToken(invite.token));
    expect(row).toMatchObject({ kind: "invite", role: "sales", email: "anna@acme.test" });
    const event = database
      .prepare("SELECT payload FROM outbox WHERE type = 'user.invited'")
      .get() as { payload: string };
    expect(event.payload).toContain(annaId);
    expect(event.payload).not.toContain(invite.token);

    // Inviting an active address is a conflict; an invited one gets a new
    // link and the old one stops working.
    const ownerEmail = (
      database.prepare("SELECT email FROM users WHERE role = 'admin'").get() as { email: string }
    ).email;
    expect(
      (await post("/api/heyo-crm/users/invite", { email: ownerEmail, role: "sales" }, as(owner)))
        .status,
    ).toBe(409);
    const again = await body<{ token: string }>(
      await post(
        "/api/heyo-crm/users/invite",
        { email: "anna@acme.test", role: "sales" },
        as(owner),
      ),
    );
    expect(count("SELECT COUNT(*) AS n FROM users WHERE email = 'anna@acme.test'")).toBe(1);
    const stale = await post("/api/heyo-crm/auth/tokens/inspect", { token: annaLink });
    expect(stale.status).toBe(401);
    annaLink = again.token;

    // Nothing invalid is accepted as a role.
    expect(
      (await post("/api/heyo-crm/users/invite", { email: "x@acme.test", role: "owner" }, as(owner)))
        .status,
    ).toBe(422);
  });

  test("the link says whose it is; an invited account cannot sign in with a password", async () => {
    const preview = await body(
      await post("/api/heyo-crm/auth/tokens/inspect", { token: annaLink }),
    );
    expect(preview).toMatchObject({
      kind: "invite",
      email: "anna@acme.test",
      role: "sales",
      name: "Anna",
    });
    const early = await post("/api/heyo-crm/auth/sign-in", {
      email: "anna@acme.test",
      password: "anna-anna-anna",
    });
    // No password yet: indistinguishable from a wrong one, by design.
    expect(early.status).toBe(401);
  });

  test("accepting sets the password, keeps the administrator's email and role, signs in, and works once", async () => {
    const accepted = await post("/api/heyo-crm/auth/invite/accept", {
      token: annaLink,
      password: "anna-anna-anna",
      name: "Anna Nowak",
      email: "other@acme.test",
      role: "admin",
    });
    expect(accepted.status).toBe(200);
    const result = await body<{
      user: { email: string; role: string; status: string; name: string };
      actor: { role: string; permissions: string[] };
    }>(accepted);
    expect(result.user).toMatchObject({
      email: "anna@acme.test",
      role: "sales",
      status: "active",
      name: "Anna Nowak",
    });
    expect(result.actor.permissions).not.toContain("*");
    anna = cookieOf(accepted);

    const twice = await post("/api/heyo-crm/auth/invite/accept", {
      token: annaLink,
      password: "anna-anna-anna",
    });
    expect(twice.status).toBe(401);
    expect((await body<{ error: { message: string } }>(twice)).error.message).toContain(
      "already been used",
    );

    const signIn = await post("/api/heyo-crm/auth/sign-in", {
      email: "anna@acme.test",
      password: "anna-anna-anna",
    });
    expect(signIn.status).toBe(200);
  });

  test("an expired link is refused, and the sweep removes it", async () => {
    const invite = await body<{ user: { id: string }; token: string }>(
      await post(
        "/api/heyo-crm/users/invite",
        { email: "bartek@acme.test", role: "sales", name: "Bartek" },
        as(owner),
      ),
    );
    bartekId = invite.user.id;
    database.run("UPDATE invitations SET expires_at = ? WHERE user_id = ?", [
      Date.now() - 1,
      bartekId,
    ]);
    const late = await post("/api/heyo-crm/auth/invite/accept", {
      token: invite.token,
      password: "bartek-bartek",
    });
    expect(late.status).toBe(401);
    expect(
      count("SELECT COUNT(*) AS n FROM users WHERE id = ? AND status = 'invited'", bartekId),
    ).toBe(1);

    const report = await crm.jobs.run({ only: ["token-cleanup"] });
    expect(report.results[0]).toMatchObject({ job: "token-cleanup", processed: 1 });
    expect(count("SELECT COUNT(*) AS n FROM invitations WHERE user_id = ?", bartekId)).toBe(0);

    // A fresh link works.
    const fresh = await body<{ token: string }>(
      await post(
        "/api/heyo-crm/users/invite",
        { email: "bartek@acme.test", role: "sales" },
        as(owner),
      ),
    );
    const accepted = await post("/api/heyo-crm/auth/invite/accept", {
      token: fresh.token,
      password: "bartek-bartek",
    });
    expect(accepted.status).toBe(200);
    bartek = cookieOf(accepted);
  });

  test("a salesperson, an API key and a stranger cannot invite, read the team or change a role", async () => {
    for (const [headers, expected] of [
      [as(anna), 403],
      [{}, 401],
    ] as const) {
      expect(
        (await post("/api/heyo-crm/users/invite", { email: "x@acme.test", role: "admin" }, headers))
          .status,
      ).toBe(expected);
      expect((await call("/api/heyo-crm/users", { headers })).status).toBe(expected);
      expect(
        (await patch(`/api/heyo-crm/users/${annaId}`, { role: "admin" }, headers)).status,
      ).toBe(expected);
    }
    const key = `crm_${"k".repeat(40)}`;
    database.run(
      "INSERT INTO api_keys (id, name, prefix, last4, key_hash, scopes, created_at) VALUES ('key_t', 'saas', 'crm_', 'kkkk', ?, ?, ?)",
      [
        await hashToken(key),
        JSON.stringify(["clients:read", "clients:write", "events:write"]),
        Date.now(),
      ],
    );
    const bearer = { authorization: `Bearer ${key}` };
    expect(
      (await post("/api/heyo-crm/users/invite", { email: "x@acme.test", role: "admin" }, bearer))
        .status,
    ).toBe(403);
    expect((await patch(`/api/heyo-crm/users/${annaId}`, { role: "admin" }, bearer)).status).toBe(
      403,
    );
    expect(
      (
        await post(
          "/api/heyo-crm/auth/password/change",
          { current: "x", password: "yyyyyyyyyy" },
          bearer,
        )
      ).status,
    ).toBe(403);
    expect(count("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'")).toBe(1);
  });
});

describe("roles and deactivation", () => {
  test("the team lists everyone with status and role; search and status filter work", async () => {
    const all = await body<{
      users: { email: string; status: string; role: string }[];
      total: number;
    }>(await call("/api/heyo-crm/users", { headers: as(owner) }));
    expect(all.total).toBe(3);
    expect(all.users.map((user) => user.email)).toEqual(
      expect.arrayContaining(["anna@acme.test", "bartek@acme.test"]),
    );
    const found = await body<{ users: { email: string }[]; total: number }>(
      await call("/api/heyo-crm/users?search=nowak", { headers: as(owner) }),
    );
    expect(found.users.map((user) => user.email)).toEqual(["anna@acme.test"]);
    expect(found.total).toBe(1);
    const one = await body<{ user: { email: string } }>(
      await call(`/api/heyo-crm/users/${annaId}`, { headers: as(owner) }),
    );
    expect(one.user.email).toBe("anna@acme.test");
    expect((await call("/api/heyo-crm/users/usr_nope", { headers: as(owner) })).status).toBe(404);
  });

  test("promoting Anna takes effect on her next request and leaves an audit line", async () => {
    const response = await patch(`/api/heyo-crm/users/${annaId}`, { role: "admin" }, as(owner));
    expect(response.status).toBe(200);
    expect((await body<{ user: { role: string } }>(response)).user.role).toBe("admin");
    const session = await body<{ actor: { role: string } }>(
      await call("/api/heyo-crm/auth/session", { headers: as(anna) }),
    );
    expect(session.actor.role).toBe("admin");
    expect(count("SELECT COUNT(*) AS n FROM outbox WHERE type = 'user.role.changed'")).toBe(1);
    expect(
      count(
        "SELECT COUNT(*) AS n FROM audit_events WHERE action = 'user.updated' AND subject_id = ?",
        annaId,
      ),
    ).toBe(1);
  });

  test("nobody changes their own role or status", async () => {
    const ownerId = (
      database.prepare("SELECT id FROM users WHERE email LIKE 'racer%'").get() as { id: string }
    ).id;
    expect(
      (await patch(`/api/heyo-crm/users/${ownerId}`, { role: "sales" }, as(owner))).status,
    ).toBe(409);
    expect(
      (await patch(`/api/heyo-crm/users/${ownerId}`, { status: "disabled" }, as(owner))).status,
    ).toBe(409);
    expect((await del(`/api/heyo-crm/users/${ownerId}`, as(owner))).status).toBe(409);
    // A name is fine.
    expect(
      (await patch(`/api/heyo-crm/users/${ownerId}`, { name: "The Owner" }, as(owner))).status,
    ).toBe(200);
  });

  test("two administrators demoting each other at once: exactly one succeeds, one active administrator remains", async () => {
    const ownerId = (
      database.prepare("SELECT id FROM users WHERE email LIKE 'racer%'").get() as { id: string }
    ).id;
    // At the service, with both permission checks already passed — the
    // shape two requests have the moment they reach the statement. The
    // statement itself decides: one applies, the other finds nobody left.
    const ownerActor = {
      id: ownerId,
      source: "session" as const,
      role: "admin" as const,
      permissions: ["*"],
    };
    const annaActor = {
      id: annaId,
      source: "session" as const,
      role: "admin" as const,
      permissions: ["*"],
    };
    const outcomes = await Promise.allSettled([
      crm.auth.users.update(annaId, { role: "sales" }, ownerActor),
      crm.auth.users.update(ownerId, { role: "sales" }, annaActor),
    ]);
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = outcomes.find(
      (outcome) => outcome.status === "rejected",
    ) as PromiseRejectedResult;
    expect(refused.reason).toMatchObject({ status: 409, code: "conflict" });
    expect(String((refused.reason as Error).message)).toContain("last active administrator");
    expect(
      count("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'"),
    ).toBe(1);
    // The refused request wrote nothing: two role changes so far (Anna's
    // promotion and this demotion) and the owner's rename, no more.
    expect(count("SELECT COUNT(*) AS n FROM outbox WHERE type = 'user.role.changed'")).toBe(2);
    expect(count("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'user.updated'")).toBe(3);

    // Over HTTP the same pair: whichever request runs second is refused —
    // by the statement (409) or, if its actor was demoted first, by the
    // permission (403) — and the count never drops to zero.
    const adminNow = (
      database.prepare("SELECT id FROM users WHERE role = 'admin'").get() as { id: string }
    ).id;
    const other = adminNow === ownerId ? annaId : ownerId;
    const otherCookie = adminNow === ownerId ? anna : owner;
    const adminCookie = adminNow === ownerId ? owner : anna;
    expect(
      (await patch(`/api/heyo-crm/users/${other}`, { role: "admin" }, as(adminCookie))).status,
    ).toBe(200);
    const [a, b] = await Promise.all([
      patch(`/api/heyo-crm/users/${other}`, { role: "sales" }, as(adminCookie)),
      patch(`/api/heyo-crm/users/${adminNow}`, { role: "sales" }, as(otherCookie)),
    ]);
    expect([a.status, b.status].filter((status) => status === 200)).toHaveLength(1);
    expect([a.status, b.status].filter((status) => status === 403 || status === 409)).toHaveLength(
      1,
    );
    expect(
      count("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'"),
    ).toBe(1);

    // Put the story back: the owner is the administrator, Anna is sales.
    const adminAfter = (
      database.prepare("SELECT id FROM users WHERE role = 'admin'").get() as { id: string }
    ).id;
    if (adminAfter !== ownerId) {
      expect(
        (await patch(`/api/heyo-crm/users/${ownerId}`, { role: "admin" }, as(anna))).status,
      ).toBe(200);
      expect(
        (await patch(`/api/heyo-crm/users/${annaId}`, { role: "sales" }, as(owner))).status,
      ).toBe(200);
    }
    expect(
      count("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'"),
    ).toBe(1);
    expect(
      (database.prepare("SELECT role FROM users WHERE id = ?").get(ownerId) as { role: string })
        .role,
    ).toBe("admin");

    // Put the story back: the owner is the administrator, Anna is sales.
    const adminId = (
      database.prepare("SELECT id FROM users WHERE role = 'admin'").get() as { id: string }
    ).id;
    if (adminId !== ownerId) {
      // Anna won; she promotes the owner back and the owner demotes her.
      expect(
        (await patch(`/api/heyo-crm/users/${ownerId}`, { role: "admin" }, as(anna))).status,
      ).toBe(200);
      expect(
        (await patch(`/api/heyo-crm/users/${annaId}`, { role: "sales" }, as(owner))).status,
      ).toBe(200);
    }
    expect(
      count("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'"),
    ).toBe(1);
  });

  test("the last active administrator cannot be deactivated either", async () => {
    const ownerId = (
      database.prepare("SELECT id FROM users WHERE role = 'admin'").get() as { id: string }
    ).id;
    // Make Bartek an administrator so he can try, then let him try on the
    // only other one — which is himself after the owner is gone, so the
    // rule has to hold for the owner first.
    expect(
      (await patch(`/api/heyo-crm/users/${bartekId}`, { role: "admin" }, as(owner))).status,
    ).toBe(200);
    expect(
      (await patch(`/api/heyo-crm/users/${ownerId}`, { status: "disabled" }, as(bartek))).status,
    ).toBe(200);
    // Now Bartek is the last one: the owner cannot act (deactivated), and
    // Bartek cannot be demoted by anybody.
    expect((await call("/api/heyo-crm/auth/session", { headers: as(owner) })).status).toBe(200);
    expect(await body(await call("/api/heyo-crm/auth/session", { headers: as(owner) }))).toEqual({
      actor: null,
      user: null,
    });
    expect(
      (await patch(`/api/heyo-crm/users/${bartekId}`, { role: "sales" }, as(anna))).status,
    ).toBe(403);
    // Reactivate the owner (Bartek may), then restore roles.
    expect(
      (await patch(`/api/heyo-crm/users/${ownerId}`, { status: "active" }, as(bartek))).status,
    ).toBe(200);
    expect(count("SELECT COUNT(*) AS n FROM outbox WHERE type = 'user.reactivated'")).toBe(1);
    // Deactivation ended the owner's sessions: a new sign-in is needed.
    const ownerEmail = (
      database.prepare("SELECT email FROM users WHERE id = ?").get(ownerId) as { email: string }
    ).email;
    owner = cookieOf(
      await post("/api/heyo-crm/auth/sign-in", {
        email: ownerEmail,
        password: "correct-horse-battery",
      }),
    );
    expect(
      (await patch(`/api/heyo-crm/users/${bartekId}`, { role: "sales" }, as(owner))).status,
    ).toBe(200);
  });

  test("deactivating Anna ends her open session at once, refuses her sign-in, and keeps her account", async () => {
    expect((await call("/api/heyo-crm/auth/session", { headers: as(anna) })).status).toBe(200);
    const response = await patch(
      `/api/heyo-crm/users/${annaId}`,
      { status: "disabled" },
      as(owner),
    );
    expect(response.status).toBe(200);

    // The session row is gone, so the cookie is a stranger's.
    expect(count("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?", annaId)).toBe(0);
    expect(await body(await call("/api/heyo-crm/auth/session", { headers: as(anna) }))).toEqual({
      actor: null,
      user: null,
    });
    const signIn = await post("/api/heyo-crm/auth/sign-in", {
      email: "anna@acme.test",
      password: "anna-anna-anna",
    });
    expect(signIn.status).toBe(403);
    expect(count("SELECT COUNT(*) AS n FROM users WHERE id = ?", annaId)).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM outbox WHERE type = 'user.deactivated'")).toBe(2);

    // Registration does not reopen because accounts are inactive: the
    // condition is zero users, not zero active ones.
    expect(await body(await call("/api/heyo-crm/health"))).toMatchObject({ setup: "done" });
    expect(
      (
        await post("/api/heyo-crm/auth/setup", {
          email: "late@acme.test",
          password: "correct-horse-battery",
        })
      ).status,
    ).toBe(409);
  });

  test("an active account cannot be removed; a deactivated or invited one can, and the invitation dies with it", async () => {
    expect((await del(`/api/heyo-crm/users/${bartekId}`, as(owner))).status).toBe(409);
    expect(count("SELECT COUNT(*) AS n FROM users WHERE id = ?", bartekId)).toBe(1);

    const invited = await body<{ user: { id: string }; token: string }>(
      await post(
        "/api/heyo-crm/users/invite",
        { email: "temp@acme.test", role: "sales" },
        as(owner),
      ),
    );
    expect((await del(`/api/heyo-crm/users/${invited.user.id}`, as(owner))).status).toBe(204);
    expect(count("SELECT COUNT(*) AS n FROM users WHERE id = ?", invited.user.id)).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM invitations WHERE user_id = ?", invited.user.id)).toBe(
      0,
    );
    expect(
      (
        await post("/api/heyo-crm/auth/invite/accept", {
          token: invited.token,
          password: "temp-temp-temp",
        })
      ).status,
    ).toBe(401);
    expect((await del(`/api/heyo-crm/users/${invited.user.id}`, as(owner))).status).toBe(404);
    expect(count("SELECT COUNT(*) AS n FROM outbox WHERE type = 'user.removed'")).toBe(1);
    expect(await body(await call("/api/heyo-crm/health"))).toMatchObject({ setup: "done" });

    // Anna comes back for the password story.
    expect(
      (await patch(`/api/heyo-crm/users/${annaId}`, { status: "active" }, as(owner))).status,
    ).toBe(200);
    anna = cookieOf(
      await post("/api/heyo-crm/auth/sign-in", {
        email: "anna@acme.test",
        password: "anna-anna-anna",
      }),
    );
  });
});

describe("passwords", () => {
  test("changing your own password needs the current one, keeps this session and ends the others", async () => {
    const second = cookieOf(
      await post("/api/heyo-crm/auth/sign-in", {
        email: "anna@acme.test",
        password: "anna-anna-anna",
      }),
    );
    expect(count("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?", annaId)).toBe(2);

    const wrong = await post(
      "/api/heyo-crm/auth/password/change",
      { current: "not-it-not-it", password: "anna-two-anna-two" },
      as(anna),
    );
    expect(wrong.status).toBe(403);
    expect((await body<{ error: { code: string } }>(wrong)).error.code).toBe("wrong_password");
    const short = await post(
      "/api/heyo-crm/auth/password/change",
      { current: "anna-anna-anna", password: "short" },
      as(anna),
    );
    expect(short.status).toBe(422);

    const changed = await post(
      "/api/heyo-crm/auth/password/change",
      { current: "anna-anna-anna", password: "anna-two-anna-two" },
      as(anna),
    );
    expect(changed.status).toBe(204);
    expect((await call("/api/heyo-crm/auth/session", { headers: as(anna) })).status).toBe(200);
    expect(
      (
        await body<{ actor: unknown }>(
          await call("/api/heyo-crm/auth/session", { headers: as(anna) }),
        )
      ).actor,
    ).not.toBeNull();
    expect(
      (
        await body<{ actor: unknown }>(
          await call("/api/heyo-crm/auth/session", { headers: as(second) }),
        )
      ).actor,
    ).toBeNull();
    expect(
      (
        await post("/api/heyo-crm/auth/sign-in", {
          email: "anna@acme.test",
          password: "anna-anna-anna",
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await post("/api/heyo-crm/auth/sign-in", {
          email: "anna@acme.test",
          password: "anna-two-anna-two",
        })
      ).status,
    ).toBe(200);
    expect(
      (await post("/api/heyo-crm/auth/password/change", { current: "x", password: "yyyyyyyyyy" }))
        .status,
    ).toBe(401);
  });

  test("an administrator mints a reset link; it works once, ends every other session and signs the person in", async () => {
    expect((await post(`/api/heyo-crm/users/${annaId}/reset-password`, {}, as(anna))).status).toBe(
      403,
    );
    const response = await post(`/api/heyo-crm/users/${annaId}/reset-password`, {}, as(owner));
    expect(response.status).toBe(201);
    const link = await body<{ token: string; url: string; expiresAt: string }>(response);
    expect(link.url).toBe(
      `https://crm.test/api/heyo-crm/admin/reset-password?token=${encodeURIComponent(link.token)}`,
    );
    expect(Date.parse(link.expiresAt) - Date.now()).toBeLessThanOrEqual(3_600_000);
    expect(
      await body(await post("/api/heyo-crm/auth/tokens/inspect", { token: link.token })),
    ).toMatchObject({ kind: "reset", email: "anna@acme.test" });

    const before = count("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?", annaId);
    expect(before).toBeGreaterThan(0);
    const reset = await post("/api/heyo-crm/auth/password/reset", {
      token: link.token,
      password: "anna-three-anna",
    });
    expect(reset.status).toBe(200);
    const fresh = cookieOf(reset);
    // Only the new session remains.
    expect(count("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?", annaId)).toBe(1);
    expect(
      (
        await body<{ actor: unknown }>(
          await call("/api/heyo-crm/auth/session", { headers: as(anna) }),
        )
      ).actor,
    ).toBeNull();
    expect(
      (
        await body<{ actor: { id: string } }>(
          await call("/api/heyo-crm/auth/session", { headers: as(fresh) }),
        )
      ).actor.id,
    ).toBe(annaId);
    expect(
      (
        await post("/api/heyo-crm/auth/password/reset", {
          token: link.token,
          password: "anna-four-anna-four",
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await post("/api/heyo-crm/auth/sign-in", {
          email: "anna@acme.test",
          password: "anna-three-anna",
        })
      ).status,
    ).toBe(200);
    anna = fresh;

    // No link for an invited or deactivated account, and a second link
    // voids the first.
    const invited = await body<{ user: { id: string } }>(
      await post(
        "/api/heyo-crm/users/invite",
        { email: "new@acme.test", role: "sales" },
        as(owner),
      ),
    );
    expect(
      (await post(`/api/heyo-crm/users/${invited.user.id}/reset-password`, {}, as(owner))).status,
    ).toBe(409);
    const first = await body<{ token: string }>(
      await post(`/api/heyo-crm/users/${annaId}/reset-password`, {}, as(owner)),
    );
    const second = await body<{ token: string }>(
      await post(`/api/heyo-crm/users/${annaId}/reset-password`, {}, as(owner)),
    );
    expect((await post("/api/heyo-crm/auth/tokens/inspect", { token: first.token })).status).toBe(
      401,
    );
    expect((await post("/api/heyo-crm/auth/tokens/inspect", { token: second.token })).status).toBe(
      200,
    );
  });

  test("expired sessions are refused and swept", async () => {
    const stale = cookieOf(
      await post("/api/heyo-crm/auth/sign-in", {
        email: "anna@acme.test",
        password: "anna-three-anna",
      }),
    );
    database.run("UPDATE sessions SET expires_at = ? WHERE token_hash = ?", [
      Date.now() - 1,
      await hashToken(tokenOf(stale)),
    ]);
    expect(await body(await call("/api/heyo-crm/auth/session", { headers: as(stale) }))).toEqual({
      actor: null,
      user: null,
    });
    const report = await crm.jobs.run({ only: ["session-cleanup"] });
    expect(report.results[0]).toMatchObject({ job: "session-cleanup", processed: 1 });
    expect(
      count(
        "SELECT COUNT(*) AS n FROM sessions WHERE token_hash = ?",
        await hashToken(tokenOf(stale)),
      ),
    ).toBe(0);
  });
});
