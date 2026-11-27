import { defineConfig, devices } from "@playwright/test";

import { e2eDirectory, ports, stagingUrl } from "./e2e/helpers/starter";

/**
 * The end-to-end suite: a project written by the
 * packed generator, built for production, run on `wrangler dev` with the
 * local D1, R2 and queue — and a browser in front of it.
 *
 * Projects, in dependency order:
 *
 * - `harness` builds the packages, generates the project from tarballs,
 *   type-checks and builds it, migrates two local databases and starts two
 *   Workers: the installation every test shares and a second, empty one for
 *   the scenarios that need "nobody has registered yet". Its `teardown`
 *   stops them.
 * - `bootstrap` is the first person at the door: registers the
 *   administrator through the panel, invites Anna and Bartek and accepts
 *   both invitations, saving a browser state for each.
 * - `chromium` is every `*.spec.ts` on the shared installation, in one
 *   worker and in file order, because the pool is one pool: concurrency is
 *   exercised deliberately inside a scenario, never by accident between two.
 * - `firefox` and `webkit` run the scenarios tagged `@cross-browser` —
 *   sign-in, a form, an allocation — before a release.
 * - `staging` is `deployment.spec.ts` against a deployed, isolated
 *   environment and skips itself unless `HEYO_E2E_STAGING_URL` is set.
 *
 * No retries: a flaky allocation is a bug in the allocation, not in the
 * test, and a retry would hide exactly the non-determinism the suite exists
 * to catch. Failures keep their trace and screenshot for the report.
 */
export default defineConfig({
  testDir: "./e2e",
  outputDir: `${e2eDirectory}/results`,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: Boolean(process.env.CI),
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: [["list"], ["html", { outputFolder: `${e2eDirectory}/report`, open: "never" }]],
  use: {
    baseURL: `http://127.0.0.1:${ports.main}`,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "off",
    // Secrets, keys and sessions stay out of the report: the trace records
    // bodies, so what the tests send is synthetic by construction.
    locale: "en-GB",
    timezoneId: "Europe/Warsaw",
  },
  projects: [
    {
      name: "harness",
      testMatch: /harness\.setup\.ts/,
      teardown: "harness-teardown",
      // Building, installing and starting a Worker: minutes, not seconds.
      timeout: 20 * 60_000,
    },
    { name: "harness-teardown", testMatch: /harness\.teardown\.ts/ },
    {
      name: "bootstrap",
      testMatch: /bootstrap\.setup\.ts/,
      dependencies: ["harness"],
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "chromium",
      testMatch: /.*\.spec\.ts/,
      testIgnore: /deployment\.spec\.ts/,
      dependencies: ["bootstrap"],
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "firefox",
      testMatch: /.*\.spec\.ts/,
      testIgnore: /deployment\.spec\.ts/,
      grep: /@cross-browser/,
      dependencies: ["bootstrap"],
      use: { ...devices["Desktop Firefox"] },
    },
    {
      name: "webkit",
      testMatch: /.*\.spec\.ts/,
      testIgnore: /deployment\.spec\.ts/,
      grep: /@cross-browser/,
      dependencies: ["bootstrap"],
      use: { ...devices["Desktop Safari"] },
    },
    {
      name: "staging",
      testMatch: /deployment\.spec\.ts/,
      timeout: 5 * 60_000,
      use: {
        ...devices["Desktop Chrome"],
        baseURL: stagingUrl() ?? "http://staging.invalid",
      },
    },
  ],
});
