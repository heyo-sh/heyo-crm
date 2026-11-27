import {
  credentials,
  expect,
  noState,
  signedInContext,
  storageStatePath,
  test,
} from "./helpers/accounts";
import { Api, errorCode, panelPath } from "./helpers/api";
import { count, query } from "./helpers/db";

/**
 * E2E-02 — the first account is the administrator, then registration is
 * closed; E2E-03 — the team joins by invitation; the part of E2E-12 that
 * is about accounts. The bootstrap already did the happy path through the
 * panel (register, invite, join); this file is what has to be refused, and
 * the race on an installation nobody has claimed yet, which runs on the
 * second, empty Worker the harness started for exactly this.
 */
test.describe.configure({ mode: "serial" });

test.describe("E2E-02 — the first account, raced", () => {
  test("ten concurrent registrations on an empty installation: one administrator, nine refusals, then closed for good", async ({
    fresh,
    freshPage,
  }) => {
    const before = await fresh.get<{ setup: string }>("/health");
    expect(before.body.setup).toBe("pending");
    const described = await fresh.get<{ auth: { setupRequired: boolean } }>("/panel");
    expect(described.body.auth.setupRequired).toBe(true);

    const racers = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        fresh.post<{ user: { id: string; role: string; email: string } }>("/auth/setup", {
          email: `racer-${index}@example.test`,
          password: `racer-${index}-password-long`,
        }),
      ),
    );
    const statuses = racers.map((answer) => answer.status).sort((left, right) => left - right);
    expect(statuses).toEqual([200, 409, 409, 409, 409, 409, 409, 409, 409, 409]);
    const winner = racers.find((answer) => answer.status === 200);
    expect(winner?.body.user.role).toBe("admin");

    // The database, not the API: one user, and an administrator.
    const users = query<{ email: string; role: string }>(
      "SELECT email, role FROM users",
      [],
      "fresh",
    );
    expect(users).toHaveLength(1);
    expect(users[0]?.role).toBe("admin");
    expect(users[0]?.email).toBe(winner?.body.user.email);

    // Closed: from the API with another address, and the screen is gone.
    const after = await fresh.get<{ setup: string }>("/health");
    expect(after.body.setup).toBe("done");
    expect(
      (
        await fresh.post("/auth/setup", {
          email: "late@example.test",
          password: "late-late-late-late",
        })
      ).status,
    ).toBe(409);
    const page = await freshPage();
    await page.goto(`${panelPath}/register`);
    await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
    await expect(page.getByText("Nobody has claimed this CRM yet")).toHaveCount(0);
    await expect(page).toHaveURL(/\/api\/heyo-crm\/admin$/);
  });

  test("deactivating or removing everybody but the administrator does not reopen registration", async ({
    apiAs,
    anonymous,
    people,
  }) => {
    const admin = await apiAs("admin");
    const invited = await admin.post<{ token: string; user: { id: string } }>("/users/invite", {
      email: "temporary@example.test",
      role: "sales",
    });
    expect(
      (
        await anonymous.post("/auth/invite/accept", {
          token: invited.body.token,
          password: "temporary-temporary",
        })
      ).status,
    ).toBe(200);
    expect(
      (await admin.patch(`/users/${invited.body.user.id}`, { status: "disabled" })).status,
    ).toBe(200);
    expect(
      (
        await anonymous.post("/auth/setup", {
          email: "again@example.test",
          password: "again-again-again-1",
        })
      ).status,
    ).toBe(409);
    expect((await admin.delete(`/users/${invited.body.user.id}`)).status).toBeLessThan(300);
    expect(
      (
        await anonymous.post("/auth/setup", {
          email: "again@example.test",
          password: "again-again-again-1",
        })
      ).status,
    ).toBe(409);
    expect(count("SELECT 1 FROM users WHERE id = ?", [people.admin.id])).toBe(1);
  });
});

test.describe("E2E-02 — sign-in, sign-out, the limit, the cookie and the origin", () => {
  test("a wrong password opens no session; the right one does; signing out ends it @cross-browser", async ({
    browser,
    harness,
    anonymous,
  }) => {
    const sessions = () =>
      count("SELECT 1 FROM sessions WHERE user_id = (SELECT id FROM users WHERE email = ?)", [
        credentials.anna.email,
      ]);
    const before = sessions();
    const wrong = await anonymous.post("/auth/sign-in", {
      email: credentials.anna.email,
      password: "not-her-password",
    });
    expect(wrong.status).toBe(401);
    expect(wrong.headers["set-cookie"]).toBeUndefined();
    expect(sessions()).toBe(before);

    const { context, page } = await signedInContext(browser, harness.mainUrl, credentials.anna);
    expect(sessions()).toBe(before + 1);
    const cookies = await context.cookies();
    const session = cookies.find((cookie) => cookie.name === "heyo_crm_session");
    expect(session).toMatchObject({ httpOnly: true, sameSite: "Lax", path: "/api/heyo-crm" });
    // Not `Secure` on plain http — a cookie the browser would refuse to
    // send back is a sign-in that silently never happened. In production
    // the origin is https and the flag is on.
    expect(session?.secure).toBe(false);
    // The token is in the cookie and nowhere else: not in the URL, not in the HTML.
    expect(page.url()).not.toContain(session?.value ?? "never");
    expect(await page.content()).not.toContain(session?.value ?? "never");

    await page.getByRole("button", { name: "Account" }).click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
    const after = new Api(await context.request, harness.mainUrl);
    const me = await after.get<{ actor: unknown }>("/auth/session");
    expect(me.body.actor).toBeNull();
    // The session row is gone, not just the cookie.
    expect(sessions()).toBe(before);
    await context.close();
  });

  test("too many wrong passwords for one account answer 429 with Retry-After", async ({
    anonymous,
  }) => {
    // Five tolerated, the sixth refused — for an address that is nobody's,
    // so the people the other scenarios sign in as are never locked out.
    const statuses: number[] = [];
    let retryAfter: string | undefined;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const answer = await anonymous.post("/auth/sign-in", {
        email: "locked@example.test",
        password: `wrong-${attempt}-wrong-wrong`,
      });
      statuses.push(answer.status);
      retryAfter ??= answer.status === 429 ? answer.headers["retry-after"] : undefined;
    }
    expect(statuses.slice(0, 5)).toEqual([401, 401, 401, 401, 401]);
    expect(statuses[5]).toBe(429);
    expect(Number(retryAfter)).toBeGreaterThan(0);
  });

  test("a browser write from a foreign origin is refused; a non-browser write without Origin is not", async ({
    apiAs,
    people,
  }) => {
    const admin = await apiAs("admin");
    const foreign = await admin.send("PATCH", `/users/${people.anna.id}`, {
      body: { name: "Anna" },
      headers: { origin: "https://evil.example" },
    });
    expect(foreign.status).toBe(403);
    const own = await admin.send("PATCH", `/users/${people.anna.id}`, {
      body: { name: "Anna" },
      headers: { origin: admin.baseURL },
    });
    expect(own.status).toBe(200);
  });
});

test.describe("E2E-03 — invitations, roles, passwords, deactivation", () => {
  test("a used, withdrawn or forged token does not work; the invitation fixes the address and the role", async ({
    apiAs,
    anonymous,
  }) => {
    const admin = await apiAs("admin");
    const invited = await admin.post<{
      token: string;
      user: { id: string; email: string; role: string };
    }>("/users/invite", { email: "celina@example.test", role: "sales", name: "Celina" });
    expect(invited.status).toBe(201);
    expect(invited.body.user).toMatchObject({ email: "celina@example.test", role: "sales" });

    // The link says who joins; the body cannot say otherwise.
    const preview = await anonymous.post<{ email: string; role: string }>("/auth/tokens/inspect", {
      token: invited.body.token,
    });
    expect(preview.body).toMatchObject({ email: "celina@example.test", role: "sales" });
    const accepted = await anonymous.post<{ user: { email: string; role: string } }>(
      "/auth/invite/accept",
      {
        token: invited.body.token,
        password: "celina-celina-celina",
        email: "someone-else@example.test",
        role: "admin",
      },
    );
    expect(accepted.status).toBe(200);
    expect(accepted.body.user).toMatchObject({ email: "celina@example.test", role: "sales" });
    expect(
      query<{ role: string }>("SELECT role FROM users WHERE email = 'celina@example.test'")[0]
        ?.role,
    ).toBe("sales");

    // Used once.
    expect(
      (
        await anonymous.post("/auth/invite/accept", {
          token: invited.body.token,
          password: "celina-celina-celina",
        })
      ).status,
    ).toBe(401);
    // Forged.
    expect(
      (
        await anonymous.post("/auth/invite/accept", {
          token: "inv_not_a_real_token_at_all",
          password: "celina-celina-celina",
        })
      ).status,
    ).toBe(401);
    // Withdrawn: a new link for a still-invited account kills the old one.
    const dora = await admin.post<{ token: string; user: { id: string } }>("/users/invite", {
      email: "dora@example.test",
      role: "sales",
    });
    const reissued = await admin.post<{ token: string }>("/users/invite", {
      email: "dora@example.test",
      role: "sales",
    });
    expect(reissued.status).toBe(201);
    expect(
      (
        await anonymous.post("/auth/invite/accept", {
          token: dora.body.token,
          password: "dora-dora-dora-dora",
        })
      ).status,
    ).toBe(401);
    expect((await admin.delete(`/users/${dora.body.user.id}`)).status).toBeLessThan(300);
    expect(
      (
        await anonymous.post("/auth/invite/accept", {
          token: reissued.body.token,
          password: "dora-dora-dora-dora",
        })
      ).status,
    ).toBe(401);
  });

  test("a salesperson cannot invite, list the team, change a role or deactivate anybody", async ({
    apiAs,
    people,
  }) => {
    const anna = await apiAs("anna");
    expect(
      (await anna.post("/users/invite", { email: "friend@example.test", role: "admin" })).status,
    ).toBe(403);
    expect((await anna.get("/users")).status).toBe(403);
    expect((await anna.patch(`/users/${people.anna.id}`, { role: "admin" })).status).toBe(403);
    expect((await anna.patch(`/users/${people.bartek.id}`, { status: "disabled" })).status).toBe(
      403,
    );
    expect((await anna.post(`/users/${people.bartek.id}/reset-password`)).status).toBe(403);
    expect(
      query<{ role: string; status: string }>("SELECT role, status FROM users WHERE id = ?", [
        people.anna.id,
      ])[0],
    ).toEqual({ role: "sales", status: "active" });
  });

  test("changing one's own password needs the current one; a reset link works once and ends the other sessions", async ({
    browser,
    harness,
    apiAs,
    anonymous,
  }) => {
    const admin = await apiAs("admin");
    const invited = await admin.post<{ token: string; user: { id: string } }>("/users/invite", {
      email: "ewa@example.test",
      role: "sales",
      name: "Ewa",
    });
    const ewa = {
      who: "anna" as const,
      email: "ewa@example.test",
      name: "Ewa",
      password: "ewa-first-password-1",
      role: "sales" as const,
    };
    expect(
      (
        await anonymous.post("/auth/invite/accept", {
          token: invited.body.token,
          password: ewa.password,
        })
      ).status,
    ).toBe(200);

    const first = await signedInContext(browser, harness.mainUrl, ewa);
    const firstApi = new Api(first.context.request, harness.mainUrl);
    expect(
      (
        await firstApi.post("/auth/password/change", {
          current: "not-it-not-it-not-it",
          password: "ewa-second-password-2",
        })
      ).status,
    ).toBeGreaterThanOrEqual(400);
    expect(
      (
        await firstApi.post("/auth/password/change", {
          current: ewa.password,
          password: "ewa-second-password-2",
        })
      ).status,
    ).toBe(204);
    ewa.password = "ewa-second-password-2";
    expect(
      (
        await anonymous.post("/auth/sign-in", {
          email: ewa.email,
          password: "ewa-first-password-1",
        })
      ).status,
    ).toBe(401);

    // A reset link from the administrator: once, and every other session ends.
    const second = await signedInContext(browser, harness.mainUrl, ewa);
    const secondApi = new Api(second.context.request, harness.mainUrl);
    const link = await admin.post<{ token: string; url: string }>(
      `/users/${invited.body.user.id}/reset-password`,
    );
    expect(link.status).toBe(201);
    expect(link.body.url).toContain(`${panelPath}/reset-password?token=`);
    const reset = await anonymous.post("/auth/password/reset", {
      token: link.body.token,
      password: "ewa-third-password-3",
    });
    expect(reset.status).toBe(200);
    expect(
      (
        await anonymous.post("/auth/password/reset", {
          token: link.body.token,
          password: "ewa-fourth-password-4",
        })
      ).status,
    ).toBe(401);
    expect((await firstApi.get<{ actor: unknown }>("/auth/session")).body.actor).toBeNull();
    expect((await secondApi.get<{ actor: unknown }>("/auth/session")).body.actor).toBeNull();
    expect(
      (
        await anonymous.post("/auth/sign-in", {
          email: ewa.email,
          password: "ewa-third-password-3",
        })
      ).status,
    ).toBe(200);
    await first.context.close();
    await second.context.close();
  });

  test("deactivation ends an open session at once and refuses the next sign-in; the book stays", async ({
    browser,
    harness,
    apiAs,
    anonymous,
    people,
  }) => {
    const admin = await apiAs("admin");
    const invited = await admin.post<{ token: string; user: { id: string } }>("/users/invite", {
      email: "filip@example.test",
      role: "sales",
      name: "Filip",
    });
    const filip = {
      who: "anna" as const,
      email: "filip@example.test",
      name: "Filip",
      password: "filip-password-2026",
      role: "sales" as const,
    };
    expect(
      (
        await anonymous.post("/auth/invite/accept", {
          token: invited.body.token,
          password: filip.password,
        })
      ).status,
    ).toBe(200);
    const created = await admin.post<{ id: string }>("/clients", {
      data: { name: "Filip's client", email: "filips-client@example.test" },
    });
    expect(
      (
        await admin.post("/allocations", {
          model: "clients",
          kind: "assign",
          to: invited.body.user.id,
          ids: [created.body.id],
        })
      ).status,
    ).toBe(201);

    const { context, page } = await signedInContext(browser, harness.mainUrl, filip);
    const api = new Api(context.request, harness.mainUrl);
    expect((await api.get<{ total: number }>("/clients", { count: true })).body.total).toBe(1);

    expect(
      (await admin.patch(`/users/${invited.body.user.id}`, { status: "disabled" })).status,
    ).toBe(200);
    expect((await api.get("/clients")).status).toBe(401);
    await page.reload();
    await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
    // A deactivated account is told so (403), not left guessing at its password.
    expect(
      (await anonymous.post("/auth/sign-in", { email: filip.email, password: filip.password }))
        .status,
    ).toBe(403);
    // The client keeps its owner until the administrator moves it.
    expect(
      query<{ owner_id: string }>("SELECT owner_id FROM records WHERE id = ?", [created.body.id])[0]
        ?.owner_id,
    ).toBe(invited.body.user.id);
    expect(
      (
        await admin.post("/allocations", {
          model: "clients",
          kind: "reassign",
          from: invited.body.user.id,
          to: people.anna.id,
          ids: [created.body.id],
        })
      ).status,
    ).toBe(201);
    await context.close();
  });

  test("the last active administrator cannot be deactivated or demoted, not even by two requests at once", async ({
    apiAs,
    people,
    playwright,
    harness,
  }) => {
    const admin = await apiAs("admin");
    const admins = query<{ id: string }>(
      "SELECT id FROM users WHERE role = 'admin' AND status = 'active'",
    );
    // Other scenarios made administrators of their own; demote them first
    // through a second session, so there is exactly one left to protect.
    for (const other of admins.filter((user) => user.id !== people.admin.id)) {
      expect((await admin.patch(`/users/${other.id}`, { role: "sales" })).status).toBe(200);
    }
    expect(count("SELECT 1 FROM users WHERE role = 'admin' AND status = 'active'")).toBe(1);

    // One's own row is refused outright; another administrator's would be
    // refused when it is the last — raced here with a second administrator
    // who is being demoted by the first at the same moment.
    expect(
      (await admin.patch(`/users/${people.admin.id}`, { status: "disabled" })).status,
    ).toBeGreaterThanOrEqual(400);
    expect(
      (await admin.patch(`/users/${people.admin.id}`, { role: "sales" })).status,
    ).toBeGreaterThanOrEqual(400);

    const invited = await admin.post<{ token: string; user: { id: string } }>("/users/invite", {
      email: "gosia@example.test",
      role: "admin",
      name: "Gosia",
    });
    const context = await playwright.request.newContext({
      baseURL: harness.mainUrl,
      storageState: noState,
    });
    const gosia = new Api(context, harness.mainUrl);
    expect(
      (
        await gosia.post("/auth/invite/accept", {
          token: invited.body.token,
          password: "gosia-gosia-gosia-1",
        })
      ).status,
    ).toBe(200);
    expect(count("SELECT 1 FROM users WHERE role = 'admin' AND status = 'active'")).toBe(2);

    // Each demotes the other at once: at most one may succeed.
    const [a, b] = await Promise.all([
      admin.patch(`/users/${invited.body.user.id}`, { role: "sales" }),
      gosia.patch(`/users/${people.admin.id}`, { role: "sales" }),
    ]);
    expect([a.status, b.status].filter((status) => status === 200).length).toBeLessThanOrEqual(1);
    expect(
      count("SELECT 1 FROM users WHERE role = 'admin' AND status = 'active'"),
      "never zero administrators",
    ).toBeGreaterThanOrEqual(1);

    // Leave the installation as the other files expect it: our administrator in charge.
    if (
      query<{ role: string }>("SELECT role FROM users WHERE id = ?", [people.admin.id])[0]?.role !==
      "admin"
    ) {
      expect((await gosia.patch(`/users/${people.admin.id}`, { role: "admin" })).status).toBe(200);
    }
    if (
      query<{ role: string }>("SELECT role FROM users WHERE id = ?", [invited.body.user.id])[0]
        ?.role === "admin"
    ) {
      expect((await admin.patch(`/users/${invited.body.user.id}`, { role: "sales" })).status).toBe(
        200,
      );
    }
    expect(
      errorCode(await admin.patch(`/users/${people.admin.id}`, { status: "disabled" })),
    ).not.toBe("200");
    await context.dispose();
  });
});

test.describe("the panel, as a salesperson", () => {
  test.use({ storageState: storageStatePath("anna") });

  test("the sidebar has the three views and none of the administration; administrative routes answer in the panel, not with data", async ({
    page,
  }) => {
    await page.goto(panelPath);
    const sidebar = page.getByRole("complementary");
    for (const label of ["Home", "My clients", "To contact", "New registrations"]) {
      await expect(sidebar.getByRole("link", { name: label })).toBeVisible();
    }
    for (const label of ["Imports", "Clients", "Settings", "Team", "Webhooks", "API keys"]) {
      await expect(sidebar.getByRole("link", { name: label, exact: true })).toHaveCount(0);
    }
    for (const path of [
      "/settings/team",
      "/settings/api",
      "/settings/events",
      "/settings/activity",
      "/imports",
      "/clients/import",
    ]) {
      await page.goto(`${panelPath}${path}`);
      await expect(page.getByText("Nothing here")).toBeVisible();
      await expect(page.getByRole("button", { name: /Invite|Run import|New API key/ })).toHaveCount(
        0,
      );
    }
  });
});
