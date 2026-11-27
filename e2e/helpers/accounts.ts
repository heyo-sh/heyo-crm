import {
  test as base,
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Api } from "./api";
import { readHarness, stateDirectory, type Harness } from "./starter";

/**
 * The three people of the suite, and the administrator who comes first.
 *
 * Synthetic throughout — `example.test` addresses, passwords that are
 * nobody's — and created by the `bootstrap` project through the panel:
 * the administrator at the register screen, Anna and Bartek through
 * invitations. Their browser states are saved under `state/` and the ids
 * the engine gave them in `accounts.json`; every spec picks them up from
 * there rather than signing in again, so the sign-in rate limit is spent
 * only where sign-in is the thing under test.
 */
export type Who = "admin" | "anna" | "bartek";

export interface Account {
  who: Who;
  email: string;
  name: string;
  password: string;
  role: "admin" | "sales";
  /** Set by the bootstrap once the engine has answered. */
  id: string;
}

/**
 * No cookies, explicitly. The runner hands `test.use({ storageState })` to
 * every `playwright.request.newContext()` as a default, so a context meant
 * to be anonymous inside an administrator's `describe` would carry the
 * administrator's session unless it says otherwise.
 */
export const noState = { cookies: [], origins: [] };

export const credentials: Record<Who, Omit<Account, "id">> = {
  admin: {
    who: "admin",
    email: "admin@example.test",
    name: "Ada Admin",
    password: "correct-horse-battery-staple",
    role: "admin",
  },
  anna: {
    who: "anna",
    email: "anna@example.test",
    name: "Anna",
    password: "anna-sells-houses-2026",
    role: "sales",
  },
  bartek: {
    who: "bartek",
    email: "bartek@example.test",
    name: "Bartek",
    password: "bartek-sells-cars-2026",
    role: "sales",
  },
};

const accountsFile = join(stateDirectory, "accounts.json");

export function storageStatePath(who: Who): string {
  return join(stateDirectory, `${who}.json`);
}

export async function saveAccounts(accounts: Record<Who, Account>): Promise<void> {
  await writeFile(accountsFile, `${JSON.stringify(accounts, null, 2)}\n`);
}

export function readAccounts(): Record<Who, Account> {
  if (!existsSync(accountsFile)) {
    throw new Error(`No accounts at ${accountsFile}: the "bootstrap" project has not run.`);
  }
  return JSON.parse(readFileSync(accountsFile, "utf8")) as Record<Who, Account>;
}

export interface People {
  admin: Account;
  anna: Account;
  bartek: Account;
}

interface Fixtures {
  harness: Harness;
  people: People;
  /** A request context signed in as the person, against the shared installation. */
  apiAs: (who: Who) => Promise<Api>;
  /** An anonymous request context against the shared installation. */
  anonymous: Api;
  /** An anonymous request context against the empty installation. */
  fresh: Api;
  /** A browser page signed in as the person. Closed with the test. */
  pageAs: (who: Who) => Promise<Page>;
  /** A page on the empty installation. */
  freshPage: () => Promise<Page>;
}

export const test = base.extend<Fixtures>({
  harness: async ({}, use) => {
    await use(readHarness());
  },
  people: async ({}, use) => {
    await use(readAccounts());
  },
  apiAs: async ({ playwright, harness }, use) => {
    const contexts: APIRequestContext[] = [];
    await use(async (who) => {
      const context = await playwright.request.newContext({
        baseURL: harness.mainUrl,
        storageState: storageStatePath(who),
      });
      contexts.push(context);
      return new Api(context, harness.mainUrl);
    });
    await Promise.all(contexts.map((context) => context.dispose()));
  },
  anonymous: async ({ playwright, harness }, use) => {
    const context = await playwright.request.newContext({
      baseURL: harness.mainUrl,
      storageState: noState,
    });
    await use(new Api(context, harness.mainUrl));
    await context.dispose();
  },
  fresh: async ({ playwright, harness }, use) => {
    const context = await playwright.request.newContext({
      baseURL: harness.freshUrl,
      storageState: noState,
    });
    await use(new Api(context, harness.freshUrl));
    await context.dispose();
  },
  pageAs: async ({ browser, harness }, use) => {
    const contexts: BrowserContext[] = [];
    await use(async (who) => {
      const context = await browser.newContext({
        baseURL: harness.mainUrl,
        storageState: storageStatePath(who),
      });
      contexts.push(context);
      return context.newPage();
    });
    await Promise.all(contexts.map((context) => context.close()));
  },
  freshPage: async ({ browser, harness }, use) => {
    const contexts: BrowserContext[] = [];
    await use(async () => {
      const context = await browser.newContext({
        baseURL: harness.freshUrl,
        storageState: noState,
      });
      contexts.push(context);
      return context.newPage();
    });
    await Promise.all(contexts.map((context) => context.close()));
  },
});

export { expect } from "@playwright/test";

/** Signs in through the form, as a person does. The page ends on the panel. */
export async function signIn(page: Page, account: Omit<Account, "id">): Promise<void> {
  await page.goto("/api/heyo-crm/admin");
  await page.getByLabel("Email").fill(account.email);
  await page.getByLabel("Password", { exact: true }).fill(account.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "Account" }).waitFor();
}

/** A browser context signed in through the form, for a one-off session. */
export async function signedInContext(
  browser: Browser,
  baseURL: string,
  account: Omit<Account, "id">,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL, storageState: noState });
  const page = await context.newPage();
  await signIn(page, account);
  return { context, page };
}
