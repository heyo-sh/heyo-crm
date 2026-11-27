import { expect, test as base } from "@playwright/test";

import { noState } from "./helpers/accounts";
import { Api, errorCode, panelPath, until } from "./helpers/api";
import { clients250, importCsv } from "./helpers/imports";
import { Saas } from "./helpers/saas";
import { stagingUrl } from "./helpers/starter";

/**
 * E2E-17 — the deployment: the main flow against a deployed, isolated
 * environment with real D1, R2, Queues and cron.
 *
 * `bun run test:e2e:staging` with:
 *
 *   HEYO_E2E_STAGING_URL        https://my-crm-staging.<account>.workers.dev
 *   HEYO_E2E_STAGING_CONFIRM    the same host, typed again
 *   HEYO_E2E_STAGING_ADMIN      email:password of the administrator — created
 *                               here when the installation is still empty,
 *                               signed in otherwise
 *   HEYO_E2E_STAGING_WEBHOOK    (optional) https URL of a public receiver
 *                               that answers 2xx, with the secret after a
 *                               space: "https://… the-secret-of-16-chars"
 *
 * The guard is the second variable: the host has to be typed twice and has
 * to contain "staging", so a production origin pasted into the first by
 * mistake is refused before a request is made. Nothing here resets a
 * database; what the run creates carries a run-specific prefix and is
 * archived and deleted at the end, so the environment is left as it was
 * found — plus the administrator, if this run was the one to register it.
 *
 * The local emulation proves nothing about the real queue, the real cron or
 * concurrency on D1; this file is what does, and it is the smoke test to
 * run after every deploy.
 */
const url = stagingUrl();
const confirm = process.env.HEYO_E2E_STAGING_CONFIRM;
const adminCredentials = process.env.HEYO_E2E_STAGING_ADMIN;
const webhookSetting = process.env.HEYO_E2E_STAGING_WEBHOOK;

const test = base;
test.describe.configure({ mode: "serial" });

const run = `stg-${Date.now().toString(36)}`;
const state = {
  admin: null as Api | null,
  keyId: "",
  key: "",
  webhookId: "",
  import: "",
  users: [] as string[],
  clients: [] as string[],
};

test.describe("E2E-17 — staging", () => {
  test.skip(
    !url,
    "HEYO_E2E_STAGING_URL is not set; the staging smoke is not run (and not counted as passed).",
  );
  test.setTimeout(10 * 60_000);

  test("the guard: an https origin whose host says staging, typed twice", async () => {
    const parsed = new URL(url as string);
    expect(parsed.protocol, "staging is served over https").toBe("https:");
    expect(parsed.host, "the host names a staging environment").toMatch(/staging/i);
    expect(confirm, "HEYO_E2E_STAGING_CONFIRM repeats the host").toBe(parsed.host);
    expect(adminCredentials, "HEYO_E2E_STAGING_ADMIN is email:password").toMatch(
      /^[^:]+@[^:]+:.{12,}$/,
    );
  });

  test("the deployed Worker answers, migrated; the first account is the administrator or the administrator signs in; the cookie is Secure", async ({
    browser,
    playwright,
  }) => {
    const site = url as string;
    const [email, password] = (adminCredentials as string).split(/:(.*)/s) as [string, string];
    const anonymous = new Api(
      await playwright.request.newContext({ baseURL: site, storageState: noState }),
      site,
    );
    const health = await anonymous.get<{ status: string; setup: string; database: string }>(
      "/health",
    );
    expect(health.status).toBe(200);
    expect(health.body).toMatchObject({ status: "ok", database: "ok" });

    const context = await browser.newContext({
      baseURL: site,
      storageState: noState,
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto("/");
    await expect(page).toHaveURL(
      new RegExp(`${panelPath.replaceAll("/", "\\\\/")}(\\\\/register)?$`),
    );

    if (health.body.setup === "pending") {
      await page.getByLabel("Email").fill(email);
      await page.getByLabel("Password", { exact: true }).fill(password);
      await page.getByLabel("Repeat password").fill(password);
      await page.getByRole("button", { name: "Create the administrator" }).click();
    } else {
      await page.getByLabel("Email").fill(email);
      await page.getByLabel("Password", { exact: true }).fill(password);
      await page.getByRole("button", { name: "Sign in" }).click();
    }
    await expect(page.getByRole("button", { name: "Account" })).toBeVisible();
    expect(errors, "no console or hydration error").toEqual([]);

    const cookie = (await context.cookies()).find((entry) => entry.name === "heyo_crm_session");
    expect(cookie).toMatchObject({
      secure: true,
      httpOnly: true,
      sameSite: "Lax",
    });
    expect((await anonymous.get<{ setup: string }>("/health")).body.setup).toBe("done");
    expect(
      (
        await anonymous.post("/auth/setup", {
          email: `${run}@example.test`,
          password: "closed-closed-closed",
        })
      ).status,
    ).toBe(409);
    const visitor = await browser.newContext({
      baseURL: site,
      storageState: noState,
    });
    const visiting = await visitor.newPage();
    await visiting.goto(`${panelPath}/register`);
    await expect(visiting.getByRole("button", { name: "Sign in" })).toBeVisible();
    await visitor.close();

    state.admin = new Api(
      await playwright.request.newContext({
        baseURL: site,
        storageState: await context.storageState(),
      }),
      site,
    );
    await context.close();
  });

  test("the key, the webhook on a real receiver, 250 clients through the real queue, two salespeople, 100 each, a registration", async ({
    playwright,
  }) => {
    const site = url as string;
    const admin = state.admin as Api;

    const issued = await admin.post<{ id: string; key: string }>("/auth/api-keys", {
      name: `${run} SaaS`,
      scopes: ["events:write", "clients:read"],
    });
    expect(issued.status).toBe(201);
    state.keyId = issued.body.id;
    state.key = issued.body.key;

    if (webhookSetting) {
      const [receiver, secret] = webhookSetting.split(" ") as [string, string];
      expect(receiver).toMatch(/^https:\/\//);
      const subscribed = await admin.post<{ id: string }>("/webhooks", {
        url: receiver,
        secret,
        events: ["client.assigned"],
      });
      expect(subscribed.status).toBe(201);
      state.webhookId = subscribed.body.id;
      const tested = await admin.post<{ status: string; responseStatus: number | null }>(
        `/webhooks/${state.webhookId}/test`,
      );
      expect(tested.status).toBe(201);
      expect(tested.body.status).toBe("delivered");
      expect(tested.body.responseStatus).toBeGreaterThanOrEqual(200);
      expect(tested.body.responseStatus).toBeLessThan(300);
    }

    // The real queue: upload to R2, batches from Queues, results in D1.
    const job = await importCsv(admin, { csv: clients250(run), fileName: `${run}.csv` });
    expect(job).toMatchObject({ status: "completed", created: 250 });
    state.import = job.id;

    const people: string[] = [];
    for (const who of ["anna", "bartek"]) {
      const invited = await admin.post<{ token: string; user: { id: string } }>("/users/invite", {
        email: `${run}-${who}@example.test`,
        role: "sales",
        name: who,
      });
      expect(invited.status).toBe(201);
      const visitor = new Api(
        await playwright.request.newContext({ baseURL: site, storageState: noState }),
        site,
      );
      expect(
        (
          await visitor.post("/auth/invite/accept", {
            token: invited.body.token,
            password: `${run}-${who}-password`,
          })
        ).status,
      ).toBe(200);
      await visitor.request.dispose();
      people.push(invited.body.user.id);
    }
    state.users = people;

    const [anna, bartek] = people as [string, string];
    const toAnna = await admin.post<{ batch: { id: string; assigned: number } }>("/allocations", {
      model: "clients",
      kind: "assign",
      to: anna,
      count: 100,
      scope: { import: state.import },
      idempotencyKey: `${run}-anna`,
    });
    const toBartek = await admin.post<{ batch: { id: string; assigned: number } }>("/allocations", {
      model: "clients",
      kind: "assign",
      to: bartek,
      count: 100,
      scope: { import: state.import },
      idempotencyKey: `${run}-bartek`,
    });
    expect(toAnna.status).toBe(201);
    expect(toBartek.status).toBe(201);
    const pool = await admin.get<{ total: number }>("/clients", {
      import: state.import,
      owner: "none",
      count: true,
      limit: 1,
    });
    expect(pool.body.total).toBe(50);
    const short = await admin.post("/allocations", {
      model: "clients",
      kind: "assign",
      to: anna,
      count: 100,
      scope: { import: state.import },
      idempotencyKey: `${run}-short`,
    });
    expect(short.status).toBe(409);
    expect(errorCode(short)).toBe("allocation_short");

    // Real D1 concurrency: two batches at once over what is left.
    const fresh = await importCsv(admin, {
      csv: clients250(`${run}-race`),
      fileName: `${run}-race.csv`,
    });
    const raced = await Promise.all([
      admin.post<{ batch: { assigned: number } }>("/allocations", {
        model: "clients",
        kind: "assign",
        to: anna,
        count: 100,
        scope: { import: fresh.id },
        idempotencyKey: `${run}-race-a`,
      }),
      admin.post<{ batch: { assigned: number } }>("/allocations", {
        model: "clients",
        kind: "assign",
        to: bartek,
        count: 100,
        scope: { import: fresh.id },
        idempotencyKey: `${run}-race-b`,
      }),
    ]);
    expect(raced.map((answer) => answer.status)).toEqual([201, 201]);
    const annas = await admin.get<{ records: { id: string }[] }>("/clients", {
      import: fresh.id,
      owner: anna,
      limit: 200,
    });
    const barteks = await admin.get<{ records: { id: string }[] }>("/clients", {
      import: fresh.id,
      owner: bartek,
      limit: 200,
    });
    expect(annas.body.records).toHaveLength(100);
    expect(barteks.body.records).toHaveLength(100);
    expect(
      annas.body.records.some((record) =>
        barteks.body.records.some((other) => other.id === record.id),
      ),
    ).toBe(false);

    // The SaaS: a registration by external id, read back with its owner.
    const saas = await Saas.connect(playwright, site, state.key);
    const withId = (
      await admin.get<{ records: { id: string; external_id: string }[] }>("/clients", {
        import: state.import,
        owner: anna,
        limit: 200,
      })
    ).body.records.find((record) => record.external_id);
    expect(withId).toBeTruthy();
    const event = await saas.report({
      id: `${run}:signup`,
      type: "registered",
      occurred_at: new Date().toISOString(),
      client: { external_id: (withId as { external_id: string }).external_id },
    });
    expect(event.status).toBe(202);
    expect(event.body.client?.lifecycle).toBe("registered");
    expect(event.body.client?.owner?.id).toBe(anna);
    const looked = await saas.client((withId as { external_id: string }).external_id);
    expect(looked.body.owner?.id).toBe(anna);
    const overview = await admin.get<{
      team: { user: { id: string }; allocated: number; registered: number }[];
    }>("/sales");
    expect(overview.body.team.find((row) => row.user.id === anna)).toMatchObject({
      allocated: 200,
      registered: 1,
    });

    // Webhooks through the outbox, waitUntil and the real cron: every
    // delivery for the two hundred assignments ends delivered within the
    // cron's minute, or the log says why.
    if (state.webhookId) {
      await until(
        async () => {
          const log = await admin.get<{ entries: { status: string; eventType: string }[] }>(
            `/webhooks/${state.webhookId}/deliveries`,
            { limit: 200 },
          );
          const assigned = log.body.entries.filter(
            (entry) => entry.eventType === "client.assigned",
          );
          return assigned.length >= 200 && assigned.every((entry) => entry.status === "delivered")
            ? assigned
            : undefined;
        },
        { timeoutMs: 180_000, every: 5_000, what: "200 delivered client.assigned webhooks" },
      );
    }
  });

  test("leaves the environment as it was found: the run's clients, key, webhook and accounts are removed", async () => {
    const admin = state.admin as Api;
    for (const source of [state.import]) {
      if (!source) continue;
      // Archive everything the run imported, then delete it for good.
      let remaining = 1;
      while (remaining > 0) {
        const bulk = await admin.post<{ affected: number; remaining: number }>("/clients/bulk", {
          action: "archive",
          all: { import: source },
        });
        expect(bulk.status).toBe(200);
        remaining = bulk.body.remaining;
        if (bulk.body.affected === 0) break;
      }
    }
    const archived = await admin.get<{ records: { id: string }[] }>("/clients", {
      search: `Client ${run}`,
      archived: "only",
      limit: 100,
    });
    for (const record of archived.body.records) await admin.delete(`/clients/${record.id}`);
    if (state.keyId) await admin.delete(`/auth/api-keys/${state.keyId}`);
    if (state.webhookId) await admin.delete(`/webhooks/${state.webhookId}`);
    for (const user of state.users) {
      await admin.patch(`/users/${user}`, { status: "disabled" });
      await admin.delete(`/users/${user}`);
    }
  });
});
