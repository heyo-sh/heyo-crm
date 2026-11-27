import { expect, test as setup } from "@playwright/test";

import {
  credentials,
  saveAccounts,
  signIn,
  storageStatePath,
  type Account,
} from "./helpers/accounts";
import { Api, panelPath } from "./helpers/api";
import { readHarness } from "./helpers/starter";

/**
 * The first person at the door, then the team — through the panel.
 *
 * E2E-01 and E2E-02 on an empty installation: `/` leads to the register
 * screen, `GET /panel` says `setupRequired`, `/health` says `pending`.
 * The account created there is the administrator; registration closes
 * behind it (`409`, and the screen is gone). Anna and Bartek then join by
 * invitation, which is the only remaining door, and every later project
 * starts from the three saved browser states rather than from a sign-in.
 */
setup(
  "the first account is the administrator, and the team joins by invitation",
  async ({ browser, playwright }) => {
    const harness = readHarness();
    const site = harness.mainUrl;
    const request = await playwright.request.newContext({ baseURL: site });
    const anonymous = new Api(request, site);

    // --- The empty installation ---------------------------------------------
    const health = await anonymous.get<{ status: string; setup: string; database: string }>(
      "/health",
    );
    expect(health.status).toBe(200);
    expect(health.body).toEqual({ status: "ok", setup: "pending", database: "ok" });
    const described = await anonymous.get<{ auth: { setupRequired: boolean } }>("/panel");
    expect(described.body.auth.setupRequired).toBe(true);

    const adminContext = await browser.newContext({ baseURL: site });
    const page = await adminContext.newPage();
    const consoleErrors: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(message.text());
    });
    page.on("pageerror", (error) => consoleErrors.push(error.message));

    await page.goto("/");
    await expect(page).toHaveURL(`${site}${panelPath}/register`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("heyo-crm-e2e");
    await expect(page.getByText("Nobody has claimed this CRM yet")).toBeVisible();
    expect(consoleErrors, "the register screen loads without console or hydration errors").toEqual(
      [],
    );

    // --- The administrator --------------------------------------------------
    const admin = credentials.admin;
    await page.getByLabel("Email").fill(admin.email);
    await page.getByRole("textbox", { name: /^Name/ }).fill(admin.name);
    await page.getByLabel("Password", { exact: true }).fill(admin.password);
    await page.getByLabel("Repeat password").fill(admin.password);
    await page.getByRole("button", { name: "Create the administrator" }).click();
    await expect(page.getByRole("button", { name: "Account" })).toBeVisible();
    await expect(page).toHaveURL(`${site}${panelPath}`);

    const after = await anonymous.get<{ setup: string }>("/health");
    expect(after.body.setup).toBe("done");
    const closed = await anonymous.post("/auth/setup", {
      email: "second@example.test",
      password: "second-second-second",
    });
    expect(closed.status, "registration is closed behind the first account").toBe(409);

    // The screen is gone too: /register lands on the sign-in form.
    const visitor = await browser.newContext({ baseURL: site });
    const visitorPage = await visitor.newPage();
    await visitorPage.goto(`${panelPath}/register`);
    await expect(visitorPage.getByRole("button", { name: "Sign in" })).toBeVisible();
    await expect(visitorPage).toHaveURL(`${site}${panelPath}`);
    await visitor.close();

    const adminApi = new Api(
      await playwright.request.newContext({
        baseURL: site,
        storageState: await adminContext.storageState(),
      }),
      site,
    );
    const session = await adminApi.get<{ actor: { id: string; role: string } }>("/auth/session");
    expect(session.body.actor.role).toBe("admin");
    const accounts = { admin: { ...admin, id: session.body.actor.id } } as Record<
      "admin" | "anna" | "bartek",
      Account
    >;
    await adminContext.storageState({ path: storageStatePath("admin") });

    // --- Anna and Bartek, by invitation -------------------------------------
    for (const who of ["anna", "bartek"] as const) {
      const person = credentials[who];
      await page.goto(`${panelPath}/settings/team`);
      await page.getByRole("button", { name: "Invite" }).click();
      const dialog = page.getByRole("dialog", { name: "Invite to the team" });
      await dialog.getByLabel("Email").fill(person.email);
      await dialog.getByRole("textbox", { name: /^Name/ }).fill(person.name);
      await dialog.getByRole("button", { name: "Create invitation" }).click();
      const linkDialog = page.getByRole("dialog", { name: "Send this link" });
      await expect(linkDialog).toBeVisible();
      const url = await linkDialog.getByLabel("Invitation link").inputValue();
      expect(url).toMatch(
        new RegExp(`^${site.replaceAll(".", "\\.")}${panelPath}/invite\\?token=`),
      );
      await page.keyboard.press("Escape");

      const context = await browser.newContext({ baseURL: site });
      const joining = await context.newPage();
      await joining.goto(url);
      await expect(joining.getByText(`You were invited to`)).toBeVisible();
      await expect(joining.getByText(person.email)).toBeVisible();
      await expect(joining.getByText("sales", { exact: true })).toBeVisible();
      await joining.getByLabel("Password", { exact: true }).fill(person.password);
      await joining.getByLabel("Repeat password").fill(person.password);
      await joining.getByRole("button", { name: "Join" }).click();
      await expect(joining.getByRole("button", { name: "Account" })).toBeVisible();
      // A salesperson's sidebar: the three views, none of the administration.
      const sidebar = joining.getByRole("complementary");
      await expect(sidebar.getByRole("link", { name: "My clients" })).toBeVisible();
      await expect(sidebar.getByRole("link", { name: "Imports" })).toHaveCount(0);

      const api = new Api(
        await playwright.request.newContext({
          baseURL: site,
          storageState: await context.storageState(),
        }),
        site,
      );
      const me = await api.get<{ actor: { id: string; role: string } }>("/auth/session");
      expect(me.body.actor.role).toBe("sales");
      accounts[who] = { ...person, id: me.body.actor.id };
      await context.storageState({ path: storageStatePath(who) });
      await context.close();
    }

    // Signing in through the form works for the people the states were saved
    // for, so a spec that needs a second, independent session can make one.
    const check = await browser.newContext({ baseURL: site });
    const signing = await check.newPage();
    await signIn(signing, credentials.anna);
    await check.close();

    await saveAccounts(accounts);
    await adminContext.close();
    await request.dispose();
  },
);
