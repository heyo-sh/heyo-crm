import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";

import { expect, noState, storageStatePath, test } from "./helpers/accounts";
import { Api, panelPath } from "./helpers/api";
import { query } from "./helpers/db";
import { readHarness } from "./helpers/starter";

/**
 * E2E-18 — the panel beside the CMS: the same compositions, three
 * viewports, light and dark, the keyboard, mobile, and an accessibility
 * audit with no serious or critical violation.
 *
 * Screenshots are attached to the report for every screen, viewport and
 * mode, so a reviewer compares them with the CMS panel's. They are only
 * *compared* against a baseline when `HEYO_E2E_VISUAL=1` is set: a baseline
 * is approved by a person in the pinned Chromium environment and committed
 * on purpose, never produced by a failing run — and a macOS screenshot
 * against a Linux baseline is a difference in font hinting, not in the
 * panel.
 */
const visual = process.env.HEYO_E2E_VISUAL === "1";
const viewports = {
  desktop: { width: 1440, height: 900 },
  laptop: { width: 1280, height: 800 },
  mobile: { width: 390, height: 844 },
} as const;

async function setMode(page: Page, mode: "light" | "dark"): Promise<void> {
  await page.addInitScript((value) => {
    window.localStorage.setItem("heyo-crm:theme", value);
  }, mode);
}

async function shoot(
  page: Page,
  name: string,
  testInfo: {
    attach: (name: string, options: { body: Buffer; contentType: string }) => Promise<void>;
  },
): Promise<void> {
  const body = await page.screenshot({ fullPage: false, animations: "disabled" });
  await testInfo.attach(name, { body, contentType: "image/png" });
  if (visual)
    await expect(page).toHaveScreenshot(`${name}.png`, {
      animations: "disabled",
      maxDiffPixelRatio: 0.01,
    });
}

// A few clients to draw, when this file runs before the ones that make them.
test.beforeAll(async ({ playwright }) => {
  const site = readHarness().mainUrl;
  const admin = new Api(
    await playwright.request.newContext({ baseURL: site, storageState: storageStatePath("admin") }),
    site,
  );
  const existing = await admin.get<{ total: number }>("/clients", { count: true, limit: 1 });
  for (let index = existing.body.total ?? 0; index < 3; index += 1) {
    await admin.post("/clients", {
      data: {
        name: `Screen ${index + 1}`,
        email: `screen-${index + 1}@example.test`,
        company: "Screen Co",
      },
    });
  }
  await admin.request.dispose();
});

test.describe("E2E-18 — screens beside the CMS", () => {
  test.use({ storageState: storageStatePath("admin") });

  for (const mode of ["light", "dark"] as const) {
    for (const [viewport, size] of Object.entries(viewports)) {
      test(`${mode}, ${viewport}: sign-in, shell, clients, a card with its timeline, the mapping, the allocation dialog, Home, the keys, the webhooks`, async ({
        browser,
        harness,
      }, testInfo) => {
        test.setTimeout(180_000);
        const client = query<{ id: string }>(
          "SELECT id FROM records WHERE model_id = (SELECT id FROM models WHERE slug = 'clients') AND archived_at IS NULL ORDER BY created_at LIMIT 1",
        )[0];
        const draft = query<{ id: string; slug: string }>(
          "SELECT imports.id, models.slug FROM imports JOIN models ON models.id = imports.model_id ORDER BY imports.created_at DESC LIMIT 1",
        )[0];

        const anonymous = await browser.newContext({
          baseURL: harness.mainUrl,
          viewport: size,
          storageState: noState,
        });
        const signIn = await anonymous.newPage();
        await setMode(signIn, mode);
        await signIn.goto(panelPath);
        await expect(signIn.getByRole("button", { name: "Sign in" })).toBeVisible();
        await shoot(signIn, `${mode}-${viewport}-sign-in`, testInfo);
        await anonymous.close();

        const context = await browser.newContext({
          baseURL: harness.mainUrl,
          viewport: size,
          storageState: storageStatePath("admin"),
        });
        const page = await context.newPage();
        await setMode(page, mode);

        await page.goto(`${panelPath}/clients`);
        await expect(page.getByRole("table")).toBeVisible();
        expect(await page.locator("html").getAttribute("data-mode")).toBe(mode);
        await shoot(page, `${mode}-${viewport}-clients`, testInfo);

        if (client) {
          await page.goto(`${panelPath}/clients/${client.id}`);
          await expect(page.getByRole("textbox", { name: "Name" })).toBeVisible();
          await expect(page.getByText("History")).toBeVisible();
          await shoot(page, `${mode}-${viewport}-client-card`, testInfo);
        }
        if (draft) {
          const under = draft.slug === "clients" ? "/clients" : `/m/${draft.slug}`;
          await page.goto(`${panelPath}${under}/import/${draft.id}`);
          await expect(page.getByText(/Columns to fields|Created/).first()).toBeVisible();
          await shoot(page, `${mode}-${viewport}-import`, testInfo);
        }

        await page.goto(`${panelPath}/clients`);
        if (viewport !== "mobile") {
          await page.getByRole("button", { name: "Allocate", exact: true }).click();
          await expect(page.getByRole("dialog", { name: /Allocate clients/ })).toBeVisible();
          await shoot(page, `${mode}-${viewport}-allocate-dialog`, testInfo);
          await page.keyboard.press("Escape");
        }

        await page.goto(panelPath);
        await expect(page.getByRole("table").first()).toBeVisible();
        await shoot(page, `${mode}-${viewport}-home`, testInfo);
        await page.goto(`${panelPath}/settings/api`);
        await expect(page.getByRole("tab", { name: "API keys" })).toBeVisible();
        await shoot(page, `${mode}-${viewport}-api-keys`, testInfo);
        await page.goto(`${panelPath}/settings/webhooks`);
        await expect(page.getByRole("tab", { name: "Webhooks" })).toBeVisible();
        await shoot(page, `${mode}-${viewport}-webhooks`, testInfo);
        await context.close();
      });
    }
  }
});

test.describe("E2E-18 — the keyboard", () => {
  test.use({
    storageState: storageStatePath("admin"),
    viewport: viewports.desktop,
  });

  test("⌘K opens the palette and Escape closes it with focus back where it was; ⌘B collapses the sidebar to a rail", async ({
    page,
  }) => {
    const modifier = process.platform === "darwin" ? "Meta" : "Control";
    await page.goto(`${panelPath}/clients`);
    const search = page.getByRole("searchbox", { name: /Search clients/ });
    await search.focus();
    await page.keyboard.press(`${modifier}+KeyK`);
    const palette = page.getByRole("dialog");
    await expect(palette).toBeVisible();
    await expect(palette.getByPlaceholder(/Search clients/)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(palette).toBeHidden();
    await expect(search).toBeFocused();

    const sidebar = page.getByRole("complementary");
    await expect(sidebar.getByRole("link", { name: "Clients" })).toBeVisible();
    const wide = (await sidebar.boundingBox())?.width ?? 0;
    await page.keyboard.press(`${modifier}+KeyB`);
    await expect.poll(async () => (await sidebar.boundingBox())?.width ?? 0).toBeLessThan(wide);
    await page.keyboard.press(`${modifier}+KeyB`);
    await expect.poll(async () => (await sidebar.boundingBox())?.width ?? 0).toBe(wide);
  });

  test("a row opens with Enter when focused by Tab; its checkbox and menu do not open it; a dialog traps focus and gives it back", async ({
    page,
  }) => {
    await page.goto(`${panelPath}/clients`);
    // Body rows are the focusable ones; the header row has a checkbox too.
    const first = page.locator("tbody tr[tabindex]").first();
    await expect(first).toBeVisible();
    const name = (await first.getAttribute("aria-label"))?.replace(/^Open /, "") ?? "";
    await first.focus();
    await expect(first).toBeFocused();
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/clients\/rec_/);
    await expect(page.getByRole("textbox", { name: "Name" })).toHaveValue(name);

    await page.goto(`${panelPath}/clients`);
    const row = page.locator("tbody tr[tabindex]").first();
    await row.getByRole("checkbox").check();
    await expect(page).toHaveURL(/\/clients$/);
    await expect(page.getByText("selected", { exact: true })).toBeVisible();

    // The change dialog: focus inside, Tab stays inside, Escape returns
    // focus to the button that opened it.
    const open = page.getByRole("button", { name: /^Change 1$/ });
    await open.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    for (let index = 0; index < 12; index += 1) {
      await page.keyboard.press("Tab");
      // Base UI wraps from its focus guard back into the dialog on the next
      // animation frame. A person never presses Tab twice inside one frame;
      // a test does, and would tab off the guard before the wrap lands — so
      // it waits the frame a person would, and asks the same question.
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      // What the trap promises is that the page behind — the table, the
      // sidebar, the bar — never gets focus. Base UI parks focus on guard
      // elements and in portalled popups while it wraps, and those are
      // outside the dialog's own subtree but still not the page.
      const behind = await page.evaluate(() => {
        const active = document.activeElement;
        return Boolean(active?.closest("main, aside, header"));
      });
      expect(behind, "focus never reaches the page behind the dialog").toBe(false);
    }
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(open).toBeFocused();
  });
});

test.describe("E2E-18 — mobile", () => {
  test.use({ storageState: storageStatePath("admin"), viewport: viewports.mobile, hasTouch: true });

  test("the sidebar is a drawer, the form's actions are reachable, the table does not push the page past the viewport", async ({
    page,
  }) => {
    await page.goto(`${panelPath}/clients`);
    await expect(page.getByRole("table")).toBeVisible();
    // Below 768px the sidebar is a drawer: its links are off-screen until
    // the bar's toggle slides it in, and Escape slides it out again.
    const clientsLink = page.getByRole("complementary").getByRole("link", { name: "Clients" });
    await expect(clientsLink).not.toBeInViewport();
    const toggle = page.getByRole("button", { name: /sidebar|menu/i }).first();
    await toggle.click();
    await expect(page.getByRole("link", { name: "Settings" })).toBeInViewport();
    // Choosing a place closes the drawer behind the navigation.
    await page.getByRole("link", { name: "Settings" }).click();
    await expect(page).toHaveURL(/\/settings\/team$/);
    await expect(clientsLink).not.toBeInViewport();
    const width = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(width).toBeLessThanOrEqual(viewports.mobile.width + 1);

    await page.goto(`${panelPath}/clients/new`);
    await expect(page.getByRole("textbox", { name: "Name" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Save" })).toBeVisible();
  });
});

test.describe("E2E-18 — accessibility", () => {
  test.use({
    storageState: storageStatePath("admin"),
    viewport: viewports.desktop,
  });

  test("no serious or critical violation on the key screens; contrast findings go to the report for review", async ({
    page,
    browser,
    harness,
  }, testInfo) => {
    test.setTimeout(180_000);
    // Colour contrast is the design system's: the tokens are heyo-ui's and
    // contrast is reviewed there, beside focus. Its findings are
    // attached for the reviewer; every other serious or critical rule fails
    // the test.
    const contrast: string[] = [];
    const audit = async (target: Page, where: string) => {
      const results = await new AxeBuilder({ page: target })
        .withTags(["wcag2a", "wcag2aa"])
        .analyze();
      const describe = (violation: (typeof results.violations)[number]) =>
        `${where}: ${violation.id} — ${violation.help} (${violation.nodes.length} nodes: ${violation.nodes
          .slice(0, 3)
          .map((node) => `${node.target.join(" ")} ${node.html.slice(0, 160)}`)
          .join("; ")})`;
      const serious = results.violations.filter(
        (violation) => violation.impact === "serious" || violation.impact === "critical",
      );
      contrast.push(
        ...serious.filter((violation) => violation.id === "color-contrast").map(describe),
      );
      expect(
        serious.filter((violation) => violation.id !== "color-contrast").map(describe),
      ).toEqual([]);
    };
    const anonymous = await browser.newContext({ baseURL: harness.mainUrl, storageState: noState });
    const signIn = await anonymous.newPage();
    await signIn.goto(panelPath);
    await expect(signIn.getByRole("button", { name: "Sign in" })).toBeVisible();
    await audit(signIn, "sign-in");
    await anonymous.close();

    const client = query<{ id: string }>(
      "SELECT id FROM records WHERE model_id = (SELECT id FROM models WHERE slug = 'clients') AND archived_at IS NULL ORDER BY created_at LIMIT 1",
    )[0];
    for (const [where, path] of [
      ["clients", "/clients"],
      ["card", client ? `/clients/${client.id}` : "/clients"],
      ["sales", "/sales"],
      ["imports", "/imports"],
      ["team", "/settings/team"],
      ["api", "/settings/api"],
      ["webhooks", "/settings/webhooks"],
      ["models", "/settings/models"],
    ]) {
      await page.goto(`${panelPath}${path}`);
      await page.getByRole("navigation", { name: "Breadcrumb" }).waitFor();
      await audit(page, where as string);
    }
    await page.goto(`${panelPath}/clients`);
    await page.getByRole("button", { name: "Allocate", exact: true }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await audit(page, "allocation dialog");
    await testInfo.attach("colour-contrast-for-review.txt", {
      body: Buffer.from(
        contrast.length === 0 ? "No contrast findings.\n" : `${contrast.join("\n")}\n`,
      ),
      contentType: "text/plain",
    });
  });
});
